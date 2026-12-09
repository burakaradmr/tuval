'use strict';
// Independent component regressions; no Claude, shell payload execution or disk fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const SERVER = path.resolve(__dirname, '../server.js');
const PLAN = path.resolve(__dirname, '../plan.js').replace(/\\/g, '/');
const AGENT = 'synthetic-agent';
const UI = 'synthetic-ui';

// Only persistence is replaced: current server source, HTTP routing, authentication,
// gate evaluation, timers and queue flushing execute unchanged. No production data touched.
function memoryApp() {
  const files = new Map();
  const disk = {
    mkdirSync() {},
    readFileSync(p, enc) {
      if (files.has(String(p))) return files.get(String(p));
      if (path.basename(p) === 'ui.html') return fs.readFileSync(p, enc);
      throw Object.assign(new Error('missing memory fixture'), { code: 'ENOENT' });
    },
    writeFileSync(p, v) { files.set(String(p), String(v)); },
    appendFileSync(p, v) { files.set(String(p), (files.get(String(p)) || '') + v); },
    renameSync(a, b) { files.set(String(b), files.get(String(a))); files.delete(String(a)); },
  };
  const mod = { exports: {} };
  const req = createRequire(SERVER);
  const run = vm.runInThisContext('(function(require,module,exports,__dirname){\n' + fs.readFileSync(SERVER, 'utf8') + '\n})', { filename: SERVER });
  run((name) => name === 'fs' ? disk : req(name), mod, mod.exports, path.dirname(SERVER));
  return mod.exports.createApp({ dataDir: path.join(__dirname, 'MEMORY-ONLY'), token: AGENT, uiToken: UI, maxWaitMs: 3000 });
}

async function fixture(t) {
  const app = memoryApp();
  const port = await app.listen(0);
  t.after(() => app.close());
  const call = async (method, p, body, token = AGENT, signal = AbortSignal.timeout(5000)) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'x-tuval-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal,
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const plan = (sid, extra = {}, item = {}) => call('POST', '/api/plan', {
    session_id: sid, summary: 'regression', items: [{ id: 'word', title: 'Kelime', text: 'Karta tikla', shape: 'text', state: 'visible', ...item }], ...extra,
  });
  const state = async (sid) => (await call('GET', `/api/sessions/${sid}`)).json;
  const approve = async (sid) => call('POST', `/api/sessions/${sid}/approve`, { expectedRevision: (await state(sid)).revision }, UI);
  const gate = (sid, sha = 'a'.repeat(64), id = sha, wait = 0) => call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: id, op_sha: sha, wait_ms: wait });
  const edit = async (sid) => {
    const d = (await state(sid)).decisions[0];
    const r = await call('PUT', `/api/decisions/${d.id}`, { text: d.text, state: 'hidden', baseVersion: d.version }, UI);
    assert.equal(r.status, 200);
  };
  const queued = async (sid, n) => {
    const until = Date.now() + 1800;
    while (Date.now() < until) {
      if ((await state(sid)).held.length === n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`queue did not reach ${n}`);
  };
  return { call, plan, state, approve, gate, edit, queued };
}

function hook(command) {
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '../hook.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'own-session', cwd: path.resolve(__dirname, '../..'), tool_name: 'Bash', tool_use_id: 'probe', tool_input: { command } }),
    env: { ...process.env, TUVAL_URL: 'http://127.0.0.1:9', TUVAL_TOKEN: AGENT, TUVAL_GATE_WAIT_MS: '1000' },
    encoding: 'utf8', timeout: 12000,
  });
  assert.ifError(r.error); assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : null;
}

