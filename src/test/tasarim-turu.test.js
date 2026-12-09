'use strict';
// Tasarim turu (kullanici gorsel notlarla prototipin guncellenmesini ister; ONAY DEGIL, kapi kapali),
// tasarim surumleri ve onaylanan tasarim <-> gercek uygulama karsilastirmasi (sadakat).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { request } = require('../common');
const { waitForApproval } = require('../plan-core');

const AG = 'TEST-ONLY-agent', UI = 'TEST-ONLY-ui';
const items = [
  { id: 'nav', kind: 'component', title: 'Gezinme', text: 'Her sayfada üstte.', files: ['index.html', 'hakkimda.html'] },
  { id: 'hero', kind: 'component', title: 'Karşılama', text: 'Büyük başlık ve buton.', files: ['index.html'] },
];
const proto = (renk) => ({
  css: 'body{margin:0} .cta{background:' + renk + '}',
  pages: [
    { id: 'ana-sayfa', title: 'Ana Sayfa', path: '/index.html', html: '<nav data-tuval="nav">Ana Sayfa · Hakkımda</nav><section data-tuval="hero"><h1>Merhaba</h1><a class="cta">Projelerimi gör</a></section>' },
    { id: 'hakkimda', title: 'Hakkımda', path: '/hakkimda.html', html: '<nav data-tuval="nav">Ana Sayfa · Hakkımda</nav><p>İzmir\'de yaşıyorum</p>' },
  ],
});
// Sahte yakalama: tasarim ve uygulama icin farkli ogeler doner (uygulamada CTA yok).
function fakeCapture(log) {
  return async (o) => {
    log.push(o.url);
    const isApp = o.url.startsWith('http://localhost:5173');
    const els = isApp ? [{ sel: 'h1', tag: 'h1', text: 'Merhaba', x: 0, y: 0, w: 10, h: 10 }]
      : [{ sel: 'h1', tag: 'h1', text: 'Merhaba', tv: 'hero', x: 0, y: 0, w: 10, h: 10 }, { sel: 'a', tag: 'a', text: 'Projelerimi gör', tv: 'hero', x: 0, y: 0, w: 10, h: 10 }];
    return { png: Buffer.from((isApp ? 'APP:' : 'TASARIM:') + o.url), boxes: {}, elements: els, width: o.width, height: o.height, title: 't' };
  };
}
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-tur-test-'));
  const log = [];
  const app = createApp({ dataDir: dir, token: AG, uiToken: UI, previewCapture: fakeCapture(log) });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (m, p, body, token = AG) => request(m, p, body, { baseUrl: base, token, timeoutMs: 10000 });
  return { dir, base, call, log };
}
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 40)); } };

