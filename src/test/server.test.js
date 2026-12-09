'use strict';
// Tuval servisinin bagimsiz testleri. Bagimlilik yok: node:test + node:assert/strict.
// Her test kendi gecici veri klasoru ve rastgele portuyla ayri bir sunucu baslatir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server');
const common = require('../common');

const TOKEN = 'test-token';
// Onay/ret/karar duzenleme yalniz ARAYUZ anahtariyla yapilir (insan karari). Testte bunu test surucusu kullanir.
const UI_TOKEN = 'ui-test-token';
const UI_PATH = /\/(approve|reject)$|^\/api\/decisions\//;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-test-'));
}

async function startApp(o = {}) {
  const dir = o.dataDir || tmpDataDir();
  const app = createApp({ dataDir: dir, token: TOKEN, uiToken: UI_TOKEN, maxWaitMs: o.maxWaitMs || 1500 });
  const port = await app.listen(0);
  const baseUrl = 'http://127.0.0.1:' + port;
  const call = (method, p, body, c = {}) => common.request(method, p, body, {
    baseUrl,
    token: c.token !== undefined ? c.token : (UI_PATH.test(p) ? UI_TOKEN : TOKEN),
    timeoutMs: c.timeoutMs === undefined ? 5000 : c.timeoutMs,
  });
  return { app, dir, port, baseUrl, call };
}

// Ham HTTP istegi: Host basligi ve gecersiz govde gibi durumlar icin.
function raw(port, o = {}) {
  const method = o.method || 'GET';
  const p = o.path || '/';
  const headers = o.headers || {};
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (o.body != null) req.write(o.body);
    req.end();
  });
}

function planBody(sid, items, extra = {}) {
  return Object.assign({ session_id: sid, summary: 'test plani', items }, extra);
}

test('token yok/yanlis 401, yabanci Host 403', async (t) => {
  const { app, port, call } = await startApp();
  t.after(() => app.close());

  const noTok = await call('GET', '/api/state', undefined, { token: '' });
  assert.equal(noTok.status, 401);
  const badTok = await call('GET', '/api/state', undefined, { token: 'yanlis-token' });
  assert.equal(badTok.status, 401);

  const evil = await raw(port, { path: '/api/state', headers: { host: 'evil.com', 'x-tuval-token': TOKEN } });
  assert.equal(evil.status, 403);

  const local = await raw(port, { path: '/api/state', headers: { host: '127.0.0.1:' + port, 'x-tuval-token': TOKEN } });
  assert.equal(local.status, 200);
});

test('cok buyuk govde 413, bozuk JSON 400', async (t) => {
  const { app, port } = await startApp();
  t.after(() => app.close());
  const headers = { host: '127.0.0.1:' + port, 'x-tuval-token': TOKEN, 'content-type': 'application/json' };

  const big = JSON.stringify({ session_id: 's1', type: 'write_done', message: 'a'.repeat(300 * 1024) });
  const r1 = await raw(port, { method: 'POST', path: '/api/event', headers, body: big });
  assert.equal(r1.status, 413);

  const r2 = await raw(port, { method: 'POST', path: '/api/session', headers, body: '{"session_id":' });
  assert.equal(r2.status, 400);
});

test('plan yokken kapi deny no_plan', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const g1 = await call('POST', '/api/gate', { session_id: 'hic-yok', tool_name: 'Write', tool_use_id: 'tu-1', wait_ms: 50 });
  assert.equal(g1.status, 200);
  assert.equal(g1.json.action, 'deny');
  assert.equal(g1.json.code, 'no_plan');

  await call('POST', '/api/session', { session_id: 'oturum-var', cwd: 'C:\\proje', prompt: 'merhaba' });
  const g2 = await call('POST', '/api/gate', { session_id: 'oturum-var', tool_name: 'Write', tool_use_id: 'tu-2', wait_ms: 50 });
  assert.equal(g2.json.action, 'deny');
  assert.equal(g2.json.code, 'no_plan');
});

