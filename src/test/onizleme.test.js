'use strict';
// Canli onizleme: adres kurali, gercek tarayici yakalamasi (yerel ornek sayfa) ve servis akisi.
// KATEGORI: bilesen. Onaylar yok; gercek kullanici uygulamasi kullanilmaz (gecici TEST sayfasi).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { allowedUrl, capture, browserPath, listenBrowserSafe } = require('../onizleme');
const { createApp } = require('../server');
const common = require('../common');

test('onizleme adresi: yalniz yerel http(s), Tuval portu ve kimlik bilgisi yok', () => {
  assert.equal(allowedUrl('http://localhost:5173/', 7788), 'http://localhost:5173/');
  assert.equal(allowedUrl('http://127.0.0.1:3000/kart?x=1', 7788), 'http://127.0.0.1:3000/kart?x=1');
  for (const bad of ['https://example.com', 'http://192.168.1.5:3000', 'file:///C:/x.html', 'http://localhost:7788/',
    'http://user:pw@localhost:3000/', 'javascript:alert(1)', 'http://localhost.evil.com:3000', '', 42]) {
    assert.equal(allowedUrl(bad, 7788), null, String(bad));
  }
});

function sampleSite() {
  const html = '<!doctype html><title>TEST kart</title><style>body{margin:0;font:16px sans-serif}#kart{margin:40px;width:300px;height:180px;border:1px solid #333}#gizli{display:none}</style>' +
    '<div id="kart"><h1 class="kelime">apple</h1><p id="gizli">elma</p></div><button id="goster">Goster</button>';
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); });
  return listenBrowserSafe(srv).then(() => srv);
}

test('gercek tarayici: yerel sayfanin goruntusu ve plan parcalarinin kutulari', { skip: !browserPath(), timeout: 40000 }, async (t) => {
  const srv = await sampleSite(); t.after(() => srv.close());
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  const r = await capture({ url, selectors: { kart: '#kart', kelime: '.kelime', anlam: '#gizli', yok: '#olmayan', bozuk: '###' }, width: 800, height: 600 });
  assert.equal(r.png.subarray(1, 4).toString(), 'PNG');
  assert.equal(r.title, 'TEST kart');
  assert.deepEqual([r.boxes.kart.x, r.boxes.kart.y, r.boxes.kart.w, r.boxes.kart.h], [40, 40, 302, 182]);
  assert.equal(r.boxes.kart.visible, true);
  assert.equal(r.boxes.anlam.visible, false, 'gizli parca gorunmez olarak isaretlenir');
  assert.equal(r.boxes.yok, null);
  assert.equal(r.boxes.bozuk, null, 'gecersiz secici hata vermez');
});

