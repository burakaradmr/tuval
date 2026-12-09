'use strict';
// Gercek canli onizleme: gercek gezinme + dis kaynaklar (CSS/JS/resim/yazi tipi/ES modulu) ve ag yalitimi.
// KATEGORI: bilesen. Gecici TEST projeleri os.tmpdir() altinda kurulur ve silinir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');

const SKIP = !browserPath();
const OPT = { skip: SKIP, timeout: 60000 };
const KEY = 'test-anahtar-123';
const HDR = 'x-tuval-preview-key';
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json' };
const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// Gecici proje: { 'yol/dosya': icerik } -> dizin
function mkProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-gercek-'));
  for (const [rel, data] of Object.entries(files)) {
    const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data);
  }
  return dir;
}

// Kucuk statik sunucu. opts.key varsa her istekte baslik zorunlu (yoksa 401 kaydedilir).
// log: gelen yollar, bad: 401 donen yollar.
function serve(dir, opts = {}) {
  const log = []; const bad = [];
  const srv = http.createServer((req, res) => {
    const p = decodeURIComponent(req.url.split('?')[0]);
    log.push(p);
    if (opts.key && req.headers[HDR] !== opts.key) { bad.push(p); res.writeHead(401); return res.end('yetkisiz'); }
    let f = path.join(dir, p); if (!f.startsWith(dir)) { res.writeHead(403); return res.end(); }
    if (p.endsWith('/')) f = path.join(f, 'index.html');
    fs.readFile(f, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('yok'); }
      res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); res.end(buf);
    });
  });
  return listenBrowserSafe(srv).then(() => ({ srv, log, bad, port: srv.address().port,
    origin: 'http://127.0.0.1:' + srv.address().port }));
}

// Proje + sunucu kur; t.after ile temizle.
async function site(t, files, opts) {
  const dir = mkProject(files); const s = await serve(dir, opts);
  t.after(() => { s.srv.close(); if (s.srv.closeAllConnections) s.srv.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  return s;
}

function shot(name, r) {
  const d = process.env.TUVAL_PREVIEW_SHOTS;
  if (!d) return;
  fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name + '.png'), r.png);
}

function isPng(r) { assert.equal(r.png.subarray(1, 4).toString(), 'PNG'); }

// Sistemde bulunan bir TTF (yazi tipi testi icin); yoksa null.
function systemFont() {
  const fixed = ['C:/Windows/Fonts/arial.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf'];
  for (const f of fixed) if (fs.existsSync(f)) return f;
  const walk = (d, depth) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isFile() && /\.ttf$/i.test(e.name)) return p;
      if (e.isDirectory() && depth > 0) { const r = walk(p, depth - 1); if (r) return r; }
    }
    return null;
  };
  return walk('/usr/share/fonts', 4);
}

test('gercek onizleme 1: panel harici CSS/JS (goreli, kok-mutlak, ic ice klasor) ile gercekten stillenir', OPT, async (t) => {
  const s = await site(t, {
    'index.html': '<!doctype html><title>Panel</title><link rel="stylesheet" href="css/app.css"><link rel="stylesheet" href="/css/root.css">' +
      '<div id="panel">Panel</div><script src="js/app.js"></script><script src="/js/deep/more/extra.js"></script>',
    'css/app.css': '#panel{width:321px;height:120px;color:rgb(10, 20, 30);background:rgb(200, 220, 240)}',
    'css/root.css': '#panel{border:3px solid rgb(255, 0, 0)}',
    'js/app.js': 'var d=document.createElement("div");d.id="js-ok";d.textContent="js calisti";document.body.appendChild(d);',
    'js/deep/more/extra.js': 'document.body.setAttribute("data-deep","evet");',
  });
  const r = await capture({ url: s.origin + '/', selectors: { panel: '#panel', jsok: '#js-ok' }, width: 800, height: 600,
    probe: '(() => { const p = document.querySelector("#panel"); const c = getComputedStyle(p);' +
      'return { w: c.width, color: c.color, bg: c.backgroundColor, border: c.borderTopColor, js: (document.querySelector("#js-ok")||{}).textContent, deep: document.body.dataset.deep }; })()' });
  isPng(r); shot('dashboard', r);
  assert.equal(r.title, 'Panel');
  assert.equal(r.probe.w, '321px', 'goreli CSS uygulandi');
  assert.equal(r.probe.color, 'rgb(10, 20, 30)');
  assert.equal(r.probe.bg, 'rgb(200, 220, 240)');
  assert.equal(r.probe.border, 'rgb(255, 0, 0)', 'kok-mutlak CSS uygulandi');
  assert.equal(r.probe.js, 'js calisti', 'harici JS DOM uretti');
  assert.equal(r.probe.deep, 'evet', 'ic ice klasordeki kok-mutlak betik calisti');
  assert.equal(r.boxes.panel.w, 321 + 6, 'kutu harici CSS olculerini yansitir');
  assert.ok(r.boxes.jsok && r.boxes.jsok.visible, 'JS ile eklenen oge bulundu');
});