test('tasarim turu: notlar ajana gider, kapi kapali kalir, yeni surum onceki notlarla eslesir', async (t) => {
  const { dir, base, call } = await setup(t);
  process.env.TUVAL_DATA = dir; // plan-core taslak yolunu bu veri klasorunden uretir
  t.after(() => { delete process.env.TUVAL_DATA; });
  assert.equal((await call('POST', '/api/plan', { session_id: 'tur-1', summary: 'Portfolyo', items, prototype: proto('#c2410c') })).status, 200);
  const v1 = (await call('GET', '/api/sessions/tur-1', undefined, UI)).json.prototype.hash;

  // Kullanici karari da degistirir ve gorselde iki not birakir.
  const dec = (await call('GET', '/api/sessions/tur-1', undefined, UI)).json.decisions.find((d) => d.targetId === 'hero');
  assert.equal((await call('PUT', '/api/decisions/' + dec.id, { text: 'Başlık daha büyük, buton lacivert.', baseVersion: dec.version, actor: 'test' }, UI)).status, 200);
  const pins = [
    { page: 'ana-sayfa', target: 'hero', selector: 'section > a', label: 'Projelerimi gör', text: 'Bu buton lacivert olsun' },
    { page: 'hakkimda', text: 'Bu sayfaya bir fotoğraf alanı ekle' },
  ];
  const rev = (await call('GET', '/api/sessions/tur-1', undefined, UI)).json.revision;
  assert.equal((await call('POST', '/api/sessions/tur-1/revise', { expectedRevision: rev, note: 'Genel olarak daha sade', pins }, AG)).status, 403, 'ajan tasarim turu isteyemez');
  const rv = await call('POST', '/api/sessions/tur-1/revise', { expectedRevision: rev, note: 'Genel olarak daha sade', pins, actor: 'test' }, UI);
  assert.equal(rv.status, 200, rv.text);
  const view = (await call('GET', '/api/sessions/tur-1', undefined, UI)).json;
  assert.equal(view.revise.pins.length, 2);
  assert.equal(view.revise.fromVersion, v1);
  assert.equal(view.approvedRevision, null, 'tasarim turu onay degildir');

  // Kapi: proje dosyasina yazma reddedilir, gerekce tasarim turunu soyler.
  const gate = await call('POST', '/api/gate', { session_id: 'tur-1', tool_name: 'Write', file_path: path.join(dir, 'index.html'), cwd: dir });
  assert.equal(gate.json.action, 'deny');
  assert.match(gate.json.reason, /TASARIMDA DEGISIKLIK/);

  // Ajan beklemesi: notlar, degisen karar ve taslak klasoru metinde; kod yazma uyarisi.
  const w = await waitForApproval({ session: 'tur-1', url: base, token: AG, waitMs: 3000 });
  assert.equal(w.status, 'rejected');
  assert.equal(w.revise, true);
  assert.match(w.text, /TASARIMDA DEGISIKLIK ISTEDI/);
  assert.match(w.text, /Proje dosyalarina YAZMA/);
  assert.match(w.text, /tasarim-taslak\//);
  assert.match(w.text, /sayfa ana-sayfa · parca hero · "Projelerimi gör" · \(section > a\): Bu buton lacivert olsun/);
  assert.match(w.text, /sayfa hakkimda: Bu sayfaya bir fotoğraf alanı ekle/);
  assert.match(w.text, /Genel not: "Genel olarak daha sade"/);
  assert.match(w.text, /\(hero\) Karşılama: Başlık daha büyük, buton lacivert\..*KULLANICI DEGISTIRDI/);

  // Ajan yeni tasarimla yeniden gonderir: revizyon artar, onceki notlar "oldu mu" icin saklanir, iki surum listelenir.
  const r2 = await call('POST', '/api/plan', { session_id: 'tur-1', summary: 'Portfolyo', items, prototype: proto('#1e3a8a') });
  assert.equal(r2.json.revision, rev + 1);
  const after = (await call('GET', '/api/sessions/tur-1', undefined, UI)).json;
  assert.equal(after.revise, null);
  assert.equal(after.lastRevise.fromVersion, v1);
  assert.equal(after.lastRevise.toVersion, after.prototype.hash);
  assert.equal(after.lastRevise.pins.length, 2);
  const meta = (await call('GET', '/api/sessions/tur-1/prototype?vp=1440x900', undefined, UI)).json;
  assert.deepEqual(meta.versions.map((v) => v.hash), [v1, after.prototype.hash]);
  assert.equal(meta.current, true);
  const old = await until(async () => { const m = (await call('GET', '/api/sessions/tur-1/prototype?vp=1440x900&v=' + v1, undefined, UI)).json; return m.pages.every((p) => p.shot) && m; });
  assert.ok(old && old.current === false, 'onceki surum ayrica cizilebilir');
  assert.equal((await call('GET', '/api/sessions/tur-1/prototype?v=' + 'f'.repeat(40), undefined, UI)).status, 404);
  const el = await call('GET', '/api/sessions/tur-1/prototype/ana-sayfa.elements?vp=1440x900&v=' + v1, undefined, UI);
  assert.equal(el.json.elements[1].tv, 'hero', 'not birakmak icin sayfadaki ogeler ve bagli parca');
});

test('tasarim turu dogrulama: onayli planda istenemez; gecersiz pin reddedilir; bos istek reddedilir', async (t) => {
  const { call } = await setup(t);
  await call('POST', '/api/plan', { session_id: 'tur-2', summary: 's', items, prototype: proto('#000') });
  const bad = async (body, re) => { const r = await call('POST', '/api/sessions/tur-2/revise', Object.assign({ expectedRevision: 1 }, body), UI); assert.equal(r.status, 400, r.text); assert.match(r.text, re); };
  await bad({}, /bos istek/);
  await bad({ pins: [{ page: 'yok', text: 'x' }] }, /sayfasi/);
  await bad({ pins: [{ page: 'ana-sayfa', text: '' }] }, /bos olamaz/);
  await bad({ pins: [{ page: 'ana-sayfa', target: 'a b', text: 'x' }] }, /hedefi/);
  await bad({ pins: Array.from({ length: 31 }, () => ({ text: 'x' })) }, /en cok 30/);
  assert.equal((await call('POST', '/api/sessions/tur-2/revise', { expectedRevision: 9, note: 'x' }, UI)).status, 409);
  assert.equal((await call('POST', '/api/sessions/tur-2/approve', { expectedRevision: 1, actor: 'test' }, UI)).status, 200);
  const r = await call('POST', '/api/sessions/tur-2/revise', { expectedRevision: 1, note: 'renk' }, UI);
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'onayli');
});

