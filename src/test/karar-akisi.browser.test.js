'use strict';
// Sprint 3 uctan uca: ajan plan sunar -> kullanici gercek tarayici goruntusunde bileseni secer (cihaz: Mobil)
// -> karari duzenler -> onaylar -> ajan guncel karari okur -> ajan uygular (dosya yazar) -> kullanici canli
// sonucu gorur. Ajanin OKUMASI ile UYGULAMASI ayri kanitlanir (decision_delivered != write_done).
// Gercek onizleme motoru (headless Chromium/Edge) kullanilir; insan karari TEST SURUCUSU ile simule edilir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { browserPath } = require('../onizleme');
const common = require('../common');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('uctan uca karar akisi: secim -> duzenleme -> onay -> ajan okur -> ajan yazar -> canli sonuc (Mobil 390x844)', { skip: !browserPath(), timeout: 180000 }, async (t) => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-akis-proje-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-akis-data-'));
  const sayfa = (baslik) => '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Akis TEST</title><link rel="stylesheet" href="stil.css"><h1 id="baslik">' + baslik + '</h1><p id="aciklama">TEST ONLY</p>';
  fs.writeFileSync(path.join(proj, 'index.html'), sayfa('Merhaba'));
  fs.writeFileSync(path.join(proj, 'stil.css'), '#baslik{width:600px;margin:0}@media (max-width:600px){#baslik{width:300px}}');
  const app = createApp({ dataDir, token: 'TEST-ajan', uiToken: 'TEST-arayuz', maxWaitMs: 20000 });
  const port = await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(proj, { recursive: true, force: true }); });
  const call = (m, p, b, tok = 'TEST-ajan', timeoutMs = 10000) => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs });
  const ui = (m, p, b) => call(m, p, b, 'TEST-arayuz');
  const sid = 'akis-1';
  // Ilk yakalama CI'da tarayicinin soguk baslatmasini da icerir (20 sn'ye kadar butce): genis pencere.
  const onizleme = async (until, label, maxMs = 30000) => {
    let meta = {};
    for (const t0 = Date.now(); Date.now() - t0 < maxMs;) { meta = (await ui('GET', '/api/sessions/' + sid + '/preview')).json; if (until(meta)) return meta; await wait(150); }
    assert.fail(label + ': ' + JSON.stringify({ viewport: meta.viewport, busy: meta.busy, url: !!meta.url, live: meta.live && { width: meta.live.width, at: meta.live.at }, error: meta.error }));
  };

  // 1) Ajan plan sunar (statik proje; Tuval kendi statik onizlemesini acar).
  const plan = await call('POST', '/api/plan', { session_id: sid, cwd: proj, summary: 'Baslik', items: [
    { id: 'baslik', kind: 'component', title: 'Başlık', text: 'Başlık "Merhaba" yazsın.', files: ['index.html'], selector: '#baslik' },
  ] });
  assert.equal(plan.status, 200);
  const ilk = await onizleme((m) => m.live && m.live.boxes && m.live.boxes.baslik, 'ilk goruntu', 60000);
  assert.equal(ilk.viewport.width, 1280, 'varsayilan Dizustu');
  assert.equal(ilk.live.boxes.baslik.w, 600, 'masaustunde harici CSS: 600px');

  // 2) Kullanici cihazi Mobil yapar: gercek tarayici 390 genislikte yakalar, kutu media query ile 300px.
  assert.equal((await ui('POST', '/api/sessions/' + sid + '/preview', { viewport: { width: 390, height: 844 } })).status, 202);
  const mobil = await onizleme((m) => m.viewport && m.viewport.width === 390 && m.live && m.live.width === 390 && m.live.boxes && m.live.boxes.baslik, 'mobil goruntu');
  assert.equal(mobil.live.boxes.baslik.w, 300, 'mobilde ayni bilesenin siniri media query ile 300px');

  // 3) Kullanici bileseni secip kararini duzenler ve onaylar (TEST SURUCUSU).
  const oturum = (await ui('GET', '/api/sessions/' + sid)).json;
  const d = oturum.decisions.find((x) => x.targetId === 'baslik');
  assert.ok(d, 'gorsel kutu ile karar ayni hedefe bagli');
  const put = await ui('PUT', '/api/decisions/' + d.id, { text: 'Başlık "Merhaba Dünya" yazsın.', baseVersion: d.version, actor: 'test-driver' });
  assert.equal(put.status, 200);
  const onay = await ui('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: put.json.revision, actor: 'test-driver' });
  assert.equal(onay.status, 200);

  // 4) Ajan guncel karari okur (okuma != uygulama).
  const oku = await call('POST', '/api/wait', { session_id: sid, wait_ms: 3000 }, 'TEST-ajan', 15000);
  assert.equal(oku.status, 200);
  assert.match(JSON.stringify(oku.json), /Merhaba Dünya/, 'ajan duzenlenmis karari almali');
  let olaylar = (await call('GET', '/api/events?session=' + sid)).json.events;
  assert.ok(olaylar.some((e) => e.type === 'decision_delivered'), 'teslim olayi kaydedilmeli');
  assert.ok(!olaylar.some((e) => e.type === 'write_done'), 'okumak uygulamak degildir: henuz yazma yok');

  // 5) Ajan karari uygular (dosyayi yazar ve yazmayi bildirir); 6) kullanici canli sonucu gorur.
  const onceAt = mobil.live.at;
  fs.writeFileSync(path.join(proj, 'index.html'), sayfa('Merhaba Dünya'));
  await call('POST', '/api/event', { session_id: sid, type: 'write_done', tool: 'Write', file: path.join(proj, 'index.html') });
  const son = await onizleme((m) => m.live && m.live.at !== onceAt && m.viewport.width === 390, 'yazmadan sonra canli goruntu');
  const el = (await ui('GET', '/api/sessions/' + sid + '/preview?elements=live')).json.elements;
  assert.ok(el.some((x) => x.text === 'Merhaba Dünya'), 'canli goruntu ajanin yazdigi yeni metni gostermeli');
  assert.ok(son.before, 'ayni boyutta once/sonra karsilastirmasi icin "once" korunur');
  olaylar = (await call('GET', '/api/events?session=' + sid)).json.events;
  assert.ok(olaylar.some((e) => e.type === 'write_done' && /index\.html$/.test(e.file || '')), 'yazma kaniti');
  // Cihaz degisimi kararlari degistirmedi: surum yalniz kullanici duzenlemesiyle artti.
  const kontrol = (await ui('GET', '/api/sessions/' + sid)).json.decisions.find((x) => x.targetId === 'baslik');
  assert.equal(kontrol.version, d.version + 1);
});
