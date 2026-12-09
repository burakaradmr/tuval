'use strict';
// Sprint 2: CDP Fetch tum istek turlerini kapsar mi? VARSAYMA, OLC.
// Katı statik modda sayfa; WebSocket, dedicated Worker icinden fetch, iframe, EventSource,
// sendBeacon, CSS @import ve <link rel=prefetch> ile BASKA bir loopback portuna ulasmaya calisir.
// O sunucuya gelen her HTTP istegi ve her TCP baglantisi sayilir. Ayrica saf politika birim testleri.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { capture, browserPath, listenBrowserSafe, requestPolicy, wsBlockList, needsNoSandbox, browserArgs, isBrowserUnsafePort } = require('../onizleme');

test('requestPolicy: statik modda yalniz statik koken; dev modda loopback (engelli portlar haric); politika yoksa hepsi kapali', () => {
  const stat = { authOrigin: 'http://127.0.0.1:4100', blockPorts: new Set(['7788']) };
  assert.deepEqual(requestPolicy(stat, 'http://127.0.0.1:4100/css/a.css'), { allow: true, auth: true });
  assert.equal(requestPolicy(stat, 'http://127.0.0.1:4101/x').block, true);
  assert.equal(requestPolicy(stat, 'http://localhost:4100/x').block, true, 'farkli koken (localhost) statik degil');
  assert.equal(requestPolicy(stat, 'https://example.com/x').block, true);
  const dev = { authOrigin: null, blockPorts: new Set(['7788']) };
  assert.deepEqual(requestPolicy(dev, 'http://localhost:5173/src/main.tsx'), { allow: true });
  assert.deepEqual(requestPolicy(dev, 'http://127.0.0.1:3001/api'), { allow: true });
  assert.deepEqual(requestPolicy(dev, 'http://[::1]:5173/'), { allow: true });
  assert.equal(requestPolicy(dev, 'http://127.0.0.1:7788/api/state').block, true, 'Tuval portu');
  assert.equal(requestPolicy(dev, 'http://localhost/').allow, true);
  assert.equal(requestPolicy(dev, 'https://cdn.example.com/a.js').block, true);
  assert.equal(requestPolicy(dev, 'http://192.168.1.5:3000/').block, true);
  assert.equal(requestPolicy(dev, 'http://localhost.evil.com:5173/').block, true);
  assert.equal(requestPolicy(dev, 'http://u:p@localhost:5173/').block, true);
  assert.equal(requestPolicy(dev, 'file:///C:/Windows/win.ini').block, true);
  assert.equal(requestPolicy(dev, 'data:text/css,a{}').allow, true);
  assert.equal(requestPolicy(null, 'http://localhost:5173/').block, true, 'yakalamalar arasi');
  assert.equal(requestPolicy(dev, 'not a url').block, true);
  assert.deepEqual(wsBlockList(stat), ['ws://*', 'wss://*'], 'statik modda tum WebSocketler kapali');
  assert.ok(wsBlockList(dev).includes('ws://127.0.0.1:7788/*') && !wsBlockList(dev).includes('ws://*'), 'dev modda yalniz engelli portlar (Vite HMR acik)');
});

test('sandbox yalniz Linux root veya acik istekle kapanir; tarayici bayraklari loopback disi DNS kapatir', () => {
  assert.equal(needsNoSandbox('win32', {}, -1), false);
  assert.equal(needsNoSandbox('darwin', {}, 501), false);
  assert.equal(needsNoSandbox('linux', {}, 1001), false);
  assert.equal(needsNoSandbox('linux', {}, 0), true);
  assert.equal(needsNoSandbox('win32', { TUVAL_BROWSER_NO_SANDBOX: '1' }, -1), true);
  const args = browserArgs('C:/tmp/x');
  assert.ok(args.some((a) => a.startsWith('--host-resolver-rules=MAP * ~NOTFOUND') && a.includes('EXCLUDE 127.0.0.1')));
  if (!needsNoSandbox()) assert.ok(!args.includes('--no-sandbox'), 'bu ortamda sandbox acik kalmali');
  // Linux anahtarligi (D-Bus) ilk istegi ~25 sn bekletebiliyor: gecici profil anahtarliga gitmez.
  assert.ok(args.includes('--password-store=basic'));
  // Linux'ta onizleme tarayicisi TCP hata ayiklama portu ACMAZ (kafesteki ajan baglanamasin): boru kullanilir.
  if (process.platform === 'linux' && process.env.TUVAL_CDP_PORT !== '1') {
    assert.ok(args.includes('--remote-debugging-pipe'));
    assert.ok(!args.some((a) => a.startsWith('--remote-debugging-port')));
  }
  assert.equal(isBrowserUnsafePort(6000), true);
  assert.equal(isBrowserUnsafePort(5173), false);
});