test('onay yokken kapi bekler, wait_ms dolunca timeout', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-bekle';
  const p = await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'feature', title: 'A', text: 'A davranisi' }]));
  assert.equal(p.status, 200);
  assert.equal(p.json.revision, 1);

  const gateP = call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-bekle', wait_ms: 400 });
  const early = await Promise.race([gateP.then(() => 'cevap'), sleep(200).then(() => 'bekliyor')]);
  assert.equal(early, 'bekliyor', 'gate onay yokken hemen donmemeli');

  const r = await gateP;
  assert.equal(r.status, 200);
  assert.equal(r.json.action, 'timeout');
  assert.equal(r.json.code, 'timeout');

  const st = await call('GET', '/api/state');
  assert.equal(st.json.queue.length, 0, 'timeout sonrasi kuyruk bosalmali');
});

test('bekleyen kapiyi onay pass yapar', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-onay';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'ui', kind: 'page', title: 'Ekran', text: 'Liste gorunur' }]));

  const gateP = call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-onay', wait_ms: 1000 });
  await sleep(100);

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: bu cagri servisin kendisi degil, testin kullanicisi.
  const a = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 1, actor: 'test-driver' });
  assert.equal(a.status, 200);

  const r = await gateP;
  assert.equal(r.json.action, 'pass');
  assert.equal(r.json.code, 'approved_unchanged');

  const st = await call('GET', '/api/state');
  assert.equal(st.json.queue.length, 0);
});

test('karar degisikligi decisions_changed ve teslim sirasi', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-degisiklik';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'ui', kind: 'page', title: 'Ekran', text: 'eski davranis' }]));

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU (ilk onay)
  let a = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 1, actor: 'test-driver' });
  assert.equal(a.status, 200);

  let view = await call('GET', '/api/sessions/' + sid);
  const dec = view.json.decisions[0];
  assert.ok(dec && dec.id);

  const put = await call('PUT', '/api/decisions/' + dec.id, { text: 'yeni davranis metni', baseVersion: 1, actor: 'test-driver' });
  assert.equal(put.status, 200);
  assert.equal(put.json.version, 2);
  assert.equal(put.json.revision, 2);

  view = await call('GET', '/api/sessions/' + sid);
  assert.equal(view.json.revision, 2);
  assert.equal(view.json.approvedRevision, 1, 'duzenleme onayi gecersiz kilmali');

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU (duzenleme sonrasi yeniden onay)
  a = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 2, actor: 'test-driver' });
  assert.equal(a.status, 200);

  const g1 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-d1', wait_ms: 300 });
  assert.equal(g1.json.action, 'deny');
  assert.equal(g1.json.code, 'decisions_changed');
  assert.match(g1.json.reason, /yeni davranis metni/);

  const g2 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-d2', wait_ms: 300 });
  assert.equal(g2.json.action, 'pass');

  await call('POST', '/api/event', { session_id: sid, type: 'write_done', tool: 'Write', file: 'src/ui.js' });

  const ev = await call('GET', '/api/events?session=' + encodeURIComponent(sid));
  const delivered = ev.json.events.find((e) => e.type === 'decision_delivered');
  const writeDone = ev.json.events.find((e) => e.type === 'write_done');
  assert.ok(delivered, 'decision_delivered olayi kaydedilmeli');
  assert.ok(writeDone, 'write_done olayi kaydedilmeli');
  assert.equal(delivered.code, 'decisions_changed');
  assert.ok(delivered.seq < writeDone.seq, 'teslim olayi ilk yazmadan once olmali');
});

test('eski surum 409 (karar baseVersion ve onay expectedRevision)', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-stale';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'rule', title: 'Kural', text: 'kural metni' }]));
  const view = await call('GET', '/api/sessions/' + sid);
  const dec = view.json.decisions[0];

  const r1 = await call('PUT', '/api/decisions/' + dec.id, { text: 'baska metin', baseVersion: 0 });
  assert.equal(r1.status, 409);
  assert.equal(r1.json.error, 'stale');

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: yanlis revizyonla onay denemesi reddedilir
  const r2 = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 99, actor: 'test-driver' });
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error, 'stale');

  const r3 = await call('POST', '/api/sessions/' + sid + '/reject', { expectedRevision: 99, actor: 'test-driver' });
  assert.equal(r3.status, 409);
});

