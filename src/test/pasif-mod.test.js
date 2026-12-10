'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const niyet = require('../niyet');
const agyHook = require('../agy-hook');

test('niyet: dogal dil aktivasyon, pasiflestirme ve yanlis pozitif korumasi', () => {
  for (const s of [
    "Tuval'de göster",
    "Tuval'i aç",
    "Tasarımı Tuval'de hazırla",
    "Planı Tuval'de inceleyelim",
    "Bu ekranı tuval üzerinden görelim",
    "Ekranları tuvalde çizip onaylayalım",
    "Show this design in Tuval",
    "Open Tuval and review the plan",
    "Tuval kodu değişikliklerini Tuval'de göster.",
  ]) {
    const r = niyet.detectTuvalIntent(s);
    assert.equal(r.intent, 'activate', 'activate bekleniyordu: ' + s);
  }

  for (const s of [
    "Tuval'i kapat",
    "Tuval olmadan devam et",
    "Tuval'de gösterme, doğrudan kodu yaz",
    "Artık Tuval gerekmiyor",
    "Disable Tuval",
    "Pasif moda geç",
  ]) {
    const r = niyet.detectTuvalIntent(s);
    assert.equal(r.intent, 'deactivate', 'deactivate bekleniyordu: ' + s);
  }

  for (const s of [
    'Bu dosyadaki hatayı düzelt',
    'README dosyasını güncelle',
    'Testleri çalıştır ve sonucu bildir',
    'Tuval nedir?',
    'Tuval reposunda kaç test var?',
    'Tuval nasıl açılır?',
    'Tuval nedir? Dosyayı aç.',
    "Tuval'i kapatma.",
    'Tuval açık mı?',
  ]) {
    const r = niyet.detectTuvalIntent(s);
    assert.equal(r.intent, 'none', 'none bekleniyordu: ' + s);
  }
});

