'use strict';
// Tasarim prototipi: dogrulama, veri klasorunde saklama, onay yenileme, sayfa/boyut goruntuleri, yalniz arayuz erisimi.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { request } = require('../common');
const prototip = require('../prototip');
const onizleme = require('../onizleme');

const AG = 'TEST-ONLY-agent', UI = 'TEST-ONLY-ui';
const items = [
  { id: 'footer', kind: 'component', title: 'Alt bilgi', text: 'Her sayfada altta.' },
  { id: 'nav', kind: 'component', title: 'Gezinme çubuğu', text: 'Tüm sayfalarda üstte.' },
  { id: 'hero', kind: 'component', title: 'Karşılama', text: 'Ad ve unvan büyük yazıyla.' },
  { id: 'iletisim-formu', kind: 'component', title: 'İletişim formu', text: 'Ad, e-posta, mesaj.' },
];
const proto = (extra = '') => ({
  css: 'body{font-family:Georgia,serif;margin:0;background:#faf7f2;color:#1d1d1d} nav{display:flex;gap:24px;padding:20px 48px;background:#1d1d1d;color:#fff} .hero{padding:96px 48px;font-size:56px}',
  pages: [
    { id: 'ana-sayfa', title: 'Ana Sayfa', html: '<nav data-tuval="nav">Ana Sayfa · Projeler · İletişim</nav><section class="hero" data-tuval="hero">Elif Yılmaz' + extra + '</section>' },
    { id: 'iletisim', title: 'İletişim', html: '<nav data-tuval="nav">Ana Sayfa · Projeler · İletişim</nav><form data-tuval="iletisim-formu"><input placeholder="Adın"><button>Gönder</button></form>' },
  ],
});

async function setup(t, capture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-prototip-test-'));
  const app = createApp({ dataDir: dir, token: AG, uiToken: UI, previewCapture: capture });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (m, p, body, token = AG) => request(m, p, body, { baseUrl: base, token, timeoutMs: 10000 });
  return { dir, base, call };
}
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 40)); } };

test('dogrulama: sinirlar ve sayfa kimligi', () => {
  assert.equal(prototip.validate(undefined), null);
  assert.equal(prototip.validate(proto()), null);
  assert.match(prototip.validate({ pages: [] }), /1-24/);
  assert.match(prototip.validate({ pages: [{ id: '../x', title: 'a', html: 'b' }] }), /id gecersiz/);
  assert.match(prototip.validate({ pages: [{ id: 'a', title: 'a', html: 'b' }, { id: 'a', title: 'c', html: 'd' }] }), /tekrar/);
  assert.match(prototip.validate({ pages: [{ id: 'a', title: '', html: 'b' }] }), /baslig/);
  assert.match(prototip.validate({ pages: [{ id: 'a', title: 'a', html: 'x'.repeat(prototip.LIMITS.pageBytes + 1) }] }), /KB/);
});

test('belge: parca sarilir, tam belgeye viewport ve ortak CSS eklenir', () => {
  const frag = prototip.pageDocument({ id: 'a', title: 'Ana <Sayfa>', html: '<h1>Merhaba</h1>' }, true);
  assert.match(frag, /^<!doctype html>/);
  assert.match(frag, /name="viewport"/);
  assert.match(frag, /href="tuval-ortak.css"/);
  assert.match(frag, /<title>Ana &lt;Sayfa&gt;<\/title>/);
  const full = prototip.pageDocument({ id: 'a', title: 'x', html: '<!doctype html><html><head><title>t</title></head><body>b</body></html>' }, true);
  assert.match(full, /<head><meta charset="utf-8"><meta name="viewport"[^>]*><link rel="stylesheet" href="tuval-ortak.css">/);
});

