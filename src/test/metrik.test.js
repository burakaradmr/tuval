'use strict';
// Değer ölçümü: tur bazlı, tekilleştirilmiş, olay sırasından bağımsız. Onaylar TEST SURUCUSU'dur.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ozetle } = require('../metrics');
const { createApp } = require('../server');
const common = require('../common');

const NOW = Date.parse('2026-11-14T12:00:00Z');
const at = (sn) => new Date(NOW - 3600000 + sn * 1000).toISOString();
let seq = 0;
const ev = (sid, type, sn, x) => Object.assign({ seq: ++seq, session_id: sid, type, ts: at(sn) }, x);

test('ozetle: tur bazlı sayım; yakalama, kendi isteği, politika engeli ve yalnız bekleme ayrı', () => {
  const events = [
    ev('a', 'plan_submitted', 0), ev('a', 'decision_edited', 30), ev('a', 'decision_approved', 60),   // değiştirilen tur
    ev('b', 'plan_submitted', 100), ev('b', 'decision_approved', 160),                                // yalnız bekleme 60 sn
    ev('c', 'decision_auto_approved', 200), ev('c', 'plan_submitted', 200),                           // SIRA TERS: yine otomatik sayılmalı
    ev('c', 'decision_edited', 250),                                                                  // onaydan SONRA: yeni tur, açık kalır
    ev('d', 'plan_submitted', 300), ev('d', 'decision_rejected', 310),                                // ret
    ev('e', 'plan_submitted', 320), ev('e', 'user_request_added', 330), ev('e', 'decision_approved', 340), // kendi isteği: yakalama değil
    ev('b', 'gate_result', 400, { action: 'deny', code: 'out_of_plan', file: 'x.js' }),
    ev('b', 'gate_result', 401, { action: 'deny', code: 'out_of_plan', file: 'x.js' }),               // aynı dosya tekrar deneme: tek sayılır
    ev('b', 'gate_result', 402, { action: 'deny', code: 'out_of_plan', file: 'y.js' }),
    ev('c', 'gate_result', 410, { action: 'deny', code: 'auto_narrow', tool: 'Bash' }),
    ev('c', 'gate_result', 420, { action: 'pass', code: 'open' }),
    { session_id: '_policy', type: 'policy_enabled', ts: at(5) },
    ev('eski', 'plan_submitted', -99999999),
  ];
  const r = ozetle(events, NOW, 14);
  assert.equal(r.tur, 6, 'a, b, c(otomatik), c(sonrası açık), d, e');
  assert.equal(r.onayli, 4); assert.equal(r.otomatikOnay, 1, 'olay sırası ters olsa da otomatik onay kaybolmaz');
  assert.equal(r.reddedilen, 1);
  assert.equal(r.bekleyen, 1, 'c onaydan sonra değişti: yeniden onay bekliyor');
  assert.equal(r.degistirilen, 3, 'a (düzenleme), c (onay sonrası düzenleme turu), d (ret)');
  assert.equal(r.inisiyatif, 1, 'e: kendi isteği ayrı');
  assert.equal(r.kapi.out_of_plan, 2, 'aynı dosyaya tekrar deneme tek sayılır');
  assert.equal(r.kapiYakalama, 2);
  assert.equal(r.digerKapi, 1); assert.equal(r.kapi.auto_narrow, 1);
  assert.equal(r.yakalama, r.degistirilen + r.kapiYakalama);
  assert.deepEqual(r.mudahalesizBekleme, { adet: 1, medyanSn: 60, toplamSn: 60 }, 'yalnız b: müdahalesiz, elle onay');
});

test('ozetle: onaydan sonra düzenleme otomatik onayı "onay öncesi müdahale" yapmaz; elle kesinleştirme yeni tur değildir', () => {
  const events = [
    ev('a', 'plan_submitted', 0), ev('a', 'decision_auto_approved', 0),
    ev('a', 'decision_approved', 20, { from_auto: true }),
  ];
  const r = ozetle(events, NOW, 14);
  assert.equal(r.tur, 1); assert.equal(r.otomatikOnay, 1); assert.equal(r.degistirilen, 0); assert.equal(r.bekleyen, 0);
});

test('ozetle: boş kayıtta bölme hatası yok; kırpılma işareti taşınır', () => {
  const r = ozetle([], NOW, 14, { kirpildi: true });
  assert.equal(r.tur, 0); assert.equal(r.degistirmeOrani, null); assert.equal(r.mudahalesizBekleme.medyanSn, null); assert.equal(r.kirpildi, true);
});

test('/api/metrics: yalnız arayüz; gerçek akışta otomatik onay sayılır, onay sonrası düzenleme yakalama değildir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-metrik-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  const ui = (m, p, b) => call(m, p, b, 'arayuz');
  assert.equal((await call('GET', '/api/metrics')).status, 403, 'ajan okuyamaz');
  // 1) elle: düzenle + onayla
  await call('POST', '/api/plan', { session_id: 's-m', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }] });
  let v = await ui('GET', '/api/sessions/s-m');
  await ui('PUT', '/api/decisions/' + v.json.decisions[0].id, { text: 'degisti', baseVersion: 1 });
  v = await ui('GET', '/api/sessions/s-m');
  await ui('POST', '/api/sessions/s-m/approve', { expectedRevision: v.json.revision, actor: 'test-driver' });
  // 2) otomatik: politika açık, düşük riskli plan
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 });
  await call('POST', '/api/plan', { session_id: 's-auto', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['src/b.js'] }] });
  const m = (await ui('GET', '/api/metrics?days=7')).json;
  assert.equal(m.gun, 7); assert.equal(m.tur, 2); assert.equal(m.onayli, 2); assert.equal(m.otomatikOnay, 1, 'otomatik onay kaybolmaz');
  assert.equal(m.degistirilen, 1); assert.equal(m.bekleyen, 0);
  assert.equal(m.kirpildi, false);
});