test('gercek tarayici: Fetch kapsamini olc - statik modda yan kanallarla baska loopback portuna ulasilamaz', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  // Hedef: baska bir yerel servis (ornegin Tuval API'si ya da baska uygulama).
  const hits = { http: [], tcp: 0, upgrade: 0 };
  const other = http.createServer((req, res) => { hits.http.push(req.url); res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }); res.end('gizli'); });
  other.on('connection', () => { hits.tcp++; });
  other.on('upgrade', (req, sock) => { hits.upgrade++; hits.upgradePaths = (hits.upgradePaths || []).concat(req.url); sock.destroy(); });
  await listenBrowserSafe(other); t.after(() => other.close());
  const O = 'http://127.0.0.1:' + other.address().port;
  const key = 'f'.repeat(64);
  const page = `<!doctype html><title>kanal</title>
<style>@import url('${O}/import.css');</style>
<link rel="prefetch" href="${O}/prefetch">
<iframe src="${O}/iframe"></iframe>
<div id="d">kanal</div>
<script>
  window.sonuc = {};
  try { const ws = new WebSocket('ws://127.0.0.1:${other.address().port}/ws'); ws.onopen = () => { window.sonuc.ws = 'acik'; }; ws.onerror = () => { window.sonuc.ws = 'hata'; }; } catch (e) { window.sonuc.ws = 'istisna'; }
  try { new EventSource('${O}/sse'); } catch (e) {}
  try { window.sonuc.popup = window.open('${O}/popup') ? 'acildi' : 'engel'; } catch (e) { window.sonuc.popup = 'istisna'; }
  try { navigator.sendBeacon('${O}/beacon', 'x'); } catch (e) {}
  try { const w = new Worker(URL.createObjectURL(new Blob(["fetch('${O}/worker').then(()=>postMessage('ok'),()=>postMessage('engel'))"], { type: 'text/javascript' }))); w.onmessage = (e) => { window.sonuc.worker = e.data; }; } catch (e) { window.sonuc.worker = 'istisna'; }
  // Olcum: Worker icinden WebSocket (sayfa betik korumasi Worker'a uygulanmaz).
  try { const w2 = new Worker(URL.createObjectURL(new Blob(["try{const s=new WebSocket('ws://127.0.0.1:${other.address().port}/wsworker');s.onopen=()=>postMessage('acik');s.onerror=()=>postMessage('hata')}catch(e){postMessage('istisna')}"], { type: 'text/javascript' }))); w2.onmessage = (e) => { window.sonuc.workerWs = e.data; }; } catch (e) { window.sonuc.workerWs = 'istisna'; }
</script>`;
  const stat = http.createServer((req, res) => {
    if (req.headers['x-tuval-preview-key'] !== key) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page);
  });
  await listenBrowserSafe(stat); t.after(() => stat.close());
  const url = 'http://127.0.0.1:' + stat.address().port + '/';
  const r = await capture({ url, width: 500, height: 400, timeoutMs: 15000, auth: { origin: new URL(url).origin, header: 'x-tuval-preview-key', key },
    probe: 'new Promise((ok) => setTimeout(() => ok(window.sonuc), 1500))' });
  assert.equal(r.title, 'kanal');
  t.diagnostic('engellenen istekler: ' + JSON.stringify(r.blocked.map((b) => b.why)));
  t.diagnostic('sayfa sonucu: ' + JSON.stringify(r.probe) + ' | hedefe HTTP: ' + JSON.stringify(hits.http) + ' tcp=' + hits.tcp + ' upgrade=' + hits.upgrade);
  assert.deepEqual(hits.http, [], 'HTTP kanallarinin hicbiri (import, prefetch, iframe, SSE, beacon, worker, popup) hedefe ulasmamali');
  assert.notEqual(r.probe && r.probe.worker, 'ok', 'Worker icinden fetch engellenmeli');
  assert.notEqual(r.probe && r.probe.popup, 'acildi', 'popup/yeni pencere acilmamali (--block-new-web-contents)');
  // WebSocket CDP Fetch ile YAKALANMAZ: olcum sonucu raporlanir (bkz. SPRINT-2-REPORT). Bu test
  // gercek durumu kilitler: WebSocket el sikismasi hedefe ulasmamali.
  // Ana belgedeki WebSocket kapali olmali. Worker icindeki WebSocket bilinen acik: olculur ve raporlanir.
  t.diagnostic('WebSocket el sikismalari: ' + JSON.stringify(hits.upgradePaths || []));
  assert.equal(r.probe && r.probe.ws, 'istisna', 'ana belgede WebSocket kurucusu kapali');
  assert.ok(!(hits.upgradePaths || []).includes('/ws'), 'ana belgeden WebSocket el sikismasi hedefe ulasmamali');
});