test('plan prototipi veri klasorune yazilir, proje klasorune yazilmaz; degisirse onay yenilenir', async (t) => {
  const shots = [];
  const capture = async (o) => { shots.push(o); return { png: Buffer.from('PNG' + shots.length), boxes: Object.fromEntries(Object.keys(o.selectors).map((k) => [k, /iletisim\.html$/.test(o.url) && k === 'hero' ? null : { x: 0, y: 0, w: 100, h: 40, visible: true }])), width: o.width, height: o.height, title: 't', elements: [] }; };
  const { dir, call } = await setup(t, capture);
  const proje = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-prototip-proje-'));
  t.after(() => fs.rmSync(proje, { recursive: true, force: true }));
  const r = await call('POST', '/api/plan', { session_id: 'p1', cwd: proje, summary: 'Portfolyo', items, prototype: proto() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(fs.readdirSync(proje), [], 'proje klasorune hicbir sey yazilmamali');
  const root = prototip.dirFor(dir, 'p1');
  const v1 = fs.readdirSync(root); // her surum kendi klasorunde
  assert.equal(v1.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, v1[0])).sort(), ['ana-sayfa.html', 'iletisim.html', 'tuval-ortak.css']);

  const st = await call('GET', '/api/sessions/p1', undefined, UI);
  assert.deepEqual(st.json.prototype.pages, [{ id: 'ana-sayfa', title: 'Ana Sayfa' }, { id: 'iletisim', title: 'İletişim' }]);
  assert.equal(st.json.revision, 1);

  // Ajan anahtari ile goruntu/meta alinamaz (yalniz arayuz).
  assert.equal((await call('GET', '/api/sessions/p1/prototype')).status, 403);

  // Meta istegi yakalamayi baslatir; her sayfa istenen boyutta, data-tuval secicileriyle.
  const first = await call('GET', '/api/sessions/p1/prototype?vp=390x844', undefined, UI);
  assert.equal(first.status, 200, first.text);
  const done = await until(async () => { const m = await call('GET', '/api/sessions/p1/prototype?vp=390x844', undefined, UI); return m.json.pages.every((p) => p.shot) && m.json; });
  assert.ok(done, 'iki sayfa da yakalanmali');
  assert.deepEqual(done.viewport, { width: 390, height: 844, key: '390x844' });
  assert.equal(shots.length, 2);
  assert.ok(shots.every((o) => o.width === 390 && o.auth && o.auth.key && o.selectors.nav === '[data-tuval="nav"]'));
  assert.ok(shots.every((o) => !o.url.includes(o.auth.key)), 'anahtar adreste tasinmaz');
  assert.equal(done.pages[1].shot.boxes.hero, null, 'iletisim sayfasinda karsilama yok');
  assert.ok(done.pages[0].shot.boxes.nav && done.pages[1].shot.boxes.nav, 'ortak gezinme iki sayfada');
  const png = await call('GET', '/api/sessions/p1/prototype/iletisim.png?vp=390x844', undefined, UI);
  assert.equal(png.status, 200);
  assert.equal(png.text, 'PNG2');
  assert.equal((await call('GET', '/api/sessions/p1/prototype/iletisim.png?vp=1440x900', undefined, UI)).status, 404, 'baska boyutun goruntusu verilmez');

  // Ayni plan tekrar: revizyon degismez, goruntuler korunur.
  const dup = await call('POST', '/api/plan', { session_id: 'p1', cwd: proje, summary: 'Portfolyo', items, prototype: proto() });
  assert.equal(dup.json.duplicate, true);
  // Prototip gonderilmeden ayni plan: mevcut tasarim korunur (ajan tekrar gondermek zorunda degil).
  const keep = await call('POST', '/api/plan', { session_id: 'p1', cwd: proje, summary: 'Portfolyo', items });
  assert.equal(keep.json.duplicate, true);

  // Onay -> tasarim degisir -> revizyon artar, onay yeniden gerekir, eski goruntu kalmaz.
  const ap = await call('POST', '/api/sessions/p1/approve', { expectedRevision: 1, actor: 'test' }, UI);
  assert.equal(ap.status, 200, ap.text);
  const ch = await call('POST', '/api/plan', { session_id: 'p1', cwd: proje, summary: 'Portfolyo', items, prototype: proto(' — Tasarımcı') });
  assert.equal(ch.json.revision, 2);
  assert.equal(ch.json.phase === 'approved', false, 'degisen tasarim onayli sayilmamali');
  const after = await call('GET', '/api/sessions/p1/prototype?vp=390x844', undefined, UI);
  assert.ok(after.json.pages.every((p) => !p.shot) || shots.length > 2, 'eski goruntu yeni tasarima bindirilmez');
  const v2 = (await call('GET', '/api/sessions/p1', undefined, UI)).json.prototype.hash;
  assert.match(fs.readFileSync(path.join(root, v2, 'ana-sayfa.html'), 'utf8'), /Tasarımcı/);
  assert.ok(fs.existsSync(path.join(root, v1[0])), 'onceki (onaylanan) surum saklanir');

  // null ile kaldirilir.
  const rm = await call('POST', '/api/plan', { session_id: 'p1', cwd: proje, summary: 'Portfolyo', items, prototype: null });
  assert.equal(rm.status, 200);
  assert.equal((await call('GET', '/api/sessions/p1', undefined, UI)).json.prototype, null);
  assert.equal((await call('GET', '/api/sessions/p1/prototype', undefined, UI)).status, 404);
});

