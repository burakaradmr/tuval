'use strict';
// Risk sınıflandırması + otomatik onay politikası (dar mod). Onaylar TEST SURUCUSU'dur, insan onayı değildir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planRisk } = require('../risk');
const { createApp } = require('../server');
const common = require('../common');

const d = (t, files, text) => ({ title: t, targetId: t, text: text || t, draw: { files } });

test('planRisk: küçük düz plan düşük; hassas/geniş/çok dosya/silme yüksek; dosyasız belirsiz', () => {
  assert.equal(planRisk([d('a', ['src/a.js', 'docs/x.md'])]).seviye, 'dusuk');
  assert.equal(planRisk([d('a', ['src/a.js'])]).otomatikUygun, true);
  assert.equal(planRisk([d('a', ['.ENV.'])]).seviye, 'yuksek', 'sondaki nokta ve büyük harf kaçırmaz');
  assert.equal(planRisk([d('a', ['package.json'])]).seviye, 'yuksek');
  assert.equal(planRisk([d('a', ['.mcp.json'])]).seviye, 'yuksek');
  assert.equal(planRisk([d('a', ['deploy.ps1'])]).seviye, 'yuksek');
  assert.equal(planRisk([d('a', ['src/'])]).seviye, 'yuksek', 'klasör kapsamı geniş');
  assert.equal(planRisk([d('a', ['src/**/*.js'])]).seviye, 'yuksek');
  assert.equal(planRisk([d('a', ['a', 'b']), d('b', ['c', 'd', 'e'])]).seviye, 'yuksek', 'toplam farklı dosya sınırı');
  assert.equal(planRisk([d('Eski dosyaları sil', ['a.js'])]).seviye, 'yuksek');
  assert.equal(planRisk([d('a', [])]).seviye, 'belirsiz');
  assert.equal(planRisk([d('a', [])]).otomatikUygun, false);
  assert.equal(planRisk([]).otomatikUygun, false);
});

async function kur(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-auto-'));
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0); t.after(() => app.close());
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  return { call, ui: (m, p, b) => call(m, p, b, 'arayuz') };
}
const gate = (call, sid, tool, file, n) => call('POST', '/api/gate', { session_id: sid, tool_name: tool, tool_use_id: 'g' + n, file_path: file, cwd: 'C:/proje', wait_ms: 0 });
const kucuk = [{ id: 'a', title: 'A', text: 'a', files: ['src/a.js'] }];

test('politika: yalnız arayüz açar/okur; ajan 403; varsayılan kapalıyken plan otomatik onaylanmaz', async (t) => {
  const { call, ui } = await kur(t);
  assert.equal((await call('POST', '/api/policy', { enabled: true })).status, 403);
  assert.equal((await call('GET', '/api/policy')).status, 403);
  assert.equal((await ui('GET', '/api/policy')).json.enabled, false);
  await call('POST', '/api/plan', { session_id: 's-p0', summary: 's', items: kucuk });
  const v = await ui('GET', '/api/sessions/s-p0');
  assert.equal(v.json.phase, 'awaiting_approval');
  assert.equal(v.json.auto, false);
  assert.equal(v.json.risk.seviye, 'dusuk');
});

