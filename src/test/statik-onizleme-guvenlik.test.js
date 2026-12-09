'use strict';
// Statik onizleme sunucusu: oturum anahtari, Host denetimi, gizli dosya, symlink/junction ve
// cokme regresyonlari (2026-12-01 sprint). Bu testler duzeltmeden once 5 acigi da yakaliyordu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp, createStaticHandler } = require('../server');

function makeProject() {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval st guv-')); // bosluklu yol bilerek
  fs.writeFileSync(path.join(proj, 'index.html'), '<!doctype html><h1>Statik</h1>');
  fs.writeFileSync(path.join(proj, 'app.css'), 'h1{color:red}');
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(proj, '.git'));
  fs.writeFileSync(path.join(proj, '.git', 'config'), '[core]');
  fs.mkdirSync(path.join(proj, 'alt'));
  fs.writeFileSync(path.join(proj, 'alt', 'index.html'), '<p>alt</p>');
  fs.writeFileSync(path.join(proj, 'logo..dark.svg'), '<svg/>');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-dis-'));
  fs.writeFileSync(path.join(outside, 'gizli.txt'), 'DIS');
  let linked = false;
  try { fs.symlinkSync(outside, path.join(proj, 'baglanti'), process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch { /* izin yok */ }
  return { proj, outside, linked };
}

function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

const KH = (key) => ({ 'x-tuval-preview-key': key });

function get(port, p, headers = {}) {
  return new Promise((ok, bad) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: Object.assign({ host: '127.0.0.1:' + port }, headers) }, (r) => {
      let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => ok({ status: r.statusCode, body: b, headers: r.headers }));
    }).on('error', bad);
  });
}

test('statik onizleme: anahtarsiz/yanlis anahtar 401, dogru anahtar BASLIKTA 200; sorgu (?k=) ve cerez anahtar yerine gecmez', async () => {
  const { proj } = makeProject();
  const key = 'a'.repeat(64);
  let srv;
  srv = await listen(createStaticHandler({ root: proj, key, getPort: () => srv.address().port }));
  const port = srv.address().port;
  try {
    assert.equal((await get(port, '/')).status, 401);
    assert.equal((await get(port, '/', KH('b'.repeat(64)))).status, 401);
    assert.equal((await get(port, '/', KH('kisa'))).status, 401);
    // Sprint 2: anahtar URL'de tasinmaz; eski ?k= bicimi artik kabul edilmez.
    assert.equal((await get(port, '/?k=' + key)).status, 401);
    const ok = await get(port, '/', KH(key));
    assert.equal(ok.status, 200);
    assert.match(ok.body, /Statik/);
    // Cerezler porta bagli degildir (Codex denetimi): anahtar cerezle dagitilmaz ve cerez kabul edilmez.
    assert.equal(ok.headers['set-cookie'], undefined);
    assert.equal((await get(port, '/app.css', { cookie: 'tuval_pv_' + port + '=' + key })).status, 401);
    const css = await get(port, '/app.css', KH(key));
    assert.equal(css.status, 200);
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(css.headers['x-content-type-options'], 'nosniff');
    assert.equal(css.headers['content-length'], String('h1{color:red}'.length));
    // HEAD govdesiz, boyut stat'tan.
    const head = await new Promise((done) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/app.css', method: 'HEAD', headers: Object.assign({ host: '127.0.0.1:' + port }, KH(key)) }, (x) => { x.resume(); x.on('end', () => done(x)); });
      r.end();
    });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers['content-length'], String('h1{color:red}'.length));
    // Alt klasor index'i ve meshru '..' iceren dosya adi (yanlis pozitif olmamali).
    assert.equal((await get(port, '/alt/', KH(key))).body, '<p>alt</p>');
    assert.equal((await get(port, '/logo..dark.svg', KH(key))).status, 200);
  } finally { srv.close(); }
});

