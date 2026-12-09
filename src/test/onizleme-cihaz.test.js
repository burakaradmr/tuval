'use strict';
// Cihaz boyutlu canli onizleme: dogrulayici, sunucu akisi (sahte yakalama) ve gercek tarayici medya sorgusu.
// KATEGORI: bilesen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');
const { createApp } = require('../server');
const cihaz = require('../cihaz');
const common = require('../common');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = (n) => Buffer.from('\x89PNG-' + n);

test('cihaz: hazir ayarlar ve dogrulayici sinirlari', () => {
  assert.deepEqual(cihaz.PRESETS.map((p) => [p.id, p.width, p.height]), [['masaustu', 1440, 900], ['dizustu', 1280, 800], ['tablet', 768, 1024], ['mobil', 390, 844]]);
  assert.equal(cihaz.PRESETS[0].label, 'Masaüstü');
  assert.deepEqual(cihaz.validateViewport({ width: 390, height: 844 }), { width: 390, height: 844, key: '390x844' });
  assert.equal(cihaz.viewportKey({ width: 1, height: 2 }), '1x2');
  assert.ok(cihaz.validateViewport({ width: 320, height: 320 }) && cihaz.validateViewport({ width: 2560, height: 4000 }));
  for (const bad of [null, 5, 'x', [], {}, { width: 319, height: 800 }, { width: 2561, height: 800 }, { width: 800, height: 319 }, { width: 800, height: 4001 },
    { width: 800.5, height: 800 }, { width: '800', height: 800 }, { width: NaN, height: 800 }, { width: Infinity, height: 800 }, { width: 800 }]) {
    assert.equal(cihaz.validateViewport(bad), null, JSON.stringify(bad));
  }
  assert.equal(cihaz.parseKey('390x844').key, '390x844');
  assert.equal(cihaz.parseKey('abc'), null);
});

async function start(t, fake, dir) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cihaz-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz', previewCapture: fake });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  return { app, dir, call, ui: (m, p, b) => call(m, p, b, 'arayuz') };
}

test('servis: boyut yakalamaya gecer, goruntu boyut basina saklanir, once/canli ayni boyutta', async (t) => {
  const calls = []; let n = 0;
  const fake = async ({ url, width, height }) => { n++; calls.push({ width, height }); return { png: PNG(n), boxes: { kart: { x: 1, y: 2, w: width, h: 4, visible: true } }, elements: [{ sel: 'b' + n }], width, height, url, title: 'T' + n }; };
  const { call, ui } = await start(t, fake);
  await call('POST', '/api/plan', { session_id: 's-vp', summary: 's', preview_url: 'http://localhost:5173/', items: [{ id: 'kart', title: 'Kart', text: 'y', selector: '#kart' }] });
  await sleep(150);
  assert.deepEqual(calls[0], { width: 1280, height: 800 }, 'varsayilan boyut dizustu');
  let v = (await ui('GET', '/api/sessions/s-vp/preview')).json;
  assert.deepEqual(v.viewport, { width: 1280, height: 800, key: '1280x800' });
  assert.deepEqual(v.viewports, ['1280x800']);
  assert.equal(v.beforeMissing, false);
  assert.equal(v.presets.length, 4); assert.equal(v.presets[3].key, '390x844');
  assert.equal(JSON.stringify(v).includes('x-tuval'), false);

  const sessionBefore = (await ui('GET', '/api/sessions/s-vp')).json;
  for (const bad of [{ width: 100, height: 800 }, { width: 800, height: 5000 }, { width: 800.5, height: 800 }, { width: '800', height: 800 }, 'mobil', {}]) {
    const r = await ui('POST', '/api/sessions/s-vp/preview', { viewport: bad });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.match(r.json.error, /boyut/);
  }
  assert.equal(n, 1, 'gecersiz istek yakalama baslatmaz');

  const r = await ui('POST', '/api/sessions/s-vp/preview', { viewport: { width: 390, height: 844 } });
  assert.equal(r.status, 202); assert.equal(r.json.viewport.key, '390x844');
  await sleep(150);
  assert.deepEqual(calls[1], { width: 390, height: 844 });
  v = (await ui('GET', '/api/sessions/s-vp/preview')).json;
  assert.equal(v.before.width, 390, 'uygulama yazilmadi: bu boyutta once = simdiki'); assert.equal(v.live.width, 390); assert.equal(v.beforeMissing, false);
  assert.deepEqual(v.viewports.sort(), ['1280x800', '390x844']);
  assert.match((await ui('GET', '/api/sessions/s-vp/preview/before.png')).text, /PNG-2/);
  assert.match((await ui('GET', '/api/sessions/s-vp/preview/before.png?vp=1280x800')).text, /PNG-1/, 'diger boyut atilmadi');
  assert.equal((await ui('GET', '/api/sessions/s-vp/preview?elements=before')).json.elements[0].sel, 'b2');

  const sessionAfter = (await ui('GET', '/api/sessions/s-vp')).json;
  assert.equal(sessionAfter.revision, sessionBefore.revision);
  assert.deepEqual(sessionAfter.decisions, sessionBefore.decisions);
  assert.equal(sessionAfter.status, sessionBefore.status);
  assert.equal(sessionAfter.approvedRevision, sessionBefore.approvedRevision);

  await ui('POST', '/api/sessions/s-vp/preview', { viewport: { width: 1280, height: 800 } }); await sleep(150);
  v = (await ui('GET', '/api/sessions/s-vp/preview')).json;
  assert.equal(v.before.title, 'T1', 'eski boyutun oncesi korunur'); assert.equal(v.live.title, 'T3');
});