test('otomatik onay: düşük riskli ilk plan onaylanır, DAR MOD Bash/mcp kapatır, Tam onay genişletir, geri al kapıyı kapatır', async (t) => {
  const { call, ui } = await kur(t);
  assert.equal((await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 })).json.enabled, true);
  await call('POST', '/api/plan', { session_id: 's-p1', summary: 's', items: kucuk });
  let v = await ui('GET', '/api/sessions/s-p1');
  assert.equal(v.json.auto, true);
  assert.notEqual(v.json.phase, 'awaiting_approval');
  assert.equal((await gate(call, 's-p1', 'Write', 'C:/proje/src/a.js', 1)).json.action, 'pass', 'planlı dosya yazılır');
  assert.equal((await gate(call, 's-p1', 'Write', 'C:/proje/src/baska.js', 2)).json.code, 'out_of_plan');
  assert.equal((await gate(call, 's-p1', 'Bash', '', 3)).json.code, 'auto_narrow', 'Bash dar modda kapalı');
  assert.equal((await gate(call, 's-p1', 'mcp__x__yaz', '', 4)).json.code, 'auto_narrow', 'mcp kapalı');
  // Tam onay: dar mod kalkar
  assert.equal((await ui('POST', '/api/sessions/s-p1/approve', { expectedRevision: v.json.revision, actor: 'test-driver' })).json.manual, true);
  v = await ui('GET', '/api/sessions/s-p1');
  assert.equal(v.json.auto, false);
  assert.equal((await gate(call, 's-p1', 'Bash', '', 5)).json.action, 'pass');
  // Ayrı oturumda geri al
  await call('POST', '/api/plan', { session_id: 's-p2', summary: 's', items: kucuk });
  v = await ui('GET', '/api/sessions/s-p2');
  assert.equal(v.json.auto, true);
  assert.equal((await call('POST', '/api/sessions/s-p2/revoke', { expectedRevision: v.json.revision })).status, 403, 'ajan geri alamaz/yönetemez');
  assert.equal((await ui('POST', '/api/sessions/s-p2/revoke', { expectedRevision: v.json.revision })).status, 200);
  v = await ui('GET', '/api/sessions/s-p2');
  assert.equal(v.json.phase, 'awaiting_approval'); assert.equal(v.json.auto, false);
  assert.equal((await gate(call, 's-p2', 'Write', 'C:/proje/src/a.js', 6, )).json.action === 'pass', false, 'geri alınca kapı kapanır');
});

test('otomatik onay: yüksek risk, kullanıcı isteği, ikinci revizyon ve kota politika dışıdır', async (t) => {
  const { call, ui } = await kur(t);
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 1 });
  await call('POST', '/api/plan', { session_id: 's-h', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['package.json'] }] });
  assert.equal((await ui('GET', '/api/sessions/s-h')).json.auto, false, 'hassas dosya: insan onayı');
  await call('POST', '/api/plan', { session_id: 's-k', summary: 's', items: kucuk });
  let v = await ui('GET', '/api/sessions/s-k');
  assert.equal(v.json.auto, true, 'ilk düşük riskli plan kotayı kullanır');
  // Kota bitti
  await call('POST', '/api/plan', { session_id: 's-k2', summary: 's', items: kucuk });
  assert.equal((await ui('GET', '/api/sessions/s-k2')).json.auto, false, 'kota (1) bitti');
  // Politika kapatılınca kimse otomatik onaylanmaz; ikinci revizyon hiçbir zaman otomatik değil
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 });
  await call('POST', '/api/plan', { session_id: 's-r', summary: 's', items: kucuk });
  v = await ui('GET', '/api/sessions/s-r');
  await ui('POST', '/api/sessions/s-r/revoke', { expectedRevision: v.json.revision });
  await call('POST', '/api/plan', { session_id: 's-r', summary: 's2', items: kucuk });
  v = await ui('GET', '/api/sessions/s-r');
  assert.equal(v.json.revision >= 2, true); assert.equal(v.json.auto, false, 'ikinci revizyon otomatik onaylanmaz');
  assert.equal(v.json.phase, 'awaiting_approval');
});

test('denetim B1/B2: kapının kendi kodu ve çalışan yapılandırma dosyaları otomatik onaya uygun değil', () => {
  for (const f of ['src/hook.js', 'src/server.js', 'src/ui.html', 'src/risk.js', '.npmrc', 'next.config.js', 'vite.config.ts', 'pyproject.toml', 'Makefile', '.vscode/settings.json', 'antigravity/x.js']) {
    assert.equal(planRisk([d('a', [f])]).seviye, 'yuksek', f);
  }
  for (const f of ['src/a.js', 'docs/x.md', 'src/components/Button.tsx']) assert.equal(planRisk([d('a', [f])]).seviye, 'dusuk', f);
});

