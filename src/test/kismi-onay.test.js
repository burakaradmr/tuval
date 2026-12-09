'use strict';
// Parca parca onay (beyin firtinasi): kapi fail-closed kalir. Onaylar TEST SURUCUSU'dur, insan onayi degildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { uygulamaOzeti } = require('../uygulama');
const { createApp } = require('../server');
const common = require('../common');

async function kur(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kismi-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  return { call, ui: (m, p, b) => call(m, p, b, 'arayuz') };
}
const gate = (call, sid, file, n) => call('POST', '/api/gate', { session_id: sid, tool_name: 'Write', tool_use_id: 'g' + n, file_path: file, cwd: 'C:/proje', wait_ms: 0 });

test('kismi onay: onaylanmayan parcanin dosyasi reddedilir, onayli parca ve plan disi davranisi korunur', async (t) => {
  const { call, ui } = await kur(t);
  await call('POST', '/api/plan', { session_id: 's-k', summary: 's', items: [
    { id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }, { id: 'b', title: 'B', text: 'b', files: ['src/b.js'] }] });
  let v = await ui('GET', '/api/sessions/s-k');
  const idA = v.json.decisions.find((d) => d.targetId === 'a').id;
  assert.equal((await call('POST', '/api/sessions/s-k/approve', { expectedRevision: 1, parts: [idA] })).status, 403, 'ajan onaylayamaz');
  assert.equal((await ui('POST', '/api/sessions/s-k/approve', { expectedRevision: 1, parts: [] })).status, 400, 'bos secim');
  assert.equal((await ui('POST', '/api/sessions/s-k/approve', { expectedRevision: 1, parts: ['dec-yok'] })).status, 400, 'yabanci kimlik');
  assert.equal((await ui('POST', '/api/sessions/s-k/approve', { expectedRevision: 1, parts: [idA], actor: 'test-driver' })).status, 200);
  v = await ui('GET', '/api/sessions/s-k');
  assert.deepEqual(v.json.approvedParts, [idA]);
  assert.equal((await gate(call, 's-k', 'C:/proje/src/a.js', 1)).json.action, 'pass', 'degismeden onaylanan plan: onayli parca ilk denemede gecer');
  const a2 = await gate(call, 's-k', 'C:/proje/src/a.js', 2);
  assert.equal(a2.json.action, 'pass', 'onayli parca yazilir');
  const b = await gate(call, 's-k', 'C:/proje/src/b.js', 3);
  assert.equal(b.json.action, 'deny'); assert.equal(b.json.code, 'part_not_approved');
  const c = await gate(call, 's-k', 'C:/proje/src/baska.js', 4);
  assert.equal(c.json.action, 'deny'); assert.equal(c.json.code, 'out_of_plan');
});

test('kismi onay: dosyasiz parca ayri onaylanamaz; onay yalniz genisler; revizyon degisince kalkar', async (t) => {
  const { call, ui } = await kur(t);
  await call('POST', '/api/plan', { session_id: 's-k2', summary: 's', items: [
    { id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }, { id: 'b', title: 'B', text: 'b' }] });
  let v = await ui('GET', '/api/sessions/s-k2');
  const idA = v.json.decisions.find((d) => d.targetId === 'a').id;
  const r = await ui('POST', '/api/sessions/s-k2/approve', { expectedRevision: 1, parts: [idA] });
  assert.equal(r.status, 400); assert.equal(r.json.error, 'parca_onayi_denetlenemez');
  // dosyali uc parca: kismi onay, sonra genisletme, daraltma yok
  await call('POST', '/api/plan', { session_id: 's-k3', summary: 's', items: [
    { id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }, { id: 'b', title: 'B', text: 'b', files: ['src/b.js'] }, { id: 'c', title: 'C', text: 'c', files: ['src/c.js'] }] });
  v = await ui('GET', '/api/sessions/s-k3');
  const id = (x) => v.json.decisions.find((d) => d.targetId === x).id;
  assert.equal((await ui('POST', '/api/sessions/s-k3/approve', { expectedRevision: 1, parts: [id('a')], actor: 'test-driver' })).status, 200);
  assert.equal((await ui('POST', '/api/sessions/s-k3/approve', { expectedRevision: 1, parts: [id('b')] })).status, 400, 'daraltma/degistirme reddedilir');
  assert.equal((await ui('POST', '/api/sessions/s-k3/approve', { expectedRevision: 1, parts: [id('a'), id('b')], actor: 'test-driver' })).status, 200, 'genisletme');
  v = await ui('GET', '/api/sessions/s-k3');
  assert.deepEqual(v.json.approvedParts, [id('a'), id('b')]);
  assert.equal((await ui('POST', '/api/sessions/s-k3/approve', { expectedRevision: 1, actor: 'test-driver' })).status, 200, 'tam onay');
  v = await ui('GET', '/api/sessions/s-k3');
  assert.equal(v.json.approvedParts, null);
  // kullanici duzenlemesi revizyonu artirir: kismi onay kalkar
  await ui('POST', '/api/sessions/s-k3/approve', { expectedRevision: 1, parts: [id('a')] });
  await ui('PUT', '/api/decisions/' + id('a'), { text: 'yeni', baseVersion: 1 });
  v = await ui('GET', '/api/sessions/s-k3');
  assert.equal(v.json.approvedParts, null, 'revizyon degisince kismi onay gecersiz');
  assert.equal(v.json.phase, 'awaiting_approval');
});