test('gercek onizleme 2: resim, CSS arka plani ve yazi tipi gercekten yuklenir', OPT, async (t) => {
  const fontSrc = systemFont();
  const files = {
    'index.html': '<!doctype html><title>Landing</title><link rel="stylesheet" href="css/pages/style.css">' +
      '<img id="logo" src="img/logo.svg"><img id="pix" src="img/pix.png" width="20" height="20"><div id="bg">arka plan</div><p id="ft">Yazi</p>',
    'css/pages/style.css': '@font-face{font-family:TestFont;src:url(../../fonts/test.ttf) format("truetype")}' +
      '#bg{width:100px;height:50px;background:url("../../img/bg.png")}#ft{font-family:TestFont,monospace}',
    'img/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#09f"/></svg>',
    'img/pix.png': PNG1, 'img/bg.png': PNG1,
  };
  if (fontSrc) files['fonts/test.ttf'] = fs.readFileSync(fontSrc);
  const s = await site(t, files);
  const r = await capture({ url: s.origin + '/', selectors: { logo: '#logo' }, width: 800, height: 600,
    probe: '(async () => { const im = (id) => { const e = document.getElementById(id); return { ok: e.complete && e.naturalWidth > 0, w: e.naturalWidth, h: e.naturalHeight }; };' +
      'let font = null; try { await document.fonts.load("16px TestFont"); font = document.fonts.check("16px TestFont"); } catch (e) { font = "hata:" + e.message; }' +
      'return { logo: im("logo"), pix: im("pix"), bg: getComputedStyle(document.getElementById("bg")).backgroundImage, font }; })()' });
  isPng(r); shot('landing', r);
  assert.deepEqual(r.probe.logo, { ok: true, w: 64, h: 32 }, 'SVG dosyasi yuklendi');
  assert.deepEqual(r.probe.pix, { ok: true, w: 1, h: 1 }, 'PNG yuklendi');
  assert.equal(r.boxes.logo.w, 64);
  assert.match(r.probe.bg, /bg\.png/);
  assert.ok(s.log.includes('/img/bg.png'), 'arka plan resmi istegi sunucuya ulasti: ' + s.log.join(','));
  if (!fontSrc) t.diagnostic('ATLANDI: sistemde TTF bulunamadi, yalniz yazi tipi dogrulamasi yapilmadi');
  else {
    assert.ok(s.log.includes('/fonts/test.ttf'), 'yazi tipi dosyasi istendi');
    assert.equal(r.probe.font, true, 'document.fonts.check TestFont');
  }
});