test('sadakat: onaylanan tasarim surumu ile uygulama ayni boyutta ve sayfa yolunda yakalanir; eksik metin listelenir', async (t) => {
  const { call, log } = await setup(t);
  assert.equal((await call('GET', '/api/sessions/yok/fidelity', undefined, UI)).status, 404);
  await call('POST', '/api/plan', { session_id: 'sad-1', summary: 's', items, prototype: proto('#c2410c'), preview_url: 'http://localhost:5173/' });
  assert.equal((await call('GET', '/api/sessions/sad-1/fidelity', undefined, UI)).status, 404, 'onaysiz plan icin sadakat yok');
  await call('POST', '/api/sessions/sad-1/approve', { expectedRevision: 1, actor: 'test' }, UI);
  const approved = (await call('GET', '/api/sessions/sad-1', undefined, UI)).json.approvedPrototype.hash;
  // Onaydan sonra ajan farkli bir tasarim gonderse bile karsilastirma ONAYLANAN surumle yapilir.
  await call('POST', '/api/plan', { session_id: 'sad-1', summary: 's', items, prototype: proto('#00ff00') });
  const m = await until(async () => { const x = (await call('GET', '/api/sessions/sad-1/fidelity?vp=390x844', undefined, UI)).json; return x.pages.every((p) => p.shot && p.app && p.missing) && x; });
  assert.ok(m, 'tasarim ve uygulama goruntuleri');
  assert.equal(m.hash, approved);
  assert.deepEqual(m.viewport, { width: 390, height: 844, key: '390x844' });
  assert.ok(log.includes('http://localhost:5173/index.html') && log.includes('http://localhost:5173/hakkimda.html'), 'uygulama sayfa yollarinda yakalanir');
  assert.ok(log.some((u) => u.includes('/' + approved + '/ana-sayfa.html')), 'tasarim onaylanan surumden cizilir');
  assert.deepEqual(m.pages[0].missing.map((x) => x.text), ['Projelerimi gör'], 'tasarimdaki CTA uygulamada yok');
  assert.equal(m.pages[0].missing[0].target, 'hero');
  const png = await call('GET', '/api/sessions/sad-1/fidelity/ana-sayfa.png?vp=390x844', undefined, UI);
  assert.equal(png.text, 'APP:http://localhost:5173/index.html');
  assert.equal((await call('GET', '/api/sessions/sad-1/fidelity?vp=390x844')).status, 403, 'yalniz arayuz');

  // Ajan dosya yazinca uygulama goruntusu yeniden cekilir.
  const n = log.filter((u) => u.includes('localhost:5173')).length;
  await call('POST', '/api/event', { session_id: 'sad-1', type: 'write_done', tool: 'Write', file: 'index.html' });
  await until(async () => { await call('GET', '/api/sessions/sad-1/fidelity?vp=390x844', undefined, UI); return log.filter((u) => u.includes('localhost:5173')).length >= n + 2; });
  assert.ok(log.filter((u) => u.includes('localhost:5173')).length >= n + 2, 'yazmadan sonra yeniden yakalama');
});

