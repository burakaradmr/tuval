'use strict';
// Onay sonrasi sapma denetimi (beyin firtinasi A). Onaylar TEST SURUCUSU'dur, insan onayi degildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { uygulamaOzeti } = require('../uygulama');
const { createApp } = require('../server');
const common = require('../common');

const eslesme = (p, rel) => (p.endsWith('/') ? rel.startsWith(p) : p === rel);

test('uygulamaOzeti: yapildi / dokunulmadi / kapsamsiz / plan disi / dogrulanamayan', () => {
  const decisions = [
    { id: 'd1', targetId: 'a', draw: { files: ['src/a.js'] } },
    { id: 'd2', targetId: 'b', draw: { files: ['src/b.js'] } },
    { id: 'd3', targetId: 'c', draw: {} },
  ];
  const events = [
    { seq: 1, type: 'write_done', tool: 'Write', file: 'C:\\proje\\src\\a.js', sha256: 'a'.repeat(64), bytes: 10, gated: true },
    { seq: 2, type: 'write_done', tool: 'Edit', file: 'C:/proje/package-lock.json' },
    { seq: 3, type: 'bash_done', tool_use_id: 't1' },
    { seq: 4, type: 'bash_done', tool_use_id: 't2' },
    { seq: 5, type: 'write_done', tool: 'Bash', file: 'C:/proje/src/x.js', message: 'bashEditDiff', tool_use_id: 't2' },
  ];
  const r = uygulamaOzeti({ cwd: 'C:/proje', decisions, events, fileMatches: eslesme });
  const durum = (id) => r.ogeler.find((o) => o.id === id);
  assert.equal(durum('d1').durum, 'yapildi');
  assert.equal(durum('d1').dosyalar[0].rel, 'src/a.js');
  assert.equal(durum('d1').dosyalar[0].sha, 'a'.repeat(12));
  assert.equal(durum('d2').durum, 'dokunulmadi');
  assert.equal(durum('d3').durum, 'kapsamsiz', 'files yoksa dogrulanamaz, "dokunulmadi" denmez');
  assert.deepEqual(r.planDisi.map((f) => f.rel).sort(), ['package-lock.json', 'src/x.js']);
  assert.equal(r.dogrulanamayan, 1, 'yalniz dosya kaniti birakmayan bash sayilir');
});

test('sunucu: onaydan once uygulama yok; onaydan sonra oturum gorunumunde eslesme var', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-uyg-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  const ui = (m, p, b) => call(m, p, b, 'arayuz');
  await call('POST', '/api/plan', { session_id: 's-uyg', summary: 's', items: [
    { id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }, { id: 'b', title: 'B', text: 'b', files: ['src/b.js'] }] });
  let v = await ui('GET', '/api/sessions/s-uyg');
  assert.equal(v.json.uygulama, null);
  await ui('POST', '/api/sessions/s-uyg/approve', { expectedRevision: v.json.revision, actor: 'test-driver' });
  await call('POST', '/api/event', { session_id: 's-uyg', type: 'write_done', tool: 'Write', file: 'src/a.js', sha256: 'b'.repeat(64), bytes: 5 });
  v = await ui('GET', '/api/sessions/s-uyg');
  const byT = (tid) => v.json.uygulama.ogeler.find((o) => o.targetId === tid);
  assert.equal(byT('a').durum, 'yapildi');
  assert.equal(byT('b').durum, 'dokunulmadi');
  assert.equal(byT('a').dosyalar[0].sha, 'b'.repeat(12));
});
