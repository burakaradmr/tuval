'use strict';
// Baglanti kurtarma: ajan onay beklerken Tuval servisi kapanip AYNI veri klasoruyle yeniden acilirsa
// ajan beklemeyi kaybetmez; onay yeni servisten gelir. Gercek HTTP servisi; canli Claude oturumu degildir.
// INSAN ONAYINI SIMULE EDEN TEST SURUCUSU: onay cagrisi yalniz bu dosyada (UI anahtariyla).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { request } = require('../common');
const { submitPlan, waitForApproval, withReconnect, isTransient } = require('../plan-core');

const AGENT = 'TEST-ONLY-reconnect-agent';
const UI = 'TEST-ONLY-reconnect-human-driver';
process.env.TUVAL_TOKEN = AGENT; // submitPlan anahtari ortamdan okur; node --test her dosyayi ayri surecte kosar
const plan = () => ({ summary: 'Kurtarma testi', items: [{ id: 'kart', kind: 'component', title: 'Kart', text: 'Kart gorunur.', files: ['src/kart.js'] }] });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kurtarma-test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const start = (dir, port = 0) => {
  const app = createApp({ dataDir: dir, token: AGENT, uiToken: UI, maxWaitMs: 20000 });
  return app.listen(port).then((p) => ({ app, port: p, url: 'http://127.0.0.1:' + p }));
};
const human = (url, route, body) => request('POST', route, body, { baseUrl: url, token: UI, timeoutMs: 5000 });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('bekleme sirasinda servis yeniden baslarsa ajan onayi kaybetmez', async (t) => {
  const dir = tmpDir(t);
  let s1 = await start(dir);
  const { port, url } = s1;
  let s2 = null;
  t.after(async () => { await s1.app.close().catch(() => {}); if (s2) await s2.app.close().catch(() => {}); });

  const sub = await submitPlan({ session: 'kurtarma-1', cwd: dir, plan: plan(), url });
  assert.equal(sub.status, 'pending', sub.text);

  const waiting = waitForApproval({ session: 'kurtarma-1', url, token: AGENT, waitMs: 15000 });
  await delay(200);
  await s1.app.close(); // kullanici servisi kapatti (bekleyen baglanti koptu)
  await delay(700);     // port bos: ajan ECONNREFUSED aliyor, yeniden deniyor
  s2 = await start(dir, port); // ayni veri klasoru, ayni port
  const a = await human(url, '/api/sessions/kurtarma-1/approve', { expectedRevision: 1, actor: 'test-driver' });
  assert.equal(a.status, 200, a.text);

  const r = await waiting;
  assert.equal(r.status, 'approved', r.text);
  assert.equal(r.revision, 1);
  assert.equal(r.reconnected, true, 'yeniden baglanti kaydedilmeli');
  assert.match(r.text, /KULLANICI PLANI ONAYLADI/);
});

test('servis hic donmezse: fail-closed, deneme sayisi ve devam komutu', async (t) => {
  const dir = tmpDir(t);
  const s = await start(dir);
  const { url } = s;
  await s.app.close();
  const t0 = Date.now();
  const r = await waitForApproval({ session: 'kurtarma-2', url, token: AGENT, waitMs: 1200 });
  const took = Date.now() - t0;
  assert.equal(r.status, 'error');
  assert.equal(r.exitCode, 1);
  assert.equal(r.unreachable, true);
  assert(r.attempts > 1, 'birden cok deneme yapilmali: ' + r.attempts);
  assert(took >= 1000 && took < 6000, 'bekleme penceresine uymali: ' + took);
  assert.match(r.text, /Kod YAZMA/);
  assert.match(r.text, /--session kurtarma-2 --wait/);
  assert.doesNotMatch(r.text, new RegExp(AGENT));
});

test('submitPlan servis gec acilirsa kisa pencerede yeniden dener, tek revizyon uretir', async (t) => {
  const dir = tmpDir(t);
  const s1 = await start(dir);
  const { port, url } = s1;
  await s1.app.close();
  let s2 = null;
  t.after(async () => { if (s2) await s2.app.close().catch(() => {}); });
  const later = delay(600).then(async () => { s2 = await start(dir, port); });
  const sub = await submitPlan({ session: 'kurtarma-3', cwd: dir, plan: plan(), url, reconnectMs: 5000 });
  await later;
  assert.equal(sub.status, 'pending', sub.text);
  assert.equal(sub.revision, 1);
  const again = await submitPlan({ session: 'kurtarma-3', cwd: dir, plan: plan(), url });
  assert.equal(again.revision, 1, 'ayni plan ikinci revizyon uretmemeli');
});

test('kalici hatalar (401) yeniden denenmez', async (t) => {
  const dir = tmpDir(t);
  const s = await start(dir);
  t.after(() => s.app.close());
  const t0 = Date.now();
  const r = await waitForApproval({ session: 'kurtarma-4', url: s.url, token: 'yanlis-anahtar', waitMs: 5000 });
  assert.equal(r.status, 'error');
  assert.notEqual(r.unreachable, true);
  assert(Date.now() - t0 < 2000, '401 aninda donmeli');
});

test('withReconnect: yalniz gecici hatalari dener, iptal sinyaline uyar', async () => {
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), true);
  assert.equal(isTransient(new Error('socket hang up')), true);
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'ETIMEDOUT_CLIENT' })), false);
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'ABORTED' })), false);

  let n = 0;
  const ok = await withReconnect(async () => { if (++n < 3) throw Object.assign(new Error('r'), { code: 'ECONNRESET' }); return 'tamam'; },
    { budgetMs: 2000, minDelayMs: 5 });
  assert.deepEqual(ok, { r: 'tamam', attempts: 3 });

  await assert.rejects(withReconnect(async () => { throw new Error('kalici'); }, { budgetMs: 2000 }), (e) => e.attempts === 1);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(withReconnect(async () => { throw Object.assign(new Error('r'), { code: 'ECONNREFUSED' }); },
    { budgetMs: 10000, minDelayMs: 1000, signal: ac.signal }), (e) => e.code === 'ABORTED');
});