test('statik onizleme: Host basligi yalniz loopback + ayni port (DNS rebinding)', async () => {
  const { proj } = makeProject();
  const key = 'c'.repeat(64);
  let srv;
  srv = await listen(createStaticHandler({ root: proj, key, getPort: () => srv.address().port }));
  const port = srv.address().port;
  try {
    assert.equal((await get(port, '/', Object.assign({ host: 'evil.example:' + port }, KH(key)))).status, 421);
    assert.equal((await get(port, '/', Object.assign({ host: '127.0.0.1:1' }, KH(key)))).status, 421);
    assert.equal((await get(port, '/', Object.assign({ host: 'localhost:' + port }, KH(key)))).status, 200);
  } finally { srv.close(); }
});

test('statik onizleme: .env/.git, traversal, NUL, ters bolu, ADS ve symlink/junction kok disi reddedilir; sunucu cokmez', async () => {
  const { proj, linked } = makeProject();
  const key = 'd'.repeat(64);
  let srv;
  srv = await listen(createStaticHandler({ root: proj, key, getPort: () => srv.address().port }));
  const port = srv.address().port;
  const h = KH(key);
  try {
    for (const p of ['/.env', '/.git/config', '/%2Eenv', '/alt/../.env', '/%2e%2e/package.json', '/..%2f..%2fx',
      '/a%00b', '/index.html%00.png', '/alt%5C..%5C.env', '/index.html::$DATA', '/C:/Windows/win.ini']) {
      const r = await get(port, p, h);
      assert.ok([400, 403, 404].includes(r.status), p + ' -> ' + r.status);
      assert.doesNotMatch(r.body, /SECRET|\[core\]/, p);
    }
    let aliased = false;
    try { fs.symlinkSync(path.join(proj, '.env'), path.join(proj, 'config.txt'), 'file'); aliased = true; } catch { /* Windows'ta symlink izni yok */ }
    if (aliased) {
      const r = await get(port, '/config.txt', h);
      assert.equal(r.status, 403, 'kok icindeki .env takma adi da gizli sayilmali');
      assert.doesNotMatch(r.body, /SECRET/);
    }
    if (linked) {
      const r = await get(port, '/baglanti/gizli.txt', h);
      assert.equal(r.status, 403, 'symlink/junction kok disina cikmamali');
      assert.doesNotMatch(r.body, /DIS/);
    }
    // Hepsinden sonra sunucu hala ayakta.
    assert.equal((await get(port, '/', h)).status, 200);
    assert.equal((await new Promise((ok) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'POST', headers: Object.assign({ host: '127.0.0.1:' + port }, h) }, (r) => { r.resume(); ok(r.statusCode); });
      req.end();
    })), 405);
  } finally { srv.close(); }
});