test('servis: yazma sonrasi yeni boyutta once yok (beforeMissing); boyut kalici', async (t) => {
  const calls = []; let n = 0;
  const fake = async ({ url, width, height }) => { n++; calls.push({ width, height }); return { png: PNG(n), boxes: {}, width, height, url, title: 'T' + n }; };
  const { app, dir, call, ui } = await start(t, fake);
  await call('POST', '/api/plan', { session_id: 's-bm', summary: 's', preview_url: 'http://localhost:5173/', items: [{ id: 'kart', title: 'Kart', text: 'y' }] });
  await sleep(150);
  await call('POST', '/api/event', { session_id: 's-bm', type: 'write_done', tool: 'Write', file: 'a.tsx' });
  await sleep(1800);
  const rev = (await ui('GET', '/api/sessions/s-bm')).json.revision;
  const r = await ui('POST', '/api/sessions/s-bm/preview', { viewport: { width: 768, height: 1024 } });
  assert.equal(r.status, 202); await sleep(150);
  assert.deepEqual(calls[calls.length - 1], { width: 768, height: 1024 });
  const v = (await ui('GET', '/api/sessions/s-bm/preview')).json;
  assert.equal(v.before, null, 'degismis uygulamadan once uretilmez');
  assert.equal(v.live.width, 768); assert.equal(v.beforeMissing, true);
  assert.equal((await ui('GET', '/api/sessions/s-bm/preview/before.png?vp=768x1024')).status, 404);
  assert.equal((await ui('GET', '/api/sessions/s-bm')).json.revision, rev);
  assert.equal((await ui('GET', '/api/sessions/s-bm/preview/before.png?vp=1280x800')).status, 200, 'eski boyutun oncesi duruyor');

  await app.close();
  const second = await start(t, fake, dir);
  assert.equal((await second.ui('GET', '/api/sessions/s-bm/preview')).json.viewport.key, '768x1024');
});

test('servis: boyut ve adres birlikte gonderilebilir', async (t) => {
  const calls = [];
  const fake = async ({ url, width, height }) => { calls.push({ url, width, height }); return { png: PNG(1), boxes: {}, width, height, url, title: 't' }; };
  const { ui } = await start(t, fake);
  const a = await ui('POST', '/api/sessions/start', { url: 'http://localhost:5173/' }); await sleep(150);
  const r = await ui('POST', '/api/sessions/' + a.json.id + '/preview', { url: 'http://127.0.0.1:3000/', viewport: { width: 1440, height: 900 } });
  assert.equal(r.status, 202); await sleep(150);
  assert.deepEqual(calls[calls.length - 1], { url: 'http://127.0.0.1:3000/', width: 1440, height: 900 });
});

function mediaSite() {
  const html = '<!doctype html><title>M</title><meta name="viewport" content="width=device-width"><style>body{margin:0}#k{width:900px;height:50px}@media (max-width:600px){#k{width:300px}}</style><div id="k"></div>';
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); });
  return listenBrowserSafe(srv).then(() => srv);
}

test('gercek tarayici: medya sorgusu boyuta gore kutulari degistirir', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  const srv = await mediaSite(); t.after(() => srv.close());
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  const mobil = await capture({ url, selectors: { k: '#k' }, width: 390, height: 844 });
  const masa = await capture({ url, selectors: { k: '#k' }, width: 1440, height: 900 });
  assert.equal(mobil.width, 390); assert.equal(masa.width, 1440);
  assert.equal(mobil.boxes.k.w, 300);
  assert.equal(masa.boxes.k.w, 900);
});

// Sprint 3 (Antigravity bulgusu): mobil oykunmede <meta name=viewport> olmayan sayfa 980px yerlesimle
// cizilip 390px'e kucultulur. DOM olcumleri goruntu pikseline cevrilmezse kutular yanlis bilesene oturur.
test('gercek tarayici: viewport meta olmayan sayfada mobil kutular ekran goruntusu pikseliyle hizali', { skip: !require('../onizleme').browserPath(), timeout: 60000 }, async (t) => {
  const http = require('node:http');
  const { capture, listenBrowserSafe } = require('../onizleme');
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>meta yok</title><style>body{margin:0}#tam{width:100%;height:50px}#yarim{margin-left:50%;width:25%;height:40px}</style><div id="tam">t</div><div id="yarim">y</div>'); });
  await listenBrowserSafe(srv); t.after(() => srv.close());
  const r = await capture({ url: 'http://127.0.0.1:' + srv.address().port + '/', width: 390, height: 844, selectors: { tam: '#tam', yarim: '#yarim' }, timeoutMs: 15000 });
  assert.equal(r.width, 390);
  assert.ok(Math.abs(r.boxes.tam.w - 390) <= 2, 'tam genislik ogesi goruntude 390px olmali: ' + r.boxes.tam.w);
  assert.ok(Math.abs(r.boxes.yarim.x - 195) <= 2 && Math.abs(r.boxes.yarim.w - 97.5) <= 2, 'yuzdelik oge goruntu pikseline olcekli: ' + JSON.stringify(r.boxes.yarim));
});
