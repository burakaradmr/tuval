'use strict';
// Gercek HTTP servisi + ayri stdio MCP sureci. Canli Claude oturumu degildir.
// INSAN ONAYINI SIMULE EDEN TEST SURUCUSU: UI islemleri yalniz bu test dosyasindadir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { createApp } = require('../server');
const { request } = require('../common');
const { submitPlan, waitForApproval, normalize } = require('../plan-core');

// Tamami sentetik test kimlikleri; mevcut veri/anahtar dosyalari okunmaz.
const AGENT = 'TEST-ONLY-MCP-agent';
const UI = 'TEST-ONLY-MCP-human-driver';
const ROOT = path.resolve(__dirname, '../..');
const MCP = path.resolve(__dirname, '../mcp.js');
const PLAN = path.resolve(__dirname, '../plan.js');
const items = () => [{ id: 'card', kind: 'component', title: 'Kart', text: 'Kart gorunur.',
  shape: 'card', sample: 'Ornek', state: 'visible', files: ['src/card.js'], links: [] }];

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-mcp-test-'));
  const app = createApp({ dataDir: dir, token: AGENT, uiToken: UI, maxWaitMs: 3000 });
  const url = 'http://127.0.0.1:' + await app.listen(0);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(async () => {
    await close();
    assert.equal(path.dirname(dir), os.tmpdir());
    assert(path.basename(dir).startsWith('tuval-mcp-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method, route, body, human = false) => {
    // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: human=true yalniz duzenle/onayla/ret icin.
    const response = await request(method, route, body, { baseUrl: url, token: human ? UI : AGENT, timeoutMs: 5000 });
    assert.equal(response.status, 200);
    return response.json;
  };
  return { dir, url, app, call, close };
}

function client(t, fixture, options = {}) {
  const child = spawn(process.execPath, [MCP], { cwd: ROOT, windowsHide: true,
    env: { ...process.env, TUVAL_DATA: fixture.dir, TUVAL_URL: fixture.url, TUVAL_TOKEN: AGENT,
      TUVAL_MCP_WAIT_MS: '35', ...options }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let seq = 0;
  let stderr = '';
  const protocolErrors = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr += c; });
  const failAll = (error) => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); } pending.clear(); };
  child.on('error', failAll);
  child.on('exit', () => failAll(new Error('MCP sureci kapandi')));
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { protocolErrors.push('stdout JSON-RPC degil'); return; }
    if (message.jsonrpc !== '2.0') protocolErrors.push('jsonrpc alani gecersiz');
    const p = pending.get(message.id);
    if (p) { pending.delete(message.id); clearTimeout(p.timer); p.resolve(message); }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP test yaniti zaman asimi')); }, 8000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    assert.equal(r.error, undefined);
    assert.equal(r.result.content[0].type, 'text');
    assert.equal(typeof r.result.isError, 'boolean');
    return r.result;
  };
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    lines.close();
    assert.deepEqual(protocolErrors, []);
    assert.equal(stderr, '');
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  return { rpc, call, notify };
}

function expectError(r, pattern) {
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.status, 'error');
  assert.match(r.content[0].text, pattern);
  assert.doesNotMatch(r.content[0].text, /KULLANICI PLANI ONAYLADI|onaylandi/i);
}

async function untilHeld(fixture, session) {
  for (let i = 0; i < 100; i++) {
    const s = fixture.app.model().sessions[session];
    if (s) {
      const view = await fixture.call('GET', '/api/sessions/' + session);
      if (view.held.length) return view;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Plan beklemeye girmedi');
}

test('MCP initialize, iki arac, tam JSON Schema ve bildirim sessizligi', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  const initialized = await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  c.notify('notifications/initialized');
  c.notify('tools/call', { name: 'tuval_plan', arguments: { session_id: 'NOTIFICATION', items: items() } });
  const listed = await c.rpc('tools/list');
  const tools = listed.result.tools;
  assert.deepEqual(tools.map((x) => x.name), ['tuval_plan', 'tuval_bekle']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, true);
    assert(tool.inputSchema.required.includes('session_id'));
    assert.equal(tool.inputSchema.properties.session_id.type, 'string');
  }
  const schema = tools[0].inputSchema.properties.items;
  assert.equal(schema.minItems, 1);
  assert.equal(schema.maxItems, 50);
  assert.deepEqual(schema.items.required, ['id', 'title', 'text']);
  assert.equal(schema.items.additionalProperties, true);
  assert.deepEqual(Object.keys(schema.items.properties), ['id', 'kind', 'title', 'text', 'parent', 'shape', 'sample', 'state', 'change', 'links', 'files', 'selector']);
  assert.deepEqual(schema.items.properties.links.items.required, ['to', 'rel']);
  assert.equal(schema.items.properties.files.items.type, 'string');
  assert.deepEqual((await c.rpc('ping')).result, {});
  assert.equal(f.app.model().sessions.NOTIFICATION, undefined);
  assert.equal((await c.rpc('bilinmeyen')).error.code, -32601);
});