test('servis: plan preview_url ile once goruntusu, yazma olayindan sonra canli goruntu; uclar yalniz arayuz', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-onz-'));
  let n = 0; const calls = [];
  const fake = async ({ url, selectors }) => { n++; calls.push({ url, selectors }); return { png: Buffer.from('\x89PNG-' + n), boxes: { kart: { x: 1, y: 2, w: 3, h: 4, visible: true } }, width: 800, height: 600, url, title: 'T' + n }; };
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz', previewCapture: fake });
  const port = await app.listen(0); t.after(() => app.close());
  const base = 'http://127.0.0.1:' + port;
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: base, token: tok, timeoutMs: 5000 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const bad = await call('POST', '/api/plan', { session_id: 's-onz', summary: 's', preview_url: 'https://example.com', items: [{ id: 'kart', title: 'Kart', text: 'x' }] });
  assert.match(bad.json.preview_error, /yerel/);
  const ok = await call('POST', '/api/plan', { session_id: 's-onz', summary: 's', preview_url: 'http://localhost:5173/', items: [{ id: 'kart', title: 'Kart', text: 'y', selector: '#kart' }] });
  assert.equal(ok.status, 200); assert.equal(ok.json.preview_error, undefined);
  await sleep(100);
  assert.equal(n, 1); assert.deepEqual(calls[0].selectors, { kart: '#kart' });

  assert.equal((await call('GET', '/api/sessions/s-onz/preview')).status, 403, 'ajan anahtari onizlemeyi okuyamaz');
  const meta = await call('GET', '/api/sessions/s-onz/preview', undefined, 'arayuz');
  assert.equal(meta.json.url, 'http://localhost:5173/');
  assert.equal(meta.json.before.title, 'T1');
  assert.deepEqual(meta.json.live.boxes.kart, { x: 1, y: 2, w: 3, h: 4, visible: true });
  const png = await call('GET', '/api/sessions/s-onz/preview/before.png', undefined, 'arayuz');
  assert.equal(png.status, 200); assert.match(png.text, /PNG-1/);

  await call('POST', '/api/event', { session_id: 's-onz', type: 'write_done', tool: 'Write', file: 'web/kart.tsx' });
  await sleep(1800);
  const after = await call('GET', '/api/sessions/s-onz/preview', undefined, 'arayuz');
  assert.equal(after.json.before.title, 'T1', 'once goruntusu korunur');
  assert.equal(after.json.live.title, 'T2', 'yazmadan sonra canli goruntu yenilenir');

  assert.equal((await call('POST', '/api/sessions/s-onz/preview', { url: 'http://localhost:' + port + '/' }, 'arayuz')).status, 400, 'Tuval kendi portunu yakalayamaz');
  const manual = await call('POST', '/api/sessions/s-onz/preview', { url: 'http://127.0.0.1:3000/' }, 'arayuz');
  assert.equal(manual.status, 202); await sleep(100);
  assert.equal(n, 3); assert.equal(calls[2].url, 'http://127.0.0.1:3000/');
});

test('gercek tarayici: yerel sayfa dis siteye yonlenirse goruntu alinmaz (Argon B2)', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  const srv = http.createServer((req, res) => { res.writeHead(302, { location: 'http://example.com/' }); res.end(); });
  await listenBrowserSafe(srv); t.after(() => srv.close());
  await assert.rejects(capture({ url: 'http://127.0.0.1:' + srv.address().port + '/', width: 400, height: 300 }), (e) => e.code === 'NAV');
});

test('servis: ayni plan tekrar gonderilse de onizleme adresi islenir; yalniz dosya yazmasi yeniler (Argon B1, B2)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-onz2-'));
  let n = 0; const urls = [];
  const fake = async ({ url }) => { n++; urls.push(url); return { png: Buffer.from('PNG'), boxes: {}, width: 1, height: 1, url, title: 't' }; };
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz', previewCapture: fake });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b) => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: 'ajan', timeoutMs: 5000 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const items = [{ id: 'a', title: 'A', text: 'x' }];
  await call('POST', '/api/plan', { session_id: 's-dup', summary: 's', items });
  const again = await call('POST', '/api/plan', { session_id: 's-dup', summary: 's', items, preview_url: 'http://localhost:5173/' });
  assert.equal(again.json.duplicate, true);
  await sleep(100);
  assert.deepEqual(urls, ['http://localhost:5173/'], 'ayni plan + yeni adres onizlemeyi baslatir');
  await call('POST', '/api/event', { session_id: 's-dup', type: 'bash_done', tool: 'Bash', command: 'npm test' });
  await sleep(1800);
  assert.equal(n, 1, 'komut calistirmak tarayici acmaz');
});

test('warm browser: art arda yakalamalarda eski sayfanin DOMu tekrar kullanilmaz', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  let version = 1;
  const srv = http.createServer((req, res) => {
    const label = 'VERSION-' + version;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>' + label + '</title><main><h1 id="version">' + label + '</h1></main>');
  });
  await listenBrowserSafe(srv); t.after(() => srv.close());
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  for (let i = 1; i <= 3; i++) {
    version = i;
    const result = await capture({ url, width: 600, height: 400 });
    assert.equal(result.title, 'VERSION-' + i, 'gezinme sonucu eski belgenin basligini kullanamaz');
    assert.ok(result.elements.some((e) => e.tag === 'h1' && e.text === 'VERSION-' + i),
      'yeni DOM icindeki etiket haritaya gelmeli');
  }
});
