'use strict';
// Fable 5.2 review (2026-11-11) yuksek/orta bulgularinin regresyon testleri: H1, H2, H3, M2, M3.
// KATEGORI: bilesen (gercek createApp + gercek hook.js sureci). Onaylar TEST SURUCUSU'dur, insan onayi degildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createApp } = require('../server');
const common = require('../common');

const TOKEN = 'test-token';
const UI_TOKEN = 'ui-test-token';
const UI_PATH = /\/(approve|reject)$|^\/api\/decisions\//;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cekirdek-'));
  const app = createApp({ dataDir: dir, token: TOKEN, uiToken: UI_TOKEN, maxWaitMs: 1500 });
  const port = await app.listen(0);
  const baseUrl = 'http://127.0.0.1:' + port;
  const call = (method, p, body, c = {}) => common.request(method, p, body, {
    baseUrl, token: UI_PATH.test(p) ? UI_TOKEN : TOKEN, timeoutMs: 5000, signal: c.signal,
  });
  return { app, call };
}
const plan = (sid, items) => ({ session_id: sid, summary: 'test', items });
// TEST SURUCUSU: kullanici kararini simule eder.
const approve = (call, sid, rev) => call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: rev, actor: 'test-driver' });
async function edit(call, sid, text) {
  const v = await call('GET', '/api/sessions/' + sid);
  const d = v.json.decisions[0];
  return call('PUT', '/api/decisions/' + d.id, { text, baseVersion: d.version, actor: 'test-driver' });
}

test('H3: dogal dildeki token/sifre kelimeleri karar metnini bozmaz; kesin anahtar bicimi maskelenir', async (t) => {
  const { app, call } = await startApp(); t.after(() => app.close());
  const sid = 's-h3';
  await call('POST', '/api/plan', plan(sid, [{ id: 'auth', kind: 'api', title: 'Giris', text: 'Token: JWT ile dogrula' }]));
  let v = await call('GET', '/api/sessions/' + sid);
  assert.equal(v.json.decisions[0].text, 'Token: JWT ile dogrula');
  await edit(call, sid, 'password: en az 12 karakter; anahtar sk-abcdef123456');
  await approve(call, sid, 2);
  const w = await call('POST', '/api/wait', { session_id: sid, wait_ms: 0 });
  assert.equal(w.json.status, 'approved');
  assert.match(w.json.decisions[0].text, /^password: en az 12 karakter; anahtar \[REDACTED\]/);
  assert.equal(w.json.decisions[0].agentText, 'Token: JWT ile dogrula');
});

test('H2: iptal edilen bekleme karari tuketmez; sonraki bekleme degisikligi alir', async (t) => {
  const { app, call } = await startApp(); t.after(() => app.close());
  const sid = 's-h2-iptal';
  await call('POST', '/api/plan', plan(sid, [{ id: 'a', title: 'A', text: 'eski' }]));
  const ac = new AbortController();
  const lost = call('POST', '/api/wait', { session_id: sid, wait_ms: 1200 }, { signal: ac.signal }).catch((e) => e.code);
  await sleep(80); ac.abort();
  assert.equal(await lost, 'ABORTED');
  await sleep(50);
  await edit(call, sid, 'yeni');
  await approve(call, sid, 2);
  const w = await call('POST', '/api/wait', { session_id: sid, wait_ms: 0 });
  assert.equal(w.json.status, 'approved');
  assert.equal(w.json.decisions[0].changed, true, 'kopmus bekleme teslim sayilmamali');
});

test('H2: ayni revizyon icin bekleme idempotent; ilk yazma degisen karari baglam olarak bir kez alir', async (t) => {
  const { app, call } = await startApp(); t.after(() => app.close());
  const sid = 's-h2-tekrar';
  await call('POST', '/api/plan', plan(sid, [{ id: 'a', title: 'Kelime', text: 'gorunur baslar' }]));
  await edit(call, sid, 'gizli baslar');
  await approve(call, sid, 2);
  const w1 = await call('POST', '/api/wait', { session_id: sid, wait_ms: 0 });
  const w2 = await call('POST', '/api/wait', { session_id: sid, wait_ms: 0 });
  assert.equal(w1.json.decisions[0].changed, true);
  assert.equal(w2.json.decisions[0].changed, true, 'tekrar cagrida degisiklik bayragi kaybolmamali');
  assert.equal(w2.json.redelivered, true);
  const g1 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'g1', wait_ms: 0 });
  assert.equal(g1.json.action, 'pass');
  assert.match(g1.json.context, /gizli baslar/);
  const g2 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'g2', wait_ms: 0 });
  assert.equal(g2.json.action, 'pass');
  assert.equal(g2.json.context, '');
});