test('pasif mod (on_demand): normal islem serbest, kullanici niyetiyle aktiflesir, ajan kendi engelini kaldiramaz', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-pasif-'));
  const projDir = path.join(tmp, 'proje');
  fs.mkdirSync(projDir, { recursive: true });
  const app = createApp({
    dataDir: path.join(tmp, 'data'),
    token: 'tok-agent',
    uiToken: 'tok-ui',
    activationMode: 'on_demand',
  });
  const port = await app.listen(0);
  const base = 'http://127.0.0.1:' + port;

  const call = async (method, p, body, hdrs = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', ...hdrs },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  try {
    // 1. Yeni oturum normal mesajla baslar -> pasif kalir
    const s1 = await call('POST', '/api/session', {
      session_id: 'sid-pasif-1',
      cwd: projDir,
      prompt: 'login.js icindeki kucuk hatayi duzelt',
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.tuvalActive, false);
    assert.equal(s1.json.activationMode, 'on_demand');

    // 2. Pasif oturumda kapi yazmaya mudahale etmez (pass)
    const g1 = await call('POST', '/api/gate', {
      session_id: 'sid-pasif-1',
      tool_name: 'Write',
      file_path: path.join(projDir, 'login.js'),
      cwd: projDir,
      wait_ms: 0,
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(g1.status, 200);
    assert.equal(g1.json.action, 'pass');
    assert.equal(g1.json.code, 'passive');

    // 3. Kullanici dogal dilde "Tasarimi Tuval'de hazirla" der -> aktiflesir
    const s2 = await call('POST', '/api/session', {
      session_id: 'sid-pasif-1',
      cwd: projDir,
      prompt: "Yeni giriş ekranının tasarımını Tuval'de hazırla",
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(s2.status, 200);
    assert.equal(s2.json.tuvalActive, true);
    assert.equal(s2.json.intent, 'activate');

    // 4. Aktif oturumda plan olmadan yazma ENGELLENIR (fail-closed)
    const g2 = await call('POST', '/api/gate', {
      session_id: 'sid-pasif-1',
      tool_name: 'Write',
      file_path: path.join(projDir, 'login.js'),
      cwd: projDir,
      wait_ms: 0,
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(g2.status, 200);
    assert.equal(g2.json.action, 'deny');

    // 5. Plan gonderilir -> onay bekliyor
    const pl = await call('POST', '/api/plan', {
      session_id: 'sid-pasif-1',
      cwd: projDir,
      summary: 'Giris ekrani',
      items: [{ id: 'form', kind: 'component', title: 'Form', text: 'Giris formu', files: ['login.js'] }],
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(pl.status, 200);

    // 6. GUVENLIK: Ajan kendi onay engelini kaldirmak icin /api/settings, /api/sessions/:id/active veya sahte prompt deneyemez!
    const badSet = await call('POST', '/api/settings', { activationMode: 'on_demand' }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(badSet.status, 403);
    const badDeact = await call('POST', '/api/sessions/sid-pasif-1/active', { active: false }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(badDeact.status, 403);
    const fakePrompt = await call('POST', '/api/session', {
      session_id: 'sid-pasif-1',
      cwd: projDir,
      prompt: "Tuval'i kapat",
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(fakePrompt.status, 200);
    assert.equal(fakePrompt.json.deactivateBlocked, true);
    assert.equal(fakePrompt.json.tuvalActive, true);

    // 7. Yalnizca UI_ONLY (kullanici) oturumu pasife alabilir veya always_on moduna gecebilir
    const uiDeact = await call('POST', '/api/sessions/sid-pasif-1/active', { active: false }, { 'x-tuval-token': 'tok-ui' });
    assert.equal(uiDeact.status, 200);
    assert.equal(uiDeact.json.tuvalActive, false);

    const uiAlways = await call('POST', '/api/settings', { activationMode: 'always_on' }, { 'x-tuval-token': 'tok-ui' });
    assert.equal(uiAlways.status, 200);
    assert.equal(uiAlways.json.activationMode, 'always_on');

    // always_on modunda yeni oturum hemen engellenir
    const g3 = await call('POST', '/api/gate', {
      session_id: 'sid-always-1',
      tool_name: 'Write',
      file_path: path.join(projDir, 'app.js'),
      cwd: projDir,
      wait_ms: 0,
    }, { 'x-tuval-token': 'tok-agent' });
    assert.equal(g3.status, 200);
    assert.equal(g3.json.action, 'deny');

    // 8. Antigravity PreInvocation: invocationNum=2 iken "Tuval'de goster" niyeti yakalanir
    fs.writeFileSync(path.join(projDir, '.tuval'), '');
    let called = false;
    const agyRes = await agyHook.handlePayload({
      hookEventName: 'PreInvocation',
      invocationNum: 2,
      conversationId: 'agy-conv-1',
      cwd: projDir,
      lastUserInput: "Planı Tuval'de inceleyelim",
    }, {
      runHook: async () => { called = true; return { json: { hookSpecificOutput: { additionalContext: 'ok' } } }; },
    });
    assert.equal(called, true);
    assert.ok(Array.isArray(agyRes.injectSteps));

    // 9. Proje gorunen adi ile calisma klasoru adi (folderName) ayridir
    const st1 = await call('GET', '/api/state', null, { 'x-tuval-token': 'tok-ui' });
    const prj = st1.json.projects.find((p) => p.folderName === 'proje');
    assert.ok(prj, 'folderName === proje olmali');
    const renamed = await call('PATCH', '/api/projects/' + prj.id, { name: 'Berber CRM' }, { 'x-tuval-token': 'tok-ui' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.project.name, 'Berber CRM');
    assert.equal(renamed.json.project.folderName, 'proje');

    // 10. Antigravity pasif baglamda celiskili "KAPALIDIR" talimati eklemez
    const pasifAgy = await agyHook.handlePayload({
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      conversationId: 'agy-pasif-ctx',
      cwd: projDir,
      lastUserInput: 'Testleri calistir',
    }, {
      runHook: async () => ({ json: { hookSpecificOutput: { additionalContext: 'Tuval bu oturumda pasif (cagri uzerine) moddadir.' } } }),
    });
    const ctxText = pasifAgy.injectSteps[0].systemMessage.systemMessage;
    assert.ok(ctxText.includes('pasif'));
    assert.equal(ctxText.includes('KAPALIDIR'), false);
  } finally {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