test('MCP plan bekler; test surucusu duzenleyip onaylayinca degisen karar baglayici gelir', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  const r = await c.call('tuval_plan', { session_id: 'EDIT', summary: 'Test plani', items: items(), extra: true });
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.status, 'pending');
  assert.equal(r.structuredContent.submittedOnly, true);
  assert.match(r.content[0].text, /Tuval onay baglantisi:/);
  assert.match(r.content[0].text, /tuval_bekle.*ayni session_id.*turu bitirme/);
  let s = await f.call('GET', '/api/sessions/EDIT');
  assert.equal(s.approvedRevision, null);
  assert.equal(s.deliveredRevision, null);
  assert.equal(s.cwd, ROOT);
  assert.deepEqual(s.decisions[0].draw.files, ['src/card.js']);
  assert.equal((await request('POST', '/api/sessions/EDIT/approve', { expectedRevision: s.revision }, { baseUrl: f.url, token: AGENT })).status, 403);
  // INSAN ONAYINI SIMULE EDEN TEST SURUCUSU: once duzenle, sonra kullanici gibi onayla.
  const d = s.decisions[0];
  await f.call('PUT', '/api/decisions/' + d.id, { text: 'Kart baslangicta gizli.', state: 'hidden', baseVersion: d.version, actor: 'TEST-ONLY-human-driver' }, true);
  s = await f.call('GET', '/api/sessions/EDIT');
  await f.call('POST', '/api/sessions/EDIT/approve', { expectedRevision: s.revision, actor: 'TEST-ONLY-human-driver' }, true);
  const approved = await c.call('tuval_bekle', { session_id: 'EDIT' });
  assert.equal(approved.isError, false);
  assert.equal(approved.structuredContent.status, 'approved');
  assert.equal(approved.structuredContent.revision, s.revision);
  assert.equal(approved.structuredContent.changed.length, 1);
  assert.match(approved.content[0].text, /KULLANICI PLANI ONAYLADI/);
  assert.match(approved.content[0].text, /Kart baslangicta gizli/);
  assert.match(approved.content[0].text, /KULLANICI DEGISTIRDI \(senin onerin suydu: "Kart gorunur\."\)/);
  assert.equal((await f.call('GET', '/api/sessions/EDIT')).deliveredRevision, s.revision);
});

test('MCP tek plan cagrisi surerken test surucusu onayini teslim eder; ping engellenmez', async (t) => {
  const f = await boot(t);
  const c = client(t, f, { TUVAL_MCP_WAIT_MS: '1500' });
  const pending = c.call('tuval_plan', { session_id: 'INFLIGHT', items: items(), wait: true });
  const view = await untilHeld(f, 'INFLIGHT');
  assert.deepEqual((await c.rpc('ping')).result, {});
  // INSAN ONAYINI SIMULE EDEN TEST SURUCUSU; MCP sunucusu bu uca erismez.
  await f.call('POST', '/api/sessions/INFLIGHT/approve', { expectedRevision: view.revision, actor: 'TEST-ONLY-human-driver' }, true);
  const r = await pending;
  assert.equal(r.structuredContent.status, 'approved');
  assert.equal(r.structuredContent.changed.length, 0);
  assert.match(r.content[0].text, /Kullanici kararlari degistirmedi/);
});

test('MCP ret: kod yazma, onay yok', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  await c.call('tuval_plan', { session_id: 'REJECT', items: items() });
  const view = await f.call('GET', '/api/sessions/REJECT');
  // INSAN RETTINI SIMULE EDEN TEST SURUCUSU.
  await f.call('POST', '/api/sessions/REJECT/reject', { expectedRevision: view.revision, reason: 'Baska plan istiyorum', actor: 'TEST-ONLY-human-driver' }, true);
  const r = await c.call('tuval_bekle', { session_id: 'REJECT' });
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.status, 'rejected');
  assert.match(r.content[0].text, /REDDETTI.*Baska plan istiyorum.*Kod yazma/);
  assert.doesNotMatch(r.content[0].text, /ONAYLADI/);
});