test('createApp statik onizleme: yakalama anahtari tarayici katmanina BASLIK olarak verilir, URL/API/meta veriye sizmaz, Tuval portu engellenir; %00 servisi dusurmez', async () => {
  const { proj } = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-guv-data-'));
  let capturedUrl = null, capturedAuth = null, capturedBlock = null;
  const app = createApp({
    dataDir,
    maxWaitMs: 5000,
    previewCapture: async ({ url, auth, blockPorts }) => {
      capturedUrl = url; capturedAuth = auth; capturedBlock = blockPorts;
      const res = await fetch(url, { headers: { [auth.header]: auth.key } });
      assert.equal(res.status, 200);
      assert.equal((await fetch(url)).status, 401, 'anahtarsiz adres reddedilmeli');
      // NUL baytli istek: eskiden yakalanmamis istisna ile tum Tuval surecini cokertiyordu.
      const nul = await fetch(new URL('/a%00b', url).toString(), { headers: { [auth.header]: auth.key } });
      assert.ok(nul.status >= 400);
      return { png: Buffer.from('PNG'), boxes: {}, width: 800, height: 600, url, title: 'Statik' };
    },
  });
  const port = await app.listen(0);
  try {
    const key = new URL(app.getSetupUrl()).searchParams.get('key');
    const setupRes = await fetch(`http://127.0.0.1:${port}/bootstrap?key=${key}`, { redirect: 'manual' });
    const uiKey = JSON.parse((await setupRes.text()).match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]);
    await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tuval-token': app.token },
      body: JSON.stringify({ session_id: 'stg-1', cwd: proj, prompt: 'test' }),
    });
    await fetch(`http://127.0.0.1:${port}/api/sessions/stg-1/preview`, { headers: { 'x-tuval-ui': uiKey } });
    let meta = {};
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 60));
      meta = await (await fetch(`http://127.0.0.1:${port}/api/sessions/stg-1/preview`, { headers: { 'x-tuval-ui': uiKey } })).json();
      if (meta.live) break;
    }
    assert.ok(meta.live, 'onizleme yakalanmali: ' + JSON.stringify(meta));
    assert.doesNotMatch(capturedUrl, /[?&]k=/, 'anahtar URL\'de tasinmaz');
    assert.equal(capturedAuth.origin, new URL(capturedUrl).origin);
    assert.equal(capturedAuth.header, 'x-tuval-preview-key');
    assert.match(capturedAuth.key, /^[0-9a-f]{64}$/);
    assert.deepEqual(capturedBlock, [port], 'Tuval\'in kendi portu sayfa icin engellenir');
    const k = capturedAuth.key;
    const stateText = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-tuval-ui': uiKey } })).text();
    const metaText = JSON.stringify(meta);
    assert.ok(!stateText.includes(k), 'anahtar /api/state yanitinda olmamali');
    assert.ok(!metaText.includes(k), 'anahtar onizleme meta verisinde olmamali');
    assert.doesNotMatch(meta.url, /\?k=/);
    // Tuval servisi hala yanit veriyor.
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-tuval-ui': uiKey } })).status, 200);
  } finally {
    await app.close();
  }
});