test('M2: her seyi kapsayan files kalibi reddedilir; somut kalip kabul edilir', async (t) => {
  const { app, call } = await startApp(); t.after(() => app.close());
  for (const bad of ['**', '*', '**/*.js', './**', '/', '*/**/*.js', '*/*.js', '././**/*.js', 'a/../**', '../x.js', 'C:/x.js', '']) {
    const r = await call('POST', '/api/plan', plan('s-m2-' + bad.length, [{ id: 'a', title: 'A', text: 'x', files: [bad] }]));
    assert.equal(r.status, 400, 'reddedilmeli: ' + bad);
  }
  for (const ok of ['src/**', 'web/app.tsx', '*.md']) {
    const r = await call('POST', '/api/plan', plan('s-m2-ok', [{ id: 'a', title: 'A', text: 'x ' + ok, files: [ok] }]));
    assert.equal(r.status, 200, 'kabul edilmeli: ' + ok);
  }
});

test('M3: beklemede tutulan Bash komutu karar degisince oturum boyu kilitlenmez; dosya yazmasi eski icerikle gecmez', async (t) => {
  const { app, call } = await startApp(); t.after(() => app.close());
  const sid = 's-m3';
  await call('POST', '/api/plan', plan(sid, [{ id: 'a', title: 'A', text: 'eski' }]));
  const bashSha = 'b'.repeat(40), writeSha = 'c'.repeat(40);
  const hb = call('POST', '/api/gate', { session_id: sid, tool_name: 'Bash', tool_use_id: 'b1', op_sha: bashSha, wait_ms: 1200 });
  const hw = call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'w1', op_sha: writeSha, wait_ms: 1200 });
  await sleep(80);
  await edit(call, sid, 'yeni');
  await approve(call, sid, 2);
  assert.equal((await hb).json.code, 'decisions_changed');
  assert.equal((await hw).json.code, 'decisions_changed');
  const rb = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Bash', tool_use_id: 'b2', op_sha: bashSha, wait_ms: 0 });
  assert.equal(rb.json.action, 'pass', 'ayni komut (npm test) yeniden calisabilmeli');
  const rw = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'w2', op_sha: writeSha, wait_ms: 0 });
  assert.equal(rw.json.code, 'stale_op', 'eski hazirlanmis dosya icerigi gecmemeli');
});

test('H1: kapi izin listesiyle calisir; bilinmeyen/yeni arac kapiya girer, salt-okunur arac girmez', () => {
  const HOOK = path.join(__dirname, '..', 'hook.js');
  const run = (tool, input = {}) => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'h1-oturum', cwd: process.cwd(), tool_name: tool, tool_use_id: 't', tool_input: input }),
      env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:9', TUVAL_TOKEN: 'x', TUVAL_GATE_WAIT_MS: '1000' }), encoding: 'utf8',
    });
    const o = r.stdout.trim(); return o ? JSON.parse(o).hookSpecificOutput.permissionDecision : null;
  };
  assert.equal(run('Monitor', { command: 'touch x' }), 'deny');
  assert.equal(run('YeniYazmaAraci', { path: 'a.txt' }), 'deny');
  assert.equal(run(''), 'deny', 'adsiz arac fail-closed');
  for (const ro of ['Read', 'Glob', 'Grep', 'WebSearch', 'TodoWrite']) assert.equal(run(ro, { file_path: 'README.md' }), null, ro);
  // Alt ajan baslatma kapida: alt ajan ana oturumun kararini devralmaz, muaf tutulursa kapi atlanir.
  for (const kapida of ['Task', 'Agent']) assert.equal(run(kapida, { description: 'x', prompt: 'y' }), 'deny', kapida);
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.PreToolUse[0].matcher, '.*', 'eklenti her araci kapiya gondermeli');
});
