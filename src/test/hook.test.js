'use strict';
// BIRIM TESTI — gercek Claude oturumu veya gercek Tuval servisi DEGIL.
// Sahte servis + hook sureci. Kapi onayi hicbir yerde otomatik verilmez.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'hook.js');
const PLAN = path.join(__dirname, '..', 'plan.js').replace(/\\/g, '/');
const TOKEN = 'test-token-only';

function json(res, status, obj) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function fakeService(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const call = { method: req.method, url: req.url, headers: req.headers, body };
      calls.push(call);
      try { await handler(call, res); } catch (e) {
        json(res, 500, { error: 'fake handler: ' + e.message });
      }
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((ok) => { server.closeAllConnections && server.closeAllConnections(); server.close(ok); }),
  };
}

function runHook(payload, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK], {
      env: Object.assign({}, process.env, { TUVAL_TOKEN: TOKEN, TUVAL_URL: 'http://127.0.0.1:9' }, env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('hook test zaman asimi; stderr=' + stderr));
    }, timeoutMs || 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

function preTool(over) {
  return Object.assign({
    session_id: 'sess-test-1',
    cwd: 'C:/Users/kullanici/Desktop/tuval/deney',
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: 'C:/Users/kullanici/Desktop/tuval/deney/a.js', content: 'x' },
    tool_use_id: 'toolu_test_1',
  }, over || {});
}

function parseOut(r) {
  assert.ok(r.stdout.trim(), 'stdout bos olmamali; stderr=' + r.stderr);
  return JSON.parse(r.stdout);
}

test('pass: kapi pass -> allow + additionalContext', async (t) => {
  const svc = await fakeService((call, res) => {
    assert.equal(call.url, '/api/gate');
    assert.equal(call.headers['x-tuval-token'], TOKEN);
    json(res, 200, { action: 'pass', code: 'approved_unchanged', context: 'TUVAL: Plan revizyon 2 onaylandi.', revision: 2 });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool(), { TUVAL_URL: svc.url, TUVAL_GATE_WAIT_MS: '5000' });
  assert.equal(r.code, 0);
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(o.hookSpecificOutput.permissionDecision, undefined, 'Tuval izin VERMEZ; yalniz baglam ekler (lider duzeltmesi)');
  assert.match(o.hookSpecificOutput.additionalContext, /Plan revizyon 2 onaylandi/);
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].body.tool_name, 'Write');
  assert.ok(svc.calls[0].body.wait_ms >= 5000);
});

test('deny (decisions_changed): deny + servis reason metni', async (t) => {
  const reason = 'TUVAL: Kullanici planini onayladi; bazi kararlar DEGISTI.\n' +
    '- [dec-1] (card.word) Gizli: baslangicta gizli  <-- KULLANICI DEGISTIRDI';
  const svc = await fakeService((call, res) => {
    json(res, 200, { action: 'deny', code: 'decisions_changed', reason, revision: 3 });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool(), { TUVAL_URL: svc.url });
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /KULLANICI DEGISTIRDI/);
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /dec-1/);
  assert.equal(o.hookSpecificOutput.additionalContext, undefined);
});

test('servis kapali: deny (fail-closed), token sizmaz', async (t) => {
  const svc = await fakeService((call, res) => json(res, 200, {}));
  const url = svc.url;
  await svc.close();
  const r = await runHook(preTool(), { TUVAL_URL: url });
  assert.equal(r.code, 0);
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /ENGELLENDI/);
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /fail-closed/);
  assert.ok(!r.stdout.includes(TOKEN));
});

test('gate timeout -> deny (fail-closed)', async (t) => {
  const svc = await fakeService((call, res) => {
    const ms = Math.max(1, Number(call.body.wait_ms) || 1);
    setTimeout(() => json(res, 200, {
      action: 'timeout', code: 'timeout', reason: 'Tuval onayi ' + Math.round(ms / 1000) + ' sn icinde gelmedi',
    }), ms + 50);
  });
  t.after(() => svc.close());
  const start = Date.now();
  const r = await runHook(preTool(), { TUVAL_URL: svc.url, TUVAL_GATE_WAIT_MS: '1000' });
  const elapsed = Date.now() - start;
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /zamaninda gelmedi/);
  assert.ok(elapsed >= 1000, 'en az wait_ms kadar beklenmeli; elapsed=' + elapsed);
});

test('plan.js muafiyeti: kapi cagrilmaz', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'beklenmeyen kapi' });
  });
  t.after(() => svc.close());
  const plan = JSON.stringify({ summary: 's', items: [{ id: 'a', kind: 'feature', title: 't', text: 'x' }] });
  const cmd = `node "${PLAN}" --session sess-test-1 --json '${plan}'`;
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: cmd }, tool_use_id: 'toolu_plan' }), { TUVAL_URL: svc.url });
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /plan\.js/);
  assert.equal(gateCalls, 0);
});

test('zincirli Bash muaf degil: kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'rejected', reason: 'zincirli komut reddedildi' });
  });
  t.after(() => svc.close());
  const cmd = `ls && node "${PLAN}" --session sess-test-1 --json '{"items":[]}'`;
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: cmd }, tool_use_id: 'toolu_chain' }), { TUVAL_URL: svc.url });
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /zincirli/);
});

test('yonlendirmeli Bash muaf degil: kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'yonlendirme reddedildi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: 'cat a.txt > b.txt' } }), { TUVAL_URL: svc.url });
  assert.equal(parseOut(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
});

