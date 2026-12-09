'use strict';
// Plan ogesinin mevcut uygulamaya gore degisimi (change: new/changed/unchanged) sunucuda saklanir, gecersiz deger dusurulur.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { request } = require('../common');
const { normalize } = require('../plan-core');

test('change alani plan-core normalize ve sunucu draw icinde korunur; gecersiz deger dusurulur', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-degisim-test-'));
  const app = createApp({ dataDir: dir, token: 'TEST-ONLY-agent', uiToken: 'TEST-ONLY-ui' });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const plan = normalize({ summary: 'Öncelik ekle', items: [
    { id: 'ekran', kind: 'screen', shape: 'screen', title: 'Yapılacaklar', text: 'Mevcut ekran.', change: 'unchanged' },
    { id: 'secici', kind: 'component', parent: 'ekran', shape: 'input', title: 'Öncelik seçici', text: 'Yüksek/Orta/Düşük.', change: 'new' },
    { id: 'liste', kind: 'component', parent: 'ekran', shape: 'list', title: 'Görev listesi', text: 'Önceliğe göre sıralanır.', change: 'changed' },
    { id: 'tuhaf', kind: 'component', parent: 'ekran', shape: 'text', title: 'Not', text: 'Not.', change: 'silinecek' },
  ] });
  assert.equal(plan.items[1].change, 'new', 'normalize change alanini tasimali');
  const r = await request('POST', '/api/plan', { session_id: 'degisim-1', cwd: dir, ...plan }, { baseUrl: base, token: 'TEST-ONLY-agent', timeoutMs: 5000 });
  assert.equal(r.status, 200, r.text);
  const st = await request('GET', '/api/sessions/degisim-1', undefined, { baseUrl: base, token: 'TEST-ONLY-ui', timeoutMs: 5000 });
  const by = Object.fromEntries(st.json.decisions.map((d) => [d.targetId, d.draw && d.draw.change]));
  assert.deepEqual(by, { ekran: 'unchanged', secici: 'new', liste: 'changed', tuhaf: undefined });
  // Turkce karakterler oldugu gibi saklanir (ajan dogru yazimla yazarsa kullanici da oyle gorur).
  assert.equal(st.json.decisions.find((d) => d.targetId === 'secici').title, 'Öncelik seçici');
});