test('denetim B3/B4/B5: otomatik onayda parts 400; ret auto temizler; politika kapanınca/TTL bitince HER arac kapalı', async (t) => {
  const { call, ui } = await kur(t);
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 });
  await call('POST', '/api/plan', { session_id: 's-d1', summary: 's', items: kucuk });
  let v = await ui('GET', '/api/sessions/s-d1');
  assert.equal(v.json.auto, true);
  const r = await ui('POST', '/api/sessions/s-d1/approve', { expectedRevision: v.json.revision, parts: [v.json.decisions[0].id] });
  assert.equal(r.status, 400); assert.equal(r.json.error, 'otomatik_onayda_parca_yok');
  v = await ui('GET', '/api/sessions/s-d1');
  assert.equal(v.json.auto, true, 'reddedilen istek durumu değiştirmedi');
  // Politika kapanınca mevcut otomatik onay sona erer: yazma da dahil kapalı.
  await ui('POST', '/api/policy', { enabled: false });
  v = await ui('GET', '/api/sessions/s-d1');
  assert.equal(v.json.autoExpired, true);
  assert.equal((await gate(call, 's-d1', 'Write', 'C:/proje/src/a.js', 1)).json.code, 'auto_expired');
  assert.equal((await gate(call, 's-d1', 'Bash', '', 2)).json.code, 'auto_expired');
  // Kullanıcı Tam onay verince devam eder.
  assert.equal((await ui('POST', '/api/sessions/s-d1/approve', { expectedRevision: v.json.revision, actor: 'test-driver' })).json.manual, true);
  assert.equal((await gate(call, 's-d1', 'Write', 'C:/proje/src/a.js', 3)).json.action, 'pass');
  // Ret: auto bayrağı temizlenir.
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 });
  await call('POST', '/api/plan', { session_id: 's-d2', summary: 's', items: kucuk });
  v = await ui('GET', '/api/sessions/s-d2');
  assert.equal(v.json.auto, true);
  await ui('POST', '/api/sessions/s-d2/reject', { expectedRevision: v.json.revision, reason: 'hayir' });
  v = await ui('GET', '/api/sessions/s-d2');
  assert.equal(v.json.auto, false);
});

test('dar modda yalın ve güvenli test komutları geçer; zincirli, bayraklı veya test dışı Bash reddedilir', async (t) => {
  const { call, ui } = await kur(t);
  await ui('POST', '/api/policy', { enabled: true, hours: 1, budget: 3 });
  await call('POST', '/api/plan', { session_id: 's-t1', summary: 's', items: kucuk });
  const gateCmd = (cmd, n) => call('POST', '/api/gate', { session_id: 's-t1', tool_name: 'Bash', tool_use_id: 'gt' + n, command: cmd, cwd: 'C:/proje', wait_ms: 0 });
  assert.equal((await gateCmd('npm test', 1)).json.action, 'pass');
  assert.equal((await gateCmd('npm run test', 2)).json.action, 'pass');
  assert.equal((await gateCmd('node --test src/test/a.test.js', 3)).json.action, 'pass');
  assert.equal((await gateCmd('pytest tests/test_a.py', 4)).json.action, 'pass');
  assert.equal((await gateCmd('go test ./...', 5)).json.action, 'pass');
  assert.equal((await gateCmd('cargo test', 6)).json.action, 'pass');
  // Tehlikeli veya test dışı komutlar dar modda kapalı kalır
  for (const [i, bad] of ['npm test && rm -rf /', 'npm test > out.txt', 'node --test --require ./x.js src/a.js', 'node --test ../a.js', 'node app.js', 'git status', ''].entries()) {
    assert.equal((await gateCmd(bad, 20 + i)).json.code, 'auto_narrow', bad);
  }
});