test('MCP plan yok ve 6. zaman asimi; core/CLI esigi korunur', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  assert.equal((await c.call('tuval_bekle', { session_id: 'MISSING' })).structuredContent.status, 'no_plan');
  await c.call('tuval_plan', { session_id: 'TIMEOUT', items: items() });
  for (let i = 1; i <= 6; i++) {
    const r = await c.call('tuval_bekle', { session_id: 'TIMEOUT' });
    assert.equal(r.structuredContent.consecutive, i);
    // Lider karari: 6. zaman asiminda MCP de CLI ve Stop yedegiyle ayni esikte "turu bitir" der (sonsuz bekleme yok).
    if (i < 6) assert.match(r.content[0].text, /tuval_bekle.*turu bitirme/);
    else assert.match(r.content[0].text, /turu bitir\./);
  }
  const original = process.env.TUVAL_TOKEN;
  process.env.TUVAL_TOKEN = AGENT;
  try {
    const r = await waitForApproval({ session: 'TIMEOUT', url: f.url, waitMs: 0 });
    assert.equal(r.status, 'pending');
    assert.match(r.text, /turu bitir\./);
    assert.equal(r.consecutive, 7);
  } finally {
    if (original === undefined) delete process.env.TUVAL_TOKEN; else process.env.TUVAL_TOKEN = original;
  }
});

test('MCP gecersiz girdiler, plan ve bilinmeyen arac hata verir; plan olusmaz', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  const bad = [
    {}, { session_id: '../bad', items: items() }, { session_id: 'BAD', items: [] },
    { session_id: 'BAD', items: [{ id: 'one', title: 'Bir' }] },
    { session_id: 'BAD', items: [items()[0], items()[0]] },
    { session_id: 'BAD', items: [{ ...items()[0], shape: 'invalid' }] },
    { session_id: 'BAD', items: [{ ...items()[0], links: [{ to: 'one' }] }] },
    { session_id: 'BAD', items: [{ ...items()[0], files: [123] }] },
    { session_id: 'BAD', summary: 42, items: items() },
  ];
  for (const args of bad) expectError(await c.call('tuval_plan', args), /zorunlu|gecersiz|olmali|tekrarli/);
  expectError(await c.call('tuval_bekle', {}), /session_id/);
  expectError(await c.call('bilinmeyen', {}), /Bilinmeyen/);
  assert.deepEqual(Object.keys(f.app.model().sessions), []);
});

test('MCP HTTP 401 her iki aracta isError; sentetik kimlik stdout icinde yok', async (t) => {
  const f = await boot(t);
  const c = client(t, f, { TUVAL_TOKEN: 'TEST-ONLY-invalid-agent' });
  for (const [name, args] of [['tuval_plan', { session_id: 'AUTH', items: items() }], ['tuval_bekle', { session_id: 'AUTH' }]]) {
    const r = await c.call(name, args);
    expectError(r, /HTTP 401/);
    assert(!JSON.stringify(r).includes(AGENT));
    assert(!JSON.stringify(r).includes(UI));
    assert(!JSON.stringify(r).includes('TEST-ONLY-invalid-agent'));
  }
});

test('MCP servis kapaliyken plan ve bekleme isError', async (t) => {
  const f = await boot(t);
  await f.close();
  const c = client(t, f);
  expectError(await c.call('tuval_plan', { session_id: 'OFFLINE', items: items() }), /gonderilemedi/);
  // Servis kesintisi: fail-closed + karar kaybolmadi + ayni MCP aracina donme talimati (CLI komutu degil).
  const off = await c.call('tuval_bekle', { session_id: 'OFFLINE' });
  expectError(off, /ulasilamadi[\s\S]*Kod YAZMA[\s\S]*tuval_bekle aracini ayni session_id/);
  assert.doesNotMatch(off.content[0].text, /plan\.js/);
});

test('MCP kullanicinin degistirdigi karari yeni planla ezmez; cakismayi bildirir', async (t) => {
  const f = await boot(t);
  const c = client(t, f);
  await c.call('tuval_plan', { session_id: 'CONFLICT', items: items() });
  let view = await f.call('GET', '/api/sessions/CONFLICT');
  // INSAN DUZENLEMESINI SIMULE EDEN TEST SURUCUSU.
  await f.call('PUT', '/api/decisions/' + view.decisions[0].id, { baseVersion: view.decisions[0].version, text: 'Kullanici degeri.' }, true);
  const r = await c.call('tuval_plan', { session_id: 'CONFLICT', items: [{ ...items()[0], text: 'Ajanin yeni onerisi.' }] });
  assert.deepEqual(r.structuredContent.conflicts, ['card']);
  assert.match(r.content[0].text, /CAKISMA.*card/);
  view = await f.call('GET', '/api/sessions/CONFLICT');
  assert.equal(view.decisions[0].text, 'Kullanici degeri.');
  assert.equal(view.approvedRevision, null);
});

