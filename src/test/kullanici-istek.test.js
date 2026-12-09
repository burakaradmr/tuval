'use strict';
// Burak (2026-11-12): "Calis'a tiklayinca editlemek lazim, tuvalin her tarafi editlenebilir olacak."
// Ekrandaki herhangi bir parcaya kullanici istegi eklenir; plana "kullanici ekledi" karari olarak girer.
// KATEGORI: bilesen. Onaylar TEST SURUCUSU'dur, insan onayi degildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');
const { createApp } = require('../server');
const common = require('../common');

test('gercek tarayici: sayfadaki her gorunur parcanin haritasi ve tekil secicisi', { skip: !browserPath(), timeout: 40000 }, async (t) => {
  const html = '<!doctype html><title>T</title><nav><button id="tabStudy">Calis</button><button>Kartlar</button></nav>' +
    '<div class="prog">Kalan: 30</div><div class="kart"><h2>apple</h2><small>noun</small></div><p style="display:none">gizli</p>';
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); });
  await listenBrowserSafe(srv); t.after(() => srv.close());
  const r = await capture({ url: 'http://127.0.0.1:' + srv.address().port + '/', width: 600, height: 400 });
  const byText = (s) => r.elements.find((e) => e.text === s);
  assert.equal(byText('Calis').sel, '#tabStudy');
  assert.equal(byText('Kartlar').tag, 'button');
  assert.ok(byText('Kalan: 30'), 'kendi metni olan div de tiklanabilir');
  assert.ok(byText('apple') && byText('noun'));
  assert.equal(r.elements.some((e) => e.text === 'gizli'), false, 'gizli oge haritada yok');
  for (const e of r.elements) assert.ok(e.w >= 4 && e.h >= 4 && typeof e.sel === 'string');
});

test('kullanici istegi: plana girer, yeniden onay ister, ajana KULLANICI EKLEDI diye gider; ajan geri cekemez', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-istek-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  const ui = (m, p, b) => call(m, p, b, 'arayuz');
  const items = [{ id: 'kelime', title: 'Kelime buyur', text: '3.4rem', files: ['index.html'] }];
  await call('POST', '/api/plan', { session_id: 's-istek', summary: 's', items });

  assert.equal((await call('POST', '/api/sessions/s-istek/requests', { expectedRevision: 1, text: 'x' })).status, 403, 'ajan istek ekleyemez');
  assert.equal((await ui('POST', '/api/sessions/s-istek/requests', { expectedRevision: 9, text: 'x' })).status, 409);
  assert.equal((await ui('POST', '/api/sessions/s-istek/requests', { expectedRevision: 1, text: '  ' })).status, 400);
  const add = await ui('POST', '/api/sessions/s-istek/requests', { expectedRevision: 1, selector: '#tabStudy', label: '"Calis" sekmesi', text: 'Calis yazisi "Ogren" olsun, yesil' });
  assert.equal(add.status, 200); assert.equal(add.json.revision, 2);

  // Ajan plani eski haliyle yeniden gonderir: kullanici istegi geri cekilmez.
  await call('POST', '/api/plan', { session_id: 's-istek', summary: 's', items: [...items, { id: 'yeni', title: 'Y', text: 'y', files: ['index.html'] }] });
  let v = await ui('GET', '/api/sessions/s-istek');
  const mine = v.json.decisions.find((d) => d.origin === 'user');
  assert.ok(mine, 'istek hala planda');
  assert.equal(mine.text, 'Calis yazisi "Ogren" olsun, yesil');
  // Ajan ayni kimlikle metni ezmeye calisir: kullanici metni korunur.
  await call('POST', '/api/plan', { session_id: 's-istek', summary: 's', items: [...items, { id: mine.targetId, title: 'X', text: 'ajan metni', files: ['index.html'] }] });
  v = await ui('GET', '/api/sessions/s-istek');
  assert.equal(v.json.decisions.find((d) => d.id === mine.id).text, 'Calis yazisi "Ogren" olsun, yesil');

  await ui('POST', '/api/sessions/s-istek/approve', { expectedRevision: v.json.revision, actor: 'test-driver' });
  const w = await call('POST', '/api/wait', { session_id: 's-istek', wait_ms: 0 });
  const d = w.json.decisions.find((x) => x.id === mine.id);
  assert.equal(d.origin, 'user'); assert.equal(d.changed, true); assert.equal(d.selector, '#tabStudy');
  const plan = require('../plan-core');
  const text = (await plan.waitForApproval({ session: 's-istek', url: 'http://127.0.0.1:' + port, token: 'ajan', waitMs: 0 })).text;
  assert.match(text, /KULLANICI EKLEDI \(ekranda: #tabStudy\)/);

  // Silme: yalniz kullanicinin ekledigi, yalniz arayuz.
  v = await ui('GET', '/api/sessions/s-istek');
  const agentDec = v.json.decisions.find((x) => x.origin !== 'user');
  assert.equal((await ui('DELETE', '/api/decisions/' + agentDec.id, { expectedRevision: v.json.revision })).status, 400);
  assert.equal((await call('DELETE', '/api/decisions/' + mine.id, { expectedRevision: v.json.revision })).status, 403);
  const del = await ui('DELETE', '/api/decisions/' + mine.id, { expectedRevision: v.json.revision });
  assert.equal(del.status, 200);
  v = await ui('GET', '/api/sessions/s-istek');
  assert.equal(v.json.decisions.some((x) => x.id === mine.id), false);
  assert.notEqual(v.json.approvedRevision, v.json.revision, 'silme de yeniden onay ister');
});

test('sifir plan modu: POST /api/sessions/start ile ekrandan oturum acilir ve plansiz istek eklenir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-start-'));
  const fake = async ({ url }) => ({ png: Buffer.from('PNG'), boxes: {}, elements: [{ sel: '#btn', tag: 'button', text: 'Kaydet', x: 1, y: 2, w: 50, h: 20 }], width: 800, height: 600, url, title: 'App' });
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz', previewCapture: fake });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  const ui = (m, p, b) => call(m, p, b, 'arayuz');

  assert.equal((await call('POST', '/api/sessions/start', { url: 'http://localhost:3000' })).status, 403, 'ajan baslatamaz');
  assert.equal((await ui('POST', '/api/sessions/start', { url: 'https://example.com' })).status, 400, 'dis adres reddedilir');
  const started = await ui('POST', '/api/sessions/start', { url: 'http://localhost:3000' });
  assert.equal(started.status, 200);
  assert.match(started.json.id, /^ui-[a-f0-9]{8}$/);
  assert.equal(started.json.session.phase, 'no_plan');

  // Henuz ajan plani yokken bile ekrandan istek eklenebilir
  const add = await ui('POST', '/api/sessions/' + started.json.id + '/requests', { expectedRevision: 0, selector: '#btn', label: 'Kaydet', text: 'Yesil olsun' });
  assert.equal(add.status, 200);
  assert.equal(add.json.revision, 1);
  const v = await ui('GET', '/api/sessions/' + started.json.id);
  assert.equal(v.json.phase, 'awaiting_approval');
  assert.equal(v.json.decisions[0].origin, 'user');
});