test('ayni plan duplicate, kullanici karari ajan planiyla ezilmez', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-tekrar';
  const items = [{ id: 'a', kind: 'feature', title: 'Ozellik', text: 'ilk davranis' }];
  const p1 = await call('POST', '/api/plan', planBody(sid, items));
  assert.equal(p1.json.duplicate, undefined);
  assert.equal(p1.json.revision, 1);

  const view = await call('GET', '/api/sessions/' + sid);
  const dec = view.json.decisions[0];
  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: kullanici karari duzenler
  const put = await call('PUT', '/api/decisions/' + dec.id, { text: 'kullanici metni', baseVersion: 1, actor: 'test-driver' });
  assert.equal(put.status, 200);

  const p2 = await call('POST', '/api/plan', planBody(sid, items));
  assert.equal(p2.json.duplicate, true);
  assert.equal(p2.json.revision, 2, 'duplicate plan revizyonu artirmamali');

  const view2 = await call('GET', '/api/sessions/' + sid);
  assert.equal(view2.json.decisions[0].text, 'kullanici metni');
  assert.equal(view2.json.decisions[0].version, 2);

  // Ajan ayni id ile farkli metin gonderirse bile kullanici karari korunur.
  const p3 = await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'feature', title: 'Ozellik', text: 'ajan yeni metni' }]));
  assert.equal(p3.status, 200);
  const view3 = await call('GET', '/api/sessions/' + sid);
  assert.equal(view3.json.decisions[0].text, 'kullanici metni', 'ajan karari ezmemeli');
});

test('ret sonrasi kapi rejected, yeni plan revizyon artirir ve yeniden onay ister', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-ret';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'feature', title: 'A', text: 'A' }]));

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: ret
  const rj = await call('POST', '/api/sessions/' + sid + '/reject', { expectedRevision: 1, reason: 'bu plan olmaz', actor: 'test-driver' });
  assert.equal(rj.status, 200);

  const g1 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-r1', wait_ms: 200 });
  assert.equal(g1.json.action, 'deny');
  assert.equal(g1.json.code, 'rejected');

  const p2 = await call('POST', '/api/plan', planBody(sid, [{ id: 'b', kind: 'feature', title: 'B', text: 'B davranisi' }]));
  assert.equal(p2.json.revision, 2);

  const view = await call('GET', '/api/sessions/' + sid);
  assert.equal(view.json.phase, 'awaiting_approval');
  assert.notEqual(view.json.approvedRevision, view.json.revision, 'yeni plan onaylanmis sayilmamali');

  const g2 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-r2', wait_ms: 150 });
  assert.equal(g2.json.action, 'timeout', 'yeni plan yeniden onay beklemeli');

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: yeni plani onayla
  const ap = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 2, actor: 'test-driver' });
  assert.equal(ap.status, 200);
  const g3 = await call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'tu-r3', wait_ms: 200 });
  assert.equal(g3.json.action, 'pass');
});

test('oturum ayrimi: A onayi B kapisini acmaz', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const A = 's-a', B = 's-b';
  await call('POST', '/api/plan', planBody(A, [{ id: 'a', kind: 'feature', title: 'A', text: 'A' }]));
  await call('POST', '/api/plan', planBody(B, [{ id: 'b', kind: 'feature', title: 'B', text: 'B' }]));

  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: yalniz A onaylanir
  const ap = await call('POST', '/api/sessions/' + A + '/approve', { expectedRevision: 1, actor: 'test-driver' });
  assert.equal(ap.status, 200);

  const gB = await call('POST', '/api/gate', { session_id: B, tool_name: 'Write', tool_use_id: 'tu-b', wait_ms: 150 });
  assert.equal(gB.json.action, 'timeout');

  const gA = await call('POST', '/api/gate', { session_id: A, tool_name: 'Write', tool_use_id: 'tu-a', wait_ms: 200 });
  assert.equal(gA.json.action, 'pass');
});