test('salt-okunur komut muaf: kapi cagrilmaz', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'beklenmeyen kapi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: 'git status --short' } }), { TUVAL_URL: svc.url });
  assert.equal(r.stdout.trim(), '', 'salt-okunur komut: karar yok, Claude Code izni gecerli (lider duzeltmesi)');
  assert.equal(gateCalls, 0);
});

test('git --output muaf degil: kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'git yazma secenegi reddedildi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: 'git diff --output=rapor.txt' } }), { TUVAL_URL: svc.url });
  assert.equal(parseOut(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
});

test('plan.js bilinmeyen arg -> muaf degil, kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'bilinmeyen arg reddedildi' });
  });
  t.after(() => svc.close());
  const cmd = `node "${PLAN}" --json '{"items":[]}' --evil`;
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: cmd } }), { TUVAL_URL: svc.url });
  assert.equal(parseOut(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
});

test('PowerShell/Bash cift tirnak icinde $() muaf degil: kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'genisletme reddedildi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'PowerShell', tool_input: { command: 'Get-Content "$(Remove-Item x)"' } }), { TUVAL_URL: svc.url });
  assert.equal(parseOut(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
});

test('tek tirnak icindeki $() literal: salt-okunur muaf', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'beklenmeyen kapi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'PowerShell', tool_input: { command: "Get-Content '$(Remove-Item x)'" } }), { TUVAL_URL: svc.url });
  assert.equal(r.stdout.trim(), '', 'salt-okunur: karar yok (lider duzeltmesi)');
  assert.equal(gateCalls, 0);
});

test('mcp__ araci kapiya gider', async (t) => {
  let gateCalls = 0;
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/gate') gateCalls++;
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'mcp kapiya gitti' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({
    tool_name: 'mcp__fs__write_file',
    tool_input: { path: 'C:/tmp/x.txt', content_len: 3 },
  }), { TUVAL_URL: svc.url });
  assert.equal(parseOut(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(gateCalls, 1);
  assert.equal(svc.calls[0].body.tool_name, 'mcp__fs__write_file');
});

test('cikti ve kapi ozetinde token/sir yok', async (t) => {
  const secret = 'sk-abcdefgh12345678';
  const svc = await fakeService((call, res) => {
    json(res, 200, { action: 'deny', code: 'no_plan', reason: 'reddedildi' });
  });
  t.after(() => svc.close());
  const r = await runHook(preTool({ tool_name: 'Bash', tool_input: { command: 'deploy ' + secret } }), { TUVAL_URL: svc.url });
  assert.ok(!r.stdout.includes(TOKEN), 'token stdout\'ta olmamali');
  assert.ok(!r.stdout.includes(secret), 'sir stdout\'ta olmamali');
  assert.equal(svc.calls.length, 1);
  assert.ok(!JSON.stringify(svc.calls[0].body).includes(secret), 'sir kapi ozetinde olmamali');
  assert.match(svc.calls[0].body.summary, /\[REDACTED\]/);
});

test('UserPromptSubmit: oturum kaydi + plan komutu baglami', async (t) => {
  const svc = await fakeService((call, res) => {
    if (call.url === '/api/session') return json(res, 200, { ok: true, phase: 'no_plan' });
    json(res, 200, { ok: true });
  });
  t.after(() => svc.close());
  const r = await runHook({
    session_id: 'sess-prompt-9',
    cwd: 'C:/Users/kullanici/Desktop/tuval/deney',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'Flashcard uygulamasi yaz',
  }, { TUVAL_URL: svc.url });
  const o = parseOut(r);
  const ctx = o.hookSpecificOutput.additionalContext;
  assert.equal(o.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(ctx, /sess-prompt-9/);
  assert.match(ctx, /plan\.js/);
  assert.match(ctx, /--json/);
  const s = svc.calls.find((c) => c.url === '/api/session');
  assert.ok(s, '/api/session cagrilmali');
  assert.equal(s.body.session_id, 'sess-prompt-9');
  assert.equal(s.body.prompt, 'Flashcard uygulamasi yaz');
});

test('PostToolUse: yalniz yol/hash/bayt, icerik degil', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.txt');
  const content = 'gizli-icerik-123';
  fs.writeFileSync(file, content, 'utf8');
  const svc = await fakeService((call, res) => json(res, 200, { ok: true, seq: 1 }));
  t.after(() => svc.close());
  const r = await runHook({
    session_id: 'sess-post-1',
    cwd: dir,
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: file, content },
    tool_response: { filePath: file, type: 'create' },
    tool_use_id: 'toolu_post_1',
  }, { TUVAL_URL: svc.url });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].url, '/api/event');
  assert.equal(svc.calls[0].body.type, 'write_done');
  assert.equal(svc.calls[0].body.file, file);
  assert.equal(svc.calls[0].body.bytes, Buffer.byteLength(content));
  assert.equal(svc.calls[0].body.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  assert.ok(!JSON.stringify(svc.calls[0].body).includes(content), 'dosya icerigi olayda olmamali');
});

test('gecersiz stdin JSON -> deny (fail-closed)', async () => {
  const r = await runHook('bu JSON degil', { TUVAL_URL: 'http://127.0.0.1:1' });
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /fail-closed/);
});

test('PreToolUse gecersiz session_id -> deny', async () => {
  const r = await runHook(preTool({ session_id: '../kotu' }), { TUVAL_URL: 'http://127.0.0.1:1' });
  const o = parseOut(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
});