test('kapsam matrisi ve test kaniti: dosyasiz mcp yazmasi dogrulanamadi sayilir, test komutu ogeye tahmini baglanir', () => {
  const eslesme = (p, rel) => p === rel;
  const r = uygulamaOzeti({
    cwd: 'C:/p', fileMatches: eslesme,
    decisions: [{ id: 'd1', targetId: 'a', draw: { files: ['src/uygulama.js'] } }, { id: 'd2', targetId: 'b', draw: { files: ['src/diger.js'] } }],
    events: [
      { seq: 1, type: 'write_done', tool: 'Write', file: 'C:/p/src/uygulama.js' },
      { seq: 2, type: 'write_done', tool: 'mcp__x__yaz', message: 'mcp araci (yazma kapsami belirsiz)' },
      { seq: 3, type: 'bash_done', tool_use_id: 't', command: 'node --test src/test/uygulama.test.js' },
      { seq: 4, type: 'bash_done', tool_use_id: 'u', command: 'ls' },
    ],
  });
  assert.equal(r.dogrulanamayan, 3, '2 kanitsiz bash + 1 dosyasiz mcp yazmasi');
  assert.equal(r.testKomutlari.length, 1);
  assert.equal(r.ogeler[0].testler.length, 1);
  assert.equal(r.ogeler[1].testler.length, 0);
  assert.ok(r.kapsam.some((k) => /mcp__/.test(k.arac)));
});

test('kismi onay: ortak dosyada tum sahiplerin onayi zorunlu; dosya yolu eksikse red', async (t) => {
  const { call, ui } = await kur(t);
  const sid = 's-ortak';
  await call('POST', '/api/plan', { session_id: sid, summary: 'ortak', items: [
    { id: 'a', title: 'UI', text: 'Kart', files: ['src/shared.js'] },
    { id: 'b', title: 'API', text: 'Veri', files: ['src/shared.js'] },
  ] });
  let v = await ui('GET', '/api/sessions/' + sid);
  const a = v.json.decisions.find((d) => d.targetId === 'a').id;
  const b = v.json.decisions.find((d) => d.targetId === 'b').id;
  assert.equal((await ui('POST', '/api/sessions/' + sid + '/approve',
    { expectedRevision: 1, parts: [a], actor: 'test-driver' })).status, 200);
  let g = await gate(call, sid, 'C:/proje/src/shared.js', 1);
  assert.equal(g.json.action, 'deny');
  assert.equal(g.json.code, 'part_not_approved', 'onaylanmamis sahipli ortak dosya kapali');
  g = await call('POST', '/api/gate', {
    session_id: sid, tool_name: 'Write', tool_use_id: 'missing-path', cwd: 'C:/proje', wait_ms: 0,
  });
  assert.equal(g.json.action, 'deny');
  assert.equal(g.json.code, 'file_path_missing', 'eksik dosya yolu ile kapsam asilmamali');
  assert.equal((await ui('POST', '/api/sessions/' + sid + '/approve',
    { expectedRevision: 1, parts: [a, b], actor: 'test-driver' })).status, 200);
  g = await gate(call, sid, 'C:/proje/src/shared.js', 2);
  assert.equal(g.json.action, 'pass', 'tum sahipler onaylaninca ortak dosya acilir');
});