test('sadakat metin karsilastirmasi: gercek uygulamadaki yanlis alarmlar elenir, gercek eksik yakalanir', () => {
  const { missingTexts } = require('../prototip');
  // Kutular: kapsayicilar (baslik satiri, hero) icindeki yapraklari kapsar.
  const BOX = { 'Kuytu Kahve ANA SAYFA MENÜ İLETIŞIM': [0, 0, 1440, 90], 'Kadıköy\'ün kuytusunda bir fincan huzur Taze çekilmiş çekirdekler, ev yapımı tatlı': [0, 100, 1440, 500] };
  const el = (text, tv) => { const b = BOX[text] || (text.startsWith('Kuytu') || text === 'İLETIŞIM' ? [10, 10, 100, 20] : [200, 200, 100, 20]); return { text, tag: 'span', tv, x: b[0], y: b[1], w: b[2], h: b[3] }; };
  // Gercek ajan uygulamasinda (Kuytu Kahve) olculen farklar: CSS uppercase + lang (İ/I), bitisik rozet, tipografik tirnak, kapsayici.
  const design = [el('İLETIŞIM'), el('San Sebastian CheesecakeYENI'), el('YENI'), el("Kadıköy'ün kuytusunda bir fincan huzur"),
    el('Kuytu Kahve ANA SAYFA MENÜ İLETIŞIM'), el('Kadıköy\'ün kuytusunda bir fincan huzur Taze çekilmiş çekirdekler, ev yapımı tatlı'), el('Rezervasyon yap', 'cta')];
  const app = [el('İLETİŞİM'), el('San Sebastian Cheesecake YENİ'), el('Kadıköy’ün kuytusunda bir fincan huzur'), el('Kuytu Kahve')];
  assert.deepEqual(missingTexts(design, app).map((m) => [m.text, m.target]), [['Rezervasyon yap', 'cta']]);
});

test('denetim duzeltmeleri: kodlanmis yol, tasarim turu birlesir, onay turu kapatir, prototipsiz onay eski tasarimi birakmaz', async (t) => {
  const { okPath } = require('../prototip');
  for (const bad of ['/urun/%2e%2e/admin', '/%2E%2E/x', '/a%2fb', '/a%5cb', '/./x', '/a/../b', '//evil', '/a\\b']) assert.equal(okPath(bad), false, bad);
  for (const ok of ['/', '/index.html', '/urun/ayakkabi?renk=mavi', '/hakkimda', '/a%20b']) assert.equal(okPath(ok), true, ok);

  const { call } = await setup(t);
  await call('POST', '/api/plan', { session_id: 'den-1', summary: 's', items, prototype: proto('#000') });
  assert.equal((await call('POST', '/api/sessions/den-1/revise', { expectedRevision: 1, note: 'ilk', pins: [{ page: 'ana-sayfa', text: 'bir' }] }, UI)).status, 200);
  assert.equal((await call('POST', '/api/sessions/den-1/revise', { expectedRevision: 1, note: 'ikinci', pins: [{ page: 'hakkimda', text: 'iki' }] }, UI)).status, 200);
  let v = (await call('GET', '/api/sessions/den-1', undefined, UI)).json;
  assert.deepEqual(v.revise.pins.map((p) => p.text), ['bir', 'iki'], 'ikinci istek ilkini ezmez');
  assert.equal(v.revise.note, 'ilk\nikinci');
  const many = Array.from({ length: 29 }, () => ({ text: 'x' }));
  assert.equal((await call('POST', '/api/sessions/den-1/revise', { expectedRevision: 1, pins: many }, UI)).status, 400, 'birlesik sinir 30');
  // Kullanici bekleyen turu birakip onaylarsa tur kapanir.
  assert.equal((await call('POST', '/api/sessions/den-1/approve', { expectedRevision: 1, actor: 'test' }, UI)).status, 200);
  v = (await call('GET', '/api/sessions/den-1', undefined, UI)).json;
  assert.equal(v.revise, null);
  assert.ok(v.approvedPrototype);
  // Prototipsiz yeni plan onaylaninca eski onayli tasarim sadakat icin kullanilmaz.
  await call('POST', '/api/plan', { session_id: 'den-1', summary: 's2', items, prototype: null });
  const rev = (await call('GET', '/api/sessions/den-1', undefined, UI)).json.revision;
  assert.equal((await call('POST', '/api/sessions/den-1/approve', { expectedRevision: rev, actor: 'test' }, UI)).status, 200);
  assert.equal((await call('GET', '/api/sessions/den-1', undefined, UI)).json.approvedPrototype, null);
  assert.equal((await call('GET', '/api/sessions/den-1/fidelity', undefined, UI)).status, 404);
});