test('MCP bozuk basari yaniti asla onay sayilmaz', async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'approved', revision: 1, decisions: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const c = client(t, { dir: os.tmpdir(), url: 'http://127.0.0.1:' + server.address().port });
  expectError(await c.call('tuval_bekle', { session_id: 'MALFORMED' }), /yaniti gecersiz/);
});

function cli(f, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PLAN, ...args], { cwd: ROOT, windowsHide: true,
      env: { ...process.env, TUVAL_URL: f.url, TUVAL_DATA: f.dir, TUVAL_TOKEN: AGENT,
        TUVAL_PLAN_WAIT_MS: '1', CLAUDE_SESSION_ID: '', TUVAL_SESSION_ID: '' } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('CLI JSON/stdin/base64 bayraklari, bekleme ciktisi ve cikis kodlari korunur', async (t) => {
  const f = await boot(t);
  const plan = { summary: 'CLI test', items: items() };
  const raw = JSON.stringify(plan);
  const variants = [
    ['JSON', ['--json', raw], ''],
    ['BASE64', ['--json-base64', Buffer.from(raw).toString('base64')], ''],
    ['STDIN', [], raw],
  ];
  for (const [session, args, input] of variants) {
    await f.call('POST', '/api/event', { session_id: session, type: 'pretool_seen', tool: 'mcp__tuval__tuval_plan' }); // gercek akis: PreToolUse kancasi plan aracini gordu
    const r = await cli(f, ['--session', session, '--cwd', ROOT, '--url', f.url, '--summary', 'Yedek', ...args], input);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '');
    const d = (await f.call('GET', '/api/sessions/' + session)).decisions[0];
    assert.equal(r.stdout, 'Tuval plani gonderildi.\nrevizyon: 1\ndurum: awaiting_approval\nkararlar:\n  - ' + d.id + '  card  v1\n' +
      'Tuval onay baglantisi:\n  - Yerel: ' + f.url + '/\n' +
      '  (Kullanici notu — ajan `tuval url` komutunu ASLA calistirmaz: yeni bir tarayici/sekmede ilk kez aciyorsaniz guvenlik geregi tek kullanimlik oturum linki icin kendi terminalinizde `tuval url` calistirin; onay anahtari ajana verilmez.)\n' +
      'Kullanici onayi bekleniyor (Tuval arayuzu)...\nHenuz onay yok. Kod YAZMA ve turu BITIRME; beklemeye devam etmek icin su komutu calistir:\nnode ' + JSON.stringify(PLAN.replace(/\\/g, '/')) + ' --session ' + session + ' --wait\n');
  }
  const waited = await cli(f, ['--session', 'MISSING', '--wait']);
  assert.deepEqual(waited, { code: 0, stdout: 'Bu oturum icin plan yok; once plani gonder.\n', stderr: '' });
  for (const [args, input, pattern] of [
    [[], raw, /Oturum kimligi yok\/gecersiz/],
    [['--session', 'BAD', '--json', '{'], '', /JSON ayristirilamadi/],
    [['--session', 'BAD', '--json', '{}'], '', /Plan gecersiz/],
    [['--session', 'BAD'], '', /Plan JSON bos/],
    [['--invalid'], '', /Bilinmeyen secenek/],
  ]) {
    const r = await cli(f, args, input);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, pattern);
  }
  const help = await cli(f, ['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /Kullanim: node src\/plan.js/);
});

test('Core dogrulama yapilandirilmis sonuc dondurur; behavior uyumlulugu korunur', async () => {
  const invalid = await submitPlan({ session: 'CORE', cwd: ROOT, plan: {} });
  assert.equal(invalid.status, 'error');
  assert.equal(invalid.exitCode, 1);
  for (const key of ['revision', 'decisions', 'changed', 'conflicts', 'text']) assert(Object.hasOwn(invalid, key));
  const normalized = normalize({ items: [{ id: 'legacy', title: 'Eski', behavior: 'Eski davranis.' }] }, 'Yedek');
  assert.equal(normalized.summary, 'Yedek');
  assert.equal(normalized.items[0].text, 'Eski davranis.');
  assert.equal((await waitForApproval({ session: 'CORE', waitMs: -1 })).status, 'error');
});