test('createApp yeniden baslatma: diskten gelen eski otomatik statik adres yeni porta guncellenir; elle verilen adres korunur', async () => {
  const { proj } = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-restart-'));
  const urls = [], auths = [];
  const mk = () => createApp({
    dataDir, maxWaitMs: 5000,
    previewCapture: async ({ url, auth }) => { urls.push(url); auths.push(auth); const r = await fetch(url, { headers: auth ? { [auth.header]: auth.key } : {} }); assert.equal(r.status, 200); return { png: Buffer.from('PNG'), boxes: {}, width: 1, height: 1, url, title: '' }; },
  });
  async function openUi(app, port) {
    const key = new URL(app.getSetupUrl()).searchParams.get('key');
    return (await fetch(`http://127.0.0.1:${port}/bootstrap?key=${key}`, { redirect: 'manual' })).text().then(h => JSON.parse(h.match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]));
  }
  async function waitLive(port, cookie, sid) {
    let meta = {};
    for (let i = 0; i < 60; i++) {
      await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/preview`, { headers: { 'x-tuval-ui': cookie } }).then((r) => r.json()).then((m) => { meta = m; });
      if (meta.live) return meta;
      await new Promise((r) => setTimeout(r, 60));
    }
    return meta;
  }
  let app = mk(); let port = await app.listen(0);
  let firstUrl;
  try {
    const cookie = await openUi(app, port);
    await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tuval-token': app.token }, body: JSON.stringify({ session_id: 'rs-1', cwd: proj, prompt: 't' }) });
    const meta = await waitLive(port, cookie, 'rs-1');
    assert.ok(meta.live, 'ilk yakalama');
    firstUrl = meta.url;
  } finally { await app.close(); }
  // Ikinci surec: ayni veri klasoru, eski statik port kapali.
  app = mk(); port = await app.listen(0);
  try {
    const cookie = await openUi(app, port);
    const meta = await waitLive(port, cookie, 'rs-1');
    assert.ok(meta.live, 'yeniden baslatmadan sonra yakalama: ' + JSON.stringify(meta));
    assert.notEqual(meta.url, firstUrl, 'eski kapali porttaki adres guncellenmeli');
    assert.ok(auths.at(-1) && /^[0-9a-f]{64}$/.test(auths.at(-1).key), 'yeni statik sunucu anahtarla yakalanmali');
  } finally { await app.close(); }
});

test('onceki surumden kalan oturum (previewAuto yok): olu statik port kendini onarir, canli porttaki adres korunur', async () => {
  const { proj } = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-legacy-'));
  // Canli ama YAVAS gelistirme sunucusu (Vite ilk derleme gibi, 2,5 sn): olu sayilmamali (DeepSeek denetimi).
  const live = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>dev</p>'); }, 2500); });
  await new Promise((ok) => live.listen(0, '127.0.0.1', ok));
  const liveUrl = 'http://127.0.0.1:' + live.address().port + '/';
  const dead = http.createServer(); await new Promise((ok) => dead.listen(0, '127.0.0.1', ok));
  const deadUrl = 'http://127.0.0.1:' + dead.address().port + '/'; await new Promise((ok) => dead.close(ok));
  const urls = [], auths = [];
  const app = createApp({ dataDir, maxWaitMs: 5000, previewCapture: async ({ url, auth }) => { urls.push(url); auths.push(auth); return { png: Buffer.from('PNG'), boxes: {}, width: 1, height: 1, url, title: '' }; } });
  const port = await app.listen(0);
  try {
    const key = new URL(app.getSetupUrl()).searchParams.get('key');
    const cookie = await (await fetch(`http://127.0.0.1:${port}/bootstrap?key=${key}`, { redirect: 'manual' })).text().then(h => JSON.parse(h.match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]));
    for (const sid of ['lg-dead', 'lg-live']) {
      await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tuval-token': app.token }, body: JSON.stringify({ session_id: sid, cwd: proj, prompt: 't' }) });
    }
    await app.close();
    // Eski surum kaydi: previewUrl var, previewAuto alani yok.
    const modelFile = path.join(dataDir, 'model.json');
    const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
    model.sessions['lg-dead'].previewUrl = deadUrl; delete model.sessions['lg-dead'].previewAuto;
    model.sessions['lg-live'].previewUrl = liveUrl; delete model.sessions['lg-live'].previewAuto;
    fs.writeFileSync(modelFile, JSON.stringify(model));
  } catch (e) { await app.close(); throw e; }
  const app2 = createApp({ dataDir, maxWaitMs: 5000, previewCapture: async ({ url, auth }) => { urls.push(url); auths.push(auth); return { png: Buffer.from('PNG'), boxes: {}, width: 1, height: 1, url, title: '' }; } });
  const port2 = await app2.listen(0);
  try {
    const key = new URL(app2.getSetupUrl()).searchParams.get('key');
    const cookie = await (await fetch(`http://127.0.0.1:${port2}/bootstrap?key=${key}`, { redirect: 'manual' })).text().then(h => JSON.parse(h.match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]));
    const meta = async (sid) => {
      await fetch(`http://127.0.0.1:${port2}/api/sessions/${sid}/preview`, { method: 'POST', headers: { 'x-tuval-ui': cookie, 'content-type': 'application/json', origin: `http://127.0.0.1:${port2}` }, body: '{}' });
      let m = {};
      for (let i = 0; i < 100 && !m.live; i++) { await new Promise((r) => setTimeout(r, 60)); m = await (await fetch(`http://127.0.0.1:${port2}/api/sessions/${sid}/preview`, { headers: { 'x-tuval-ui': cookie } })).json(); }
      return m;
    };
    const d = await meta('lg-dead');
    assert.ok(d.live, 'olu port onarilip yakalanmali: ' + JSON.stringify(d));
    assert.notEqual(d.url, deadUrl);
    assert.ok(auths.some((a) => a && /^[0-9a-f]{64}$/.test(a.key)), 'yeni statik adres anahtarla yakalanmali');
    const l = await meta('lg-live');
    assert.equal(l.url, liveUrl, 'canli uygulama adresi ezilmemeli');
    assert.ok(urls.includes(liveUrl));
  } finally { await app2.close(); live.close(); }
});