test('taslak okuma: FIFO bloklamaz, dosya degil diye reddedilir', { skip: process.platform === 'win32' }, () => {
  const { readDraftFile, ensureDraftDir } = require('../prototip');
  const { execFileSync } = require('node:child_process');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-fifo-'));
  try {
    const d = ensureDraftDir(data, 'fifo-1');
    execFileSync('mkfifo', [path.join(d, 'plan.json')]);
    assert.throws(() => readDraftFile(data, 'fifo-1', 'plan.json', 1000), /dosya degil/);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test('sadakat metin karsilastirmasi: baska yerdeki kisa metin eksik CTA\'yi gizlemez; 404 sayfa digerlerini durdurmaz', () => {
  const { missingTexts } = require('../prototip');
  const design = [{ text: 'Projeler', tag: 'a', x: 900, y: 10, w: 80, h: 20 }, { text: 'Projelerimi gör', tag: 'a', tv: 'hero', x: 600, y: 400, w: 200, h: 50 }];
  assert.deepEqual(missingTexts(design, [{ text: 'Projeler' }]).map((m) => m.text), ['Projelerimi gör']);
});

test('sadakat: uygulamada acilamayan sayfa digerlerini durdurmaz, sayfa bazinda hata doner', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-tur-404-'));
  const base0 = fakeCapture([]);
  const cap = async (o) => { if (o.url === 'http://localhost:5173/index.html') throw new Error('net::ERR_HTTP_RESPONSE_CODE_FAILURE'); return base0(o); };
  const app = createApp({ dataDir: dir, token: AG, uiToken: UI, previewCapture: cap });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (m, p, body, token = AG) => request(m, p, body, { baseUrl: base, token, timeoutMs: 10000 });
  await call('POST', '/api/plan', { session_id: 'f404', summary: 's', items, prototype: proto('#000'), preview_url: 'http://localhost:5173/' });
  await call('POST', '/api/sessions/f404/approve', { expectedRevision: 1, actor: 'test' }, UI);
  const m = await until(async () => { const x = (await call('GET', '/api/sessions/f404/fidelity?vp=390x844', undefined, UI)).json; return x.pages[1].app && x.pages[0].appError && x; });
  assert.ok(m, JSON.stringify(m));
  assert.equal(m.error, null);
  assert.match(m.pages[0].appError, /ERR_HTTP_RESPONSE_CODE_FAILURE/);
  assert.equal(m.pages[0].app, null);
  assert.ok(m.pages[1].app && Array.isArray(m.pages[1].missing), 'ikinci sayfa yine de karsilastirildi');
});
