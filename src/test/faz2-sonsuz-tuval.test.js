'use strict';
// Faz 2: Sonsuz tuval (F2) ve cok ekranli gercekci tasarim (F3) testleri (10 ekran, kalici canvasLayout, gercek Chromium).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../server');
const { request } = require('../common');
const prototip = require('../prototip');

const mkTmp = (p = 'tuval-f2-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

function waTenScreens() {
  const css = `
    :root{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a}
    body{margin:0;padding:16px;background:#f8fafc}
    .hdr{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:#fff;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:14px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:14px}
    .pill{display:inline-block;padding:2px 8px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-size:12px;font-weight:600}
    @media(max-width:520px){body{padding:10px}.grid{grid-template-columns:1fr}}
  `;
  const mk = (id, title, group, device, body, extra = {}) => ({
    id, title, path: '/' + id + '.html', group, device,
    html: `<header class="hdr" data-tuval="nav"><strong>WhatsApp Workspace</strong><span class="pill">${title}</span></header><main class="grid" data-tuval="main-${id}">${body}</main>`,
    ...extra,
  });
  return {
    css,
    pages: [
      mk('baglanti', 'Bağlantı / Kurulum', 'Kurulum', 'both', '<section class="card"><h3>QR Eşleştirme</h3><p>Salt-okunur yerel bağlantı hazır.</p></section>'),
      mk('genel-bakis', 'Genel Bakış', 'Ana Akış', 'both', '<section class="card"><h3>ENS (3 yeni)</h3><p>Son mesaj özeti ve 2 görev.</p></section><section class="card"><h3>Aile</h3><p>Akşam yemeği planı.</p></section>'),
      mk('gelen-kutusu', 'Gelen Kutusu', 'Ana Akış', 'both', '<section class="card"><h3>Öncelikli</h3><p>Okunmamış 5 mesaj.</p></section>'),
      mk('klasor-ens', 'Klasör: ENS', 'Ana Akış', 'both', '<section class="card"><h3>Mesajlar</h3><p>Toplantı notları paylaşıldı.</p></section><section class="card"><h3>Dosyalar</h3><p>2 PDF belgesi.</p></section>'),
      mk('dosyalar', 'Dosyalar', 'İçerik', 'desktop', '<section class="card"><h3>PDF & Görseller</h3><p>Teklif-v2.pdf · 1.2 MB</p></section>'),
      mk('gorevler', 'Görevler', 'İçerik', 'both', '<section class="card"><h3>Açık Görevler</h3><p>Mesajdan oluşturulan 4 görev.</p></section>'),
      mk('takvim', 'Takvim', 'İçerik', 'both', '<section class="card"><h3>Bu Hafta</h3><p>Perşembe 14:00 ENS görüşmesi.</p></section>'),
      mk('ayarlar', 'Ayarlar', 'Sistem', 'both', '<section class="card"><h3>Takip Edilen Sohbetler</h3><p>ENS, Aile, Halı Saha</p></section>'),
      mk('bildirimler', 'Bildirimler', 'Sistem', 'mobile', '<section class="card"><h3>Özet Bildirimi</h3><p>Sabah 09:00 günlük özet.</p></section>'),
      mk('arama', 'Global Arama', 'Ana Akış', 'both', '<section class="card"><h3>Hızlı Arama</h3><p>Mesaj, dosya ve görevlerde ara.</p></section>'),
    ],
  };
}

test('F2 + F3: 10 ekranli plan, group/device metasi ve kalici PATCH /api/projects/:id/layout (UI_ONLY)', async (t) => {
  const dataDir = mkTmp('tuval-f2-api-');
  const waDir = mkTmp('tuval-f2-wa-');
  const UI = 'TEST-F2-UI';
  const AGENT = 'TEST-F2-AG';
  let app = createApp({ dataDir, token: AGENT, uiToken: UI });
  let port = await app.listen(0, '127.0.0.1');
  let baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app) await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(waDir, { recursive: true, force: true });
  });

  const proto = waTenScreens();
  assert.equal(prototip.validate(proto), null, '10 ekranli prototip gecerli olmali');

  const prj = (await request('POST', '/api/projects', { name: 'WhatsApp Workspace', cwd: waDir }, { baseUrl, token: UI })).json.project;
  const planRes = await request('POST', '/api/plan', {
    session_id: 'wa-10',
    cwd: waDir,
    summary: 'WhatsApp Workspace 10 ekranli tasarim',
    prototype: proto,
    items: [
      { id: 'nav', kind: 'component', title: 'Ortak ust cubuk', text: 'Tum ekranlarda gorunur.', files: ['index.html'] },
      { id: 'main-genel-bakis', kind: 'component', title: 'Genel bakis kartlari', text: 'ENS ve Aile ozetleri.', files: ['index.html'] },
    ],
  }, { baseUrl, token: AGENT });
  assert.equal(planRes.status, 200);

  // Ajan layout degistiremez (403 UI_ONLY)
  const agDeny = await request('PATCH', `/api/projects/${prj.id}/layout`, { viewport: { x: 10, y: 20, scale: 0.8 } }, { baseUrl, token: AGENT });
  assert.equal(agDeny.status, 403);

  // Gecersiz cerceve kimligi / sayi olmayan koordinat -> 400
  const badKey = await request('PATCH', `/api/projects/${prj.id}/layout`, { frames: { '../bad': { x: 1, y: 2 } } }, { baseUrl, token: UI });
  assert.equal(badKey.status, 400);
  const badCoord = await request('PATCH', `/api/projects/${prj.id}/layout`, { frames: { 'genel-bakis': { x: 'abc', y: 10 } } }, { baseUrl, token: UI });
  assert.equal(badCoord.status, 400);

  // Gecerli layout kaydi + yeniden baslatma sonrasi kalicilik
  const saved = await request('PATCH', `/api/projects/${prj.id}/layout`, {
    viewport: { x: -120, y: 40, scale: 0.75 },
    frames: {
      'genel-bakis': { x: 420, y: 80, group: 'Ana Akış' },
      'klasor-ens': { x: 860, y: 80, group: 'Ana Akış' },
    },
  }, { baseUrl, token: UI });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.canvasLayout.viewport.scale, 0.75);
  assert.equal(saved.json.canvasLayout.frames['genel-bakis'].x, 420);

  await app.close();
  app = createApp({ dataDir, token: AGENT, uiToken: UI });
  port = await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${port}`;

  const st = await request('GET', '/api/state', undefined, { baseUrl, token: UI });
  assert.equal(st.status, 200);
  const pAfter = st.json.projects.find((p) => p.id === prj.id);
  assert.equal(pAfter.canvasLayout.viewport.x, -120);
  assert.equal(pAfter.canvasLayout.viewport.scale, 0.75);
  assert.equal(pAfter.canvasLayout.frames['genel-bakis'].x, 420);
  const sAfter = st.json.sessions.find((s) => s.id === 'wa-10');
  assert.equal(sAfter.prototype.pages.length, 10);
  assert.equal(sAfter.prototype.pages.find((p) => p.id === 'dosyalar').device, 'desktop');
  assert.equal(sAfter.prototype.pages.find((p) => p.id === 'klasor-ens').group, 'Ana Akış');
});