test('agent credential cannot approve, reject or edit even with actor ui', async (t) => {
  const f = await fixture(t); await f.plan('auth');
  for (const action of ['approve', 'reject']) {
    const r = await f.call('POST', `/api/sessions/auth/${action}`, { expectedRevision: 1, actor: 'ui' });
    assert.equal(r.status, 403);
  }
  const d = (await f.state('auth')).decisions[0];
  assert.equal((await f.call('PUT', `/api/decisions/${d.id}`, { text: 'override', baseVersion: d.version, actor: 'ui' })).status, 403);
  assert.notEqual((await f.gate('auth')).json.action, 'pass');
});

test('ATTACK: public HTML credential must not let agent self-approve [expected security failure]', async (t) => {
  const f = await fixture(t); await f.plan('self');
  const page = await f.call('GET', '/', undefined, '');
  const leaked = /const TOKEN\s*=\s*['"]([^'"]+)['"]/.exec(page.text)?.[1];
  if (!leaked || leaked === '__TOKEN__') {
    assert.notEqual((await f.gate('self')).json.action, 'pass');
    return;
  }
  const approved = await f.call('POST', '/api/sessions/self/approve', { expectedRevision: 1, actor: 'ui' }, leaked);
  const result = await f.gate('self');
  t.diagnostic(`public GET=${page.status}; extracted credential=${!!leaked}; approve=${approved.status}; gate=${result.json.action}/${result.json.code}`);
  assert.notEqual(result.json.action, 'pass', 'public GET -> extracted UI credential -> approve -> gate pass proves self-approval');
});

test('plan exemption cannot target a different hook session', () => {
  assert.notEqual(hook(`node "${PLAN}" --session other-session --wait`), 'allow', 'plan exemption is not bound to hook session_id');
  assert.notEqual(hook(`node "${PLAN}" --wait`), 'allow', 'implicit environment session must not bypass session binding');
  assert.notEqual(hook(`node "${PLAN}" --session own-session --session other-session --wait`), 'allow');
  assert.equal(hook(`node "${PLAN}" --help`), 'allow');
});

test('plan/wait exemption permits own session but rejects URL, chaining and Node flags', () => {
  assert.equal(hook(`node "${PLAN}" --session own-session --wait`), 'allow');
  for (const cmd of [
    `node "${PLAN}" --session own-session --wait --url http://127.0.0.1:9999`,
    `node "${PLAN}" --session own-session --wait ; node -e 1`,
    `node --require evil.js "${PLAN}" --session own-session --wait`,
    `node "${PLAN}" --session own-session --wait > leak.txt`,
  ]) assert.equal(hook(cmd), 'deny', cmd);
});

for (const [field, value] of Object.entries({ state: 'hidden', shape: 'card', sample: 'yeni ornek', parent: 'container', links: [{ to: 'word', rel: 'reads' }] })) {
  test(`approved plan ${field} change requires new approval`, async (t) => {
    const f = await fixture(t); await f.plan('draw'); await f.approve('draw');
    assert.equal((await f.gate('draw')).json.action, 'pass');
    const before = await f.state('draw');
    const changed = await f.plan('draw', {}, { [field]: value });
    assert.equal(changed.status, 200); assert.equal(changed.json.revision, before.revision + 1);
    assert.notEqual((await f.gate('draw')).json.action, 'pass');
    const stale = await f.call('POST', '/api/sessions/draw/approve', { expectedRevision: before.revision }, UI);
    assert.equal(stale.status, 409);
    await f.approve('draw');
    const delivered = await f.call('POST', '/api/wait', { session_id: 'draw', wait_ms: 0 });
    assert.equal(delivered.json.status, 'approved');
    assert.equal((await f.gate('draw', 'b'.repeat(64))).json.action, 'pass');
  });
}