test('istemci kopunca bekleyen kapi temizlenir (gate_cancelled)', async (t) => {
  const { app, port, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-kop';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'feature', title: 'A', text: 'A' }]));

  const gateReq = http.request({
    hostname: '127.0.0.1', port, method: 'POST', path: '/api/gate', agent: false,
    headers: { host: '127.0.0.1:' + port, 'x-tuval-token': TOKEN, 'content-type': 'application/json' },
  }, (res) => { res.resume(); });
  gateReq.on('error', () => { /* kasitli koparma */ });
  gateReq.write(JSON.stringify({ session_id: sid, tool_name: 'Bash', tool_use_id: 'tu-kop', wait_ms: 3000 }));
  gateReq.end();

  let queued = false;
  for (let i = 0; i < 100 && !queued; i++) {
    const st = await call('GET', '/api/state');
    if (st.json.queue.some((q) => q.session_id === sid && q.tool === 'Bash')) queued = true;
    else await sleep(20);
  }
  assert.equal(queued, true, 'kapi kuyruga girmeli');

  gateReq.destroy();

  let cancelled = false;
  for (let i = 0; i < 100 && !cancelled; i++) {
    const ev = await call('GET', '/api/events?session=' + encodeURIComponent(sid));
    if (ev.json.events.some((e) => e.type === 'gate_cancelled' && e.tool_use_id === 'tu-kop')) cancelled = true;
    else await sleep(20);
  }
  assert.equal(cancelled, true, 'gate_cancelled olayi yazilmali');

  const st = await call('GET', '/api/state');
  assert.equal(st.json.queue.length, 0);
});

test('sir maskeleme: redact ve diske yazilan kayitlar', async (t) => {
  const { app, dir, call } = await startApp();
  t.after(() => app.close());

  assert.equal(common.redact('sk-abcdef123456'), '[REDACTED]');
  assert.match(common.redact('api_key=super-secret-value'), /\[REDACTED\]/);
  assert.match(common.redact('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'), /\[REDACTED\]/);

  const sk = 'sk-abcdef123456';
  const longTok = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
  const sid = 's-sir';
  await call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'feature', title: 'anahtar ' + sk, text: 'token ' + sk }]));
  await call('POST', '/api/event', { session_id: sid, type: 'bash_done', command: 'curl -H "x: ' + sk + '"', message: longTok });

  const modelText = fs.readFileSync(path.join(dir, 'model.json'), 'utf8');
  const eventsText = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');

  assert.ok(!modelText.includes(sk), 'plan kaydinda ham sk- sirri olmamali');
  assert.ok(!eventsText.includes(sk), 'olay kaydinda ham sk- sirri olmamali');
  assert.ok(!eventsText.includes(longTok), 'olay kaydinda ham uzun token olmamali');
  assert.match(eventsText, /\[REDACTED\]/);
});

test('kalicilik: ayni dataDir ile yeniden acilinca model ve kararlar korunur', async (t) => {
  const dir = tmpDataDir();
  const first = await startApp({ dataDir: dir });
  const sid = 's-kalici';

  await first.call('POST', '/api/plan', planBody(sid, [{ id: 'a', kind: 'data', title: 'Veri', text: 'ilk metin' }]));
  const view = await first.call('GET', '/api/sessions/' + sid);
  const dec = view.json.decisions[0];
  const put = await first.call('PUT', '/api/decisions/' + dec.id, { text: 'kalici metin', baseVersion: 1, actor: 'test-driver' });
  assert.equal(put.status, 200);
  // INSAN KARARINI SIMULE EDEN TEST SURUCUSU: onay
  const ap = await first.call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 2, actor: 'test-driver' });
  assert.equal(ap.status, 200);
  await first.app.close();

  const second = await startApp({ dataDir: dir });
  t.after(() => second.app.close());
  const view2 = await second.call('GET', '/api/sessions/' + sid);
  assert.equal(view2.status, 200);
  assert.equal(view2.json.revision, 2);
  assert.equal(view2.json.approvedRevision, 2);
  assert.equal(view2.json.decisions[0].text, 'kalici metin');
  assert.equal(view2.json.decisions[0].version, 2);
  assert.equal(view2.json.phase, 'approved_undelivered');
});