test('gecersiz prototip reddedilir; buyuk prototip yalniz ajan plan isteginde kabul edilir', async (t) => {
  const { call } = await setup(t, async () => { throw new Error('cagrilmamali'); });
  const bad = await call('POST', '/api/plan', { session_id: 'p2', items, prototype: { pages: [{ id: 'A B', title: 'x', html: 'y' }] } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /id gecersiz/);
  const big = { pages: [1, 2, 3, 4].map((i) => ({ id: 's' + i, title: 'S' + i, html: '<p>' + 'ğ'.repeat(60 * 1024) + '</p>' })) }; // ~480 KB
  const ok = await call('POST', '/api/plan', { session_id: 'p2', items, prototype: big });
  assert.equal(ok.status, 200, ok.text);
  const uiBig = await call('POST', '/api/sessions/p2/approve', { pad: 'x'.repeat(300 * 1024) }, UI);
  assert.equal(uiBig.status, 413, 'arayuz istekleri 256 KB sinirinda kalir');
});

const BROWSER = onizleme.browserPath();
test('gercek tarayici: prototip betigi calismaz, data-tuval kutulari olculur, sayfa tam yakalanir', { skip: !BROWSER && 'TUVAL_BROWSER yok' }, async (t) => {
  const { call, base } = await setup(t);
  const p = proto();
  p.pages[0].html += '<footer data-tuval="footer" style="margin-top:1600px;padding:40px">Alt bilgi</footer>';
  p.pages[0].html += '<script>document.body.dataset.calisti = "evet"; document.querySelector("[data-tuval=hero]").remove();</script><img src="http://example.com/x.png" alt="">';
  const r = await call('POST', '/api/plan', { session_id: 'p3', summary: 'Portfolyo', items, prototype: p });
  assert.equal(r.status, 200, r.text);
  const m = await until(async () => { const x = await call('GET', '/api/sessions/p3/prototype?vp=1440x900', undefined, UI); return (x.json.pages.every((pg) => pg.shot) || x.json.error) && x.json; }, 60000);
  assert.ok(m && !m.error, 'yakalama hatasiz olmali: ' + (m && m.error));
  const hero = m.pages[0].shot.boxes.hero;
  assert.ok(hero && hero.visible && hero.w > 1000, 'betik calissaydi karsilama silinirdi: ' + JSON.stringify(hero));
  assert.ok(m.pages[1].shot.boxes['iletisim-formu'], 'iletisim sayfasinda form olculmeli');
  assert.equal(m.pages[1].shot.boxes.hero, null);
  // Tam sayfa: PNG yuksekligi meta yuksekligine esit ve gorunur alandan uzun (eskiden 900'de kesilip esneyordu).
  const res = await fetch(base + '/api/sessions/p3/prototype/ana-sayfa.png?vp=1440x900', { headers: { 'x-tuval-token': UI } });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.readUInt32BE(16), 1440);
  assert.equal(buf.readUInt32BE(20), m.pages[0].shot.height, 'PNG yuksekligi = olculen sayfa yuksekligi');
  assert.ok(m.pages[0].shot.height > 1600, 'uzun sayfa tam yakalanmali: ' + m.pages[0].shot.height);
  const foot = m.pages[0].shot.boxes.footer;
  assert.ok(foot && foot.y + foot.h <= m.pages[0].shot.height, 'alt bilgi goruntunun icinde');
});