test('gercek onizleme 3: ES modulleri (ic ice import, ust klasor, dinamik import) calisir', OPT, async (t) => {
  const s = await site(t, {
    'index.html': '<!doctype html><title>Modul</title><div id="out"></div><script type="module" src="./src/main.js"></script>',
    'src/main.js': 'import { ad } from "./lib/util.js"; import { x } from "../shared/x.js";\n' +
      'const o = document.getElementById("out"); o.textContent = ad + "-" + x; o.style.cssText = "width:150px;height:40px;background:#fa0";\n' +
      'const m = await import("./lazy.mjs"); o.setAttribute("data-lazy", m.default); document.body.dataset.done = "1";',
    'src/lib/util.js': 'import { z } from "./deeper/z.js"; export const ad = "util" + z;',
    'src/lib/deeper/z.js': 'export const z = "Z";',
    'shared/x.js': 'export const x = "paylasim";',
    'src/lazy.mjs': 'export default "tembel";',
  });
  const r = await capture({ url: s.origin + '/', selectors: { out: '#out' }, width: 800, height: 600,
    probe: '(async () => { for (let i = 0; i < 50 && !document.body.dataset.done; i++) await new Promise(r => setTimeout(r, 50));' +
      'const o = document.getElementById("out"); return { text: o.textContent, lazy: o.dataset.lazy, done: document.body.dataset.done }; })()' });
  isPng(r); shot('modul', r);
  assert.deepEqual(r.probe, { text: 'utilZ-paylasim', lazy: 'tembel', done: '1' });
  assert.equal(r.boxes.out.w, 150);
});

test('gercek onizleme 4: kati statik mod - her istek basligi tasir, baska port/dis ag sifir istek alir', OPT, async (t) => {
  const other = await site(t, { 'secret': 'gizli' });
  const s = await site(t, {
    'index.html': '<!doctype html><title>Guvenlik</title><link rel="stylesheet" href="https://example.com/x.css"><link rel="stylesheet" href="s.css">' +
      '<div id="ok">ok</div><img id="i" src="p.png"><script src="a.js"></script>',
    's.css': '#ok{width:77px;height:20px;background:red}', 'p.png': PNG1,
    'a.js': 'fetch("' + other.origin + '/secret",{mode:"no-cors"}).catch(()=>{});new Image().src="' + other.origin + '/secret-img";' +
      'fetch("https://example.com/y",{mode:"no-cors"}).catch(()=>{});document.body.dataset.ran="1";',
  }, { key: KEY });
  const r = await capture({ url: s.origin + '/', selectors: { ok: '#ok' }, width: 600, height: 400,
    auth: { origin: s.origin, header: HDR, key: KEY },
    probe: '(async () => { await new Promise(r => setTimeout(r, 600)); return { w: getComputedStyle(document.getElementById("ok")).width, ran: document.body.dataset.ran, img: document.getElementById("i").naturalWidth }; })()' });
  isPng(r);
  assert.deepEqual(r.probe, { w: '77px', ran: '1', img: 1 }, 'sayfa basliklı alt kaynaklarla tam render oldu');
  assert.deepEqual(other.log, [], 'diger porta HIC istek ulasmadi: ' + other.log.join(','));
  assert.ok(s.log.length >= 4, 'kendi kaynaklari istendi');
  assert.deepEqual(s.bad, [], 'hicbir istek 401 almadi => her alt kaynak basligi tasidi');
});

test('gercek onizleme 5: gelistirme sunucusu modu - yerel betik yuklenir, blockPorts portu sifir istek alir', OPT, async (t) => {
  const b = await site(t, { 'lib.js': 'window.fromB = 1;' });
  const c = await site(t, { 'blocked.js': 'window.fromC = 1;' });
  const a = await site(t, {
    'index.html': '<!doctype html><title>Dev</title><div id="d">dev</div>' +
      '<script src="' + b.origin + '/lib.js"></script><script src="' + c.origin + '/blocked.js"></script>' +
      '<script>fetch("https://example.com/z",{mode:"no-cors"}).catch(()=>{});</script>',
  });
  const r = await capture({ url: a.origin + '/', selectors: { d: '#d' }, width: 600, height: 400, blockPorts: [c.port],
    probe: '({ b: window.fromB, c: window.fromC })' });
  isPng(r);
  assert.equal(r.probe.b, 1, 'izinli loopback origin betigi calisti');
  assert.equal(r.probe.c, undefined, 'engellenen port betigi calismadi');
  assert.ok(b.log.includes('/lib.js'));
  assert.deepEqual(c.log, [], 'engellenen porta sifir istek: ' + c.log.join(','));
});
