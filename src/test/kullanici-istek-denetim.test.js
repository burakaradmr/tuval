'use strict';
// agy denetimi (cikti/agy-kullanici-istek-denetim.md) B1-B4 bulgularinin kapanis testleri.
// Onaylar TEST SURUCUSU'dur, insan onayi degildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');
const { createApp } = require('../server');
const common = require('../common');

async function kur(t, ad) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-' + ad + '-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  const ui = (m, p, b) => call(m, p, b, 'arayuz');
  return { dir, call, ui };
}

test('B1: ajan user-X kararini plana alinca kalici degisti durumu olmaz; eski files kalmaz', async (t) => {
  const { call, ui } = await kur(t, 'b1');
  const items = [{ id: 'a', title: 'A', text: 'a', files: ['a.js'] }];
  await call('POST', '/api/plan', { session_id: 's-b1', summary: 's', items });
  const add = await ui('POST', '/api/sessions/s-b1/requests', { expectedRevision: 1, selector: '#x', label: 'x', text: 'istek' });
  const tid = add.json.targetId;
  await call('POST', '/api/plan', { session_id: 's-b1', summary: 's', items: [...items, { id: tid, title: 'T', text: 'ajan', files: ['b.js'], state: 'hidden' }] });
  let v = await ui('GET', '/api/sessions/s-b1');
  let mine = v.json.decisions.find((d) => d.targetId === tid);
  assert.deepEqual(mine.draw.files, ['b.js']);
  assert.equal(mine.text, 'istek', 'ajan metni ezemez');
  // Onayla, teslim al; sonra ajan state ipucunu degistirip files'i kaldirir.
  await ui('POST', '/api/sessions/s-b1/approve', { expectedRevision: v.json.revision, actor: 'test-driver' });
  await call('POST', '/api/wait', { session_id: 's-b1', wait_ms: 0 });
  await call('POST', '/api/plan', { session_id: 's-b1', summary: 's', items: [...items, { id: tid, title: 'T', text: 'ajan', state: 'visible' }] });
  v = await ui('GET', '/api/sessions/s-b1');
  mine = v.json.decisions.find((d) => d.targetId === tid);
  assert.equal(mine.draw.files, undefined, 'eski files silinir');
  assert.equal(mine.draw.selector, '#x'); assert.equal(mine.draw.user, true);
  // Kullanici bir sey degistirmedi; onay sonrasi ajan bunu degisti gormemeli.
  await ui('POST', '/api/sessions/s-b1/approve', { expectedRevision: v.json.revision, actor: 'test-driver' });
  const w = await call('POST', '/api/wait', { session_id: 's-b1', wait_ms: 0 });
  assert.equal(w.json.decisions.find((d) => d.targetId === tid).changed, false);
});

test('B2: silinen kullanici istegi POST /api/plan veya PUT ile geri gelmez', async (t) => {
  const { call, ui } = await kur(t, 'b2');
  const items = [{ id: 'a', title: 'A', text: 'a', files: ['a.js'] }];
  await call('POST', '/api/plan', { session_id: 's-b2', summary: 's', items });
  const add = await ui('POST', '/api/sessions/s-b2/requests', { expectedRevision: 1, text: 'istek' });
  let v = await ui('GET', '/api/sessions/s-b2');
  assert.equal((await ui('DELETE', '/api/decisions/' + add.json.id, { expectedRevision: v.json.revision })).status, 200);
  await call('POST', '/api/plan', { session_id: 's-b2', summary: 's', items: [...items, { id: add.json.targetId, title: 'Hayalet', text: 'geri geldim' }] });
  v = await ui('GET', '/api/sessions/s-b2');
  assert.equal(v.json.decisions.some((d) => d.targetId === add.json.targetId), false, 'plan ile geri gelmez');
  assert.equal((await ui('PUT', '/api/decisions/' + add.json.id, { text: 'duzenlendi', baseVersion: 1 })).status, 404, 'PUT silinmisi canlandirmaz');
  v = await ui('GET', '/api/sessions/s-b2');
  assert.equal(v.json.decisions.some((d) => d.targetId === add.json.targetId), false);
});

test('B3/B4: secici siniri 300; label/selector satir sonu temizlenir, label sirlari maskelenir', async (t) => {
  const { call, ui } = await kur(t, 'b4');
  await call('POST', '/api/plan', { session_id: 's-b4', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['a.js'] }] });
  const key = 'sk-' + 'a'.repeat(30);
  const add = await ui('POST', '/api/sessions/s-b4/requests', { expectedRevision: 1, selector: 'div\n  > p\r\nspan', label: 'satir1\nsatir2 ' + key, text: 'istek' });
  assert.equal(add.status, 200);
  let v = await ui('GET', '/api/sessions/s-b4');
  const mine = v.json.decisions.find((d) => d.targetId === add.json.targetId);
  assert.doesNotMatch(mine.draw.selector, /[\r\n]/);
  assert.doesNotMatch(mine.title, /[\r\n]/);
  assert.equal(mine.title.includes(key), false, 'label sirri maskelenir');
  const long = 'div > '.repeat(40) + 'p'; // 241 karakter: eskiden planda reddedilirdi
  const add2 = await ui('POST', '/api/sessions/s-b4/requests', { expectedRevision: add.json.revision, selector: long, text: 'uzun' });
  v = await ui('GET', '/api/sessions/s-b4');
  assert.equal(v.json.decisions.find((d) => d.targetId === add2.json.targetId).draw.selector, long);
  await call('POST', '/api/plan', { session_id: 's-b4', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['a.js'], selector: long }] });
  v = await ui('GET', '/api/sessions/s-b4');
  assert.equal(v.json.decisions.find((d) => d.targetId === 'a').draw.selector, long);
});

test('B3: gercek tarayici - svg ve 8 katmandan derin ogenin secicisi eslesir', { skip: !browserPath(), timeout: 40000 }, async (t) => {
  let deep = '<span>derin</span>'; for (let i = 0; i < 11; i++) deep = '<div>' + deep + '</div>';
  const html = '<!doctype html><title>T</title><svg width="40" height="40"><rect width="40" height="40"/></svg><section>' + deep + '</section>';
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); });
  await listenBrowserSafe(srv); t.after(() => srv.close());
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  const r = await capture({ url, width: 600, height: 400 });
  assert.ok(r.elements.some((e) => e.tag === 'svg'), 'svg haritada');
  const derin = r.elements.find((e) => e.text === 'derin' && e.tag === 'span');
  assert.ok(derin, 'derin oge haritada');
  assert.match(derin.sel, /^body /, 'kesik zincir body > ile baslamaz');
  assert.ok(derin.sel.length <= 300);
  const back = await capture({ url, width: 600, height: 400, selectors: { x: derin.sel } });
  assert.ok(back.boxes.x && back.boxes.x.w > 0, 'secici sayfada ogeyi bulur');
});