test('denetim: prototipli plan otomatik onaylanmaz; yakalama hatasi kendiliginden tekrar denenmez', async (t) => {
  let n = 0;
  const { call } = await setup(t, async () => { n++; throw Object.assign(new Error('Tarayici bulunamadi (test)'), { code: 'NO_BROWSER' }); });
  assert.equal((await call('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 }, UI)).json.enabled, true);
  const low = [{ id: 'baslik', kind: 'component', title: 'Başlık', text: 'Metin.', files: ['index.html'] }];
  await call('POST', '/api/plan', { session_id: 'oto-1', summary: 's', items: low });
  assert.equal((await call('GET', '/api/sessions/oto-1', undefined, UI)).json.auto, true, 'kontrol: prototipsiz dusuk riskli plan otomatik onaylanir');
  await call('POST', '/api/plan', { session_id: 'oto-2', summary: 's', items: low, prototype: { pages: [{ id: 'ana', title: 'Ana', html: '<h1 data-tuval="baslik">x</h1>' }] } });
  const v2 = (await call('GET', '/api/sessions/oto-2', undefined, UI)).json;
  assert.equal(v2.auto, false, 'gorsel tasarim kullaniciya gosterilmeden onaylanmamali');
  assert.equal(v2.approvedRevision, null);

  const first = await until(async () => { const m = await call('GET', '/api/sessions/oto-2/prototype', undefined, UI); return m.json.error && m.json; });
  assert.match(first.error, /Tarayici bulunamadi/);
  const tries = n;
  for (let i = 0; i < 3; i++) assert.match((await call('GET', '/api/sessions/oto-2/prototype', undefined, UI)).json.error, /bulunamadi/);
  assert.equal(n, tries, 'hata varken sorgu yeni yakalama baslatmaz');
  await call('GET', '/api/sessions/oto-2/prototype?retry=1', undefined, UI);
  assert.ok(await until(async () => n > tries), 'retry=1 yeniden dener');
});

test('denetim: tasarim-taslak ust klasoru symlink ise yazma ve okuma reddedilir; Windows aygit adi gecersiz', () => {
  assert.match(prototip.validate({ pages: [{ id: 'con', title: 'x', html: 'y' }] }), /id gecersiz/);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-zincir-'));
  const proje = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-zincir-proje-'));
  try {
    if (process.platform === 'win32') return;
    fs.symlinkSync(proje, path.join(data, 'tasarim-taslak'));
    const d = prototip.draftDirFor(data, 'z1');
    fs.mkdirSync(d); // gercekte proje/<ozet> klasoru
    assert.equal(prototip.isDraftWrite(data, 'z1', path.join(d, 'ana.html')), false, 'ust klasor projeye yonlenmis');
    fs.writeFileSync(path.join(d, 'ana.html'), 'x');
    assert.throws(() => prototip.loadDraft(data, 'z1', { pages: [{ id: 'ana', title: 'A' }] }), /gecersiz/);
    const temiz = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-zincir-temiz-'));
    try {
      const td = prototip.ensureDraftDir(temiz, 'z1');
      assert.equal(prototip.isDraftWrite(temiz, 'z1', path.join(td, 'ana.html')), true);
      assert.equal(prototip.isDraftWrite(temiz, 'z1', path.join(td, 'nul.html')), false);
    } finally { fs.rmSync(temiz, { recursive: true, force: true }); }
  } finally { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(proje, { recursive: true, force: true }); }
});