test('MCP yazma araci onaydan sonra da kapsam disi sayilir (mcp_scope_unknown)', async (t) => {
  const { app, call } = await startApp();
  t.after(() => app.close());

  const sid = 's-mcp-kapsam';
  await call('POST', '/api/plan', planBody(sid, [
    { id: 'a', kind: 'feature', title: 'A', text: 'A davranisi', files: ['src/a.js'] },
  ]));
  const a = await call('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: 1, actor: 'test-driver' });
  assert.equal(a.status, 200);

  // Planli dosya Write ile yazilabilir
  const ok = await call('POST', '/api/gate', {
    session_id: sid, tool_name: 'Write', tool_use_id: 'tg-1', file_path: 'src/a.js', wait_ms: 200,
  });
  assert.equal(ok.json.action, 'pass');

  // Ayni isi MCP yazma araciyla yapmak kapsam denetimini deler -> deny
  const mcp = await call('POST', '/api/gate', {
    session_id: sid, tool_name: 'mcp__filesystem__write_file', tool_use_id: 'tg-2', wait_ms: 200,
  });
  assert.equal(mcp.json.action, 'deny');
  assert.equal(mcp.json.code, 'mcp_scope_unknown');

  // Okuma amacli MCP araci serbest
  const read = await call('POST', '/api/gate', {
    session_id: sid, tool_name: 'mcp__filesystem__read_file', tool_use_id: 'tg-3', wait_ms: 200,
  });
  assert.notEqual(read.json.action, 'deny');
});

test('oturum ajan etiketi kancadan gelir; arac kimligi kayitta maskeli kalir (S9 B9), kisa ozetle eslesir', async (t) => {
  const { app, dir, call } = await startApp();
  t.after(() => app.close());
  const sid = 'codex-etiket-1';
  assert.equal((await call('POST', '/api/session', { session_id: sid, cwd: '/tmp/p', prompt: 'x', agent: 'codex' })).status, 200);
  await call('POST', '/api/session', { session_id: 'agy-etiket-1', cwd: '/tmp/p', prompt: 'x', agent: 'agy' });
  await call('POST', '/api/session', { session_id: 'bilinmez-1', cwd: '/tmp/p', prompt: 'x', agent: '<script>' });
  const st = await call('GET', '/api/state');
  const ajan = (id) => st.json.sessions.find((s) => s.id === id).agent;
  assert.equal(ajan(sid), 'codex');
  assert.equal(ajan('agy-etiket-1'), 'agy');
  assert.equal(ajan('bilinmez-1'), 'claude-code');
  const tuid = 'call_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'.repeat(3); // 40+ (sir kalibi) ve 80+ (kapi kirpar) karakter
  const g = await call('POST', '/api/gate', { session_id: sid, tool_name: 'apply_patch', tool_use_id: tuid, wait_ms: 200 });
  assert.equal(g.json.action, 'deny');
  await call('POST', '/api/event', { session_id: sid, type: 'write_done', tool: 'apply_patch', tool_use_id: tuid });
  const kayit = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.ok(!kayit.includes(tuid), 'ham arac kimligi olay kaydina yazilmamali');
  const ev = kayit.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.session_id === sid);
  const gr = ev.find((e) => e.type === 'gate_result'); const wd = ev.find((e) => e.type === 'write_done');
  assert.match(gr.tool_use_id, /REDACTED/); assert.match(wd.tool_use_id, /REDACTED/);
  assert.match(wd.tool_ref, /^tu-[0-9a-f]{12}$/);
  assert.equal(gr.tool_ref, wd.tool_ref);
});