test('parallel prepared writes and plan wait all receive changed decision; every stale hash stays denied', async (t) => {
  const f = await fixture(t); await f.plan('parallel'); await f.edit('parallel');
  const hashes = ['a', 'b', 'c'].map((c) => c.repeat(64));
  const writes = hashes.map((sha, i) => f.gate('parallel', sha, `parallel-${i}`, 2500));
  const wait = f.call('POST', '/api/wait', { session_id: 'parallel', wait_ms: 2500 });
  await f.queued('parallel', 4); await f.approve('parallel');
  for (const r of await Promise.all(writes)) { assert.equal(r.json.action, 'deny'); assert.equal(r.json.code, 'decisions_changed'); }
  const delivered = await wait; assert.equal(delivered.json.status, 'approved'); assert.equal(delivered.json.decisions[0].changed, true);
  for (const sha of hashes) assert.equal((await f.gate('parallel', sha)).json.code, 'stale_op');
  assert.equal((await f.gate('parallel', 'd'.repeat(64))).json.action, 'pass');
});

test('stale hash remains denied through later unchanged approval queue flush', async (t) => {
  const f = await fixture(t); await f.plan('stale'); await f.edit('stale'); await f.approve('stale');
  assert.equal((await f.gate('stale')).json.code, 'decisions_changed');
  assert.equal((await f.gate('stale')).json.code, 'stale_op');
  await f.plan('stale', { summary: 'new summary only' });
  const pending = f.gate('stale', 'a'.repeat(64), 'retry', 2500);
  await f.queued('stale', 1); await f.approve('stale');
  const result = await pending;
  assert.equal(result.json.action, 'deny'); assert.equal(result.json.code, 'stale_op');
  assert.equal((await f.gate('stale', 'b'.repeat(64))).json.action, 'pass');
});

test('timeout then wait delivery must not clear a prepared operation', async (t) => {
  const f = await fixture(t); await f.plan('timeout'); await f.edit('timeout');
  assert.equal((await f.gate('timeout')).json.action, 'timeout');
  await f.approve('timeout');
  assert.equal((await f.call('POST', '/api/wait', { session_id: 'timeout', wait_ms: 0 })).json.status, 'approved');
  const retried = await f.gate('timeout');
  t.diagnostic(`same prepared hash after timeout + wait: ${retried.json.action}/${retried.json.code}`);
  assert.notEqual(retried.json.action, 'pass', 'wait delivery lost the pre-approval timed-out hash');
});

test('new plan item requires reapproval; duplicate approved plan does not', async (t) => {
  const f = await fixture(t); await f.plan('new-item'); await f.approve('new-item');
  assert.equal((await f.gate('new-item')).json.action, 'pass');
  const before = await f.state('new-item');
  const duplicate = await f.plan('new-item');
  assert.equal(duplicate.json.duplicate, true); assert.equal(duplicate.json.revision, before.revision);
  assert.equal((await f.gate('new-item')).json.action, 'pass');
  const changed = await f.plan('new-item', { items: [
    { id: 'word', title: 'Kelime', text: 'Karta tikla', shape: 'text', state: 'visible' },
    { id: 'extra', title: 'Yeni karar', text: 'Yeni davranis', shape: 'button' },
  ] });
  assert.equal(changed.json.revision, before.revision + 1);
  assert.notEqual((await f.gate('new-item')).json.action, 'pass');
});

test('cancelled prepared write stays stale after plan wait delivery', async (t) => {
  const f = await fixture(t); await f.plan('cancel'); await f.edit('cancel');
  const controller = new AbortController();
  const pending = f.call('POST', '/api/gate', { session_id: 'cancel', tool_name: 'Write', tool_use_id: 'cancel-op', op_sha: 'a'.repeat(64), wait_ms: 2500 }, AGENT, controller.signal)
    .then(() => 'unexpected-response', () => 'aborted');
  await f.queued('cancel', 1); controller.abort();
  assert.equal(await pending, 'aborted'); await f.queued('cancel', 0);
  await f.approve('cancel');
  assert.equal((await f.call('POST', '/api/wait', { session_id: 'cancel', wait_ms: 0 })).json.status, 'approved');
  assert.notEqual((await f.gate('cancel')).json.action, 'pass');
  assert.equal((await f.gate('cancel', 'b'.repeat(64))).json.action, 'pass');
});
