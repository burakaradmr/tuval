'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp } = require('../server');
const { createDemoSession } = require('../cli');
const { request } = require('../common');
const { browserPath } = require('../onizleme');
const { validate, summarize, missingTexts, versionDir, CSS_FILE } = require('../prototip');

const AGENT = 's11-test-agent';
const UI = 's11-test-ui';

async function setup(t, previewCapture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-s11-'));
  const app = createApp({ dataDir: dir, token: AGENT, uiToken: UI, previewCapture });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = await app.listen(0);
  const call = (method, endpoint, body, token = UI) =>
    request(method, endpoint, body, { baseUrl: 'http://127.0.0.1:' + port, token, timeoutMs: 10000 });
  return { app, dir, port, call };
}

async function waitForView(call, endpoint, ready, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const response = await call('GET', endpoint);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.error, null, response.text);
    if (ready(response.json)) return response.json;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('Görüntü hazırlanamadı: ' + endpoint);
}

const home = { id: 'ana-sayfa', title: 'Ana Sayfa', html: '<h1>Ana Sayfa</h1>', path: '/index.html' };
const menu = { id: 'menu', title: '  Açık menü  ', html: '<nav>Menü</nav>', variantOf: home.id };

test('sayfa varyantı ve durum etiketi doğrulanır, normalleştirilir ve özeti değiştirir', () => {
  const proto = { pages: [{ ...menu, stateLabel: '  Menü açık  ' }, home] };
  assert.equal(validate(proto), null, 'ana sayfa dizide daha sonra gelebilir');
  const summary = summarize(proto);
  assert.deepEqual(summary.pages, [
    { id: 'menu', title: 'Açık menü', variantOf: 'ana-sayfa', stateLabel: 'Menü açık' },
    { id: home.id, title: home.title, path: home.path },
  ]);
  assert.notEqual(summarize({ pages: [{ ...proto.pages[0], stateLabel: 'Menü kapalı' }, home] }).hash, summary.hash);
  assert.notEqual(summarize({ pages: [{ ...proto.pages[0], variantOf: undefined }, home] }).hash, summary.hash);
  assert.equal(summarize({ pages: [menu, home] }).pages[0].stateLabel, 'Açık menü');
  const longTitle = { ...menu, title: '  ' + 'x'.repeat(65) + '  ' };
  assert.equal(validate({ pages: [home, longTitle] }), null);
  assert.equal(summarize({ pages: [home, longTitle] }).pages[1].stateLabel, 'x'.repeat(40));

  const labelOnly = { ...home, stateLabel: ' ' + 'a'.repeat(40) + ' ' };
  assert.equal(validate({ pages: [labelOnly] }), null);
  assert.equal(summarize({ pages: [labelOnly] }).pages[0].stateLabel, 'a'.repeat(40));

  const legacy = crypto.createHash('sha1')
    .update(JSON.stringify(['', [[home.id, home.title, home.html, home.path]]])).digest('hex');
  assert.equal(summarize({ pages: [home] }).hash, legacy);
});

test('geçersiz, eksik, kendi sayfasına dönen veya zincirlenen varyantlar reddedilir', () => {
  for (const variantOf of [null, 8, '', 'ANA-SAYFA', 'con', 'eksik', menu.id]) {
    assert.match(validate({ pages: [home, { ...menu, variantOf }] }), /variantOf/);
  }
  for (const stateLabel of [null, 8, 'a'.repeat(41)]) {
    assert.match(validate({ pages: [home, { ...menu, stateLabel }] }), /stateLabel/);
  }
  const chained = { ...menu, id: 'hata', variantOf: menu.id };
  assert.match(validate({ pages: [chained, home, menu] }), /variantOf/);
  assert.match(validate({ pages: [{ ...home, variantOf: menu.id }, menu] }), /variantOf/);
});

const design = [
  { text: 'Gezinme bağlantısı', tag: 'a', tv: 'nav' },
  { text: 'Başlık metni', tag: 'h1', tv: 'hero' },
  { text: 'Genel duyuru', tag: 'p' },
  { text: 'Mevcut açıklama', tag: 'p', tv: 'hero' },
];
const application = [{ text: 'Mevcut açıklama', tag: 'p' }];
const missingFor = (indices) => indices.map((i) => ({
  text: design[i].text, tag: design[i].tag, target: design[i].tv || null,
}));

test('eksik metinler kısmi onay hedeflerine göre filtrelenir, etiketsiz metinler denetlenir', () => {
  assert.deepEqual(missingTexts(design, application), missingFor([0, 1, 2]));
  assert.deepEqual(missingTexts(design, application, { approvedTargets: ['hero'] }), missingFor([1, 2]));
  assert.deepEqual(missingTexts(design, application, { approvedTargets: new Set(['nav']) }), missingFor([0, 2]));
  assert.deepEqual(missingTexts(design, application, { approvedTargets: [] }), missingFor([2]));
  const duplicate = [design[0], { ...design[0], tv: 'hero' }];
  assert.deepEqual(missingTexts(duplicate, [], { approvedTargets: ['hero'] }), [{ ...missingFor([0])[0], target: 'hero' }]);
});

const styles = { colors: [{ hex: '#f5f2eb', count: 2, roles: ['text'] }], fonts: [] };

test('sadakat son onaylanan sürümün kısmi kapsamını korur ve tam onayda bütün metinleri denetler', async (t) => {
  const { call } = await setup(t, async (opts) => ({
    png: Buffer.from('PNG'), width: opts.width, height: opts.height,
    elements: opts.url.startsWith('http://localhost:5173/') ? application : design,
    styles,
  }));
  const items = ['nav', 'hero'].map((id) => ({
    id, kind: 'component', title: id, text: id, files: [id + '.html'],
  }));
  const endpoint = '/api/sessions/s11-fidelity';
  const plan = {
    session_id: 's11-fidelity', summary: 'Stüdyo', items, preview_url: 'http://localhost:5173/',
    prototype: { pages: [home, menu] },
  };
  const initial = await call('POST', '/api/plan', plan, AGENT);
  assert.equal(initial.status, 200, initial.text);
  const hero = initial.json.decisions.find((d) => d.targetId === 'hero');
  const partial = await call('POST', endpoint + '/approve', { expectedRevision: initial.json.revision, parts: [hero.id] });
  assert.equal(partial.status, 200, partial.text);
  const fidelity = () => waitForView(call, endpoint + '/fidelity', (view) => view.pages[0].missing !== null);
  const first = await fidelity();
  assert.deepEqual(first.pages[0].missing, missingFor([1, 2]));
  assert.deepEqual(first.pages[0].shot.styles, styles);
  assert.deepEqual(first.pages[0].app.styles, styles);
  assert.equal(first.pages[1].variantOf, home.id);
  assert.equal(first.pages[1].stateLabel, 'Açık menü');

  const next = await call('POST', '/api/plan', { ...plan, items: [items[0]], summary: 'Yeni plan' }, AGENT);
  assert.equal(next.status, 200, next.text);
  const pending = await fidelity();
  assert.equal(pending.revision, first.revision);
  assert.deepEqual(pending.pages[0].missing, missingFor([1, 2]), 'geri çekilen karar son onay kapsamında kalır');

  const full = await call('POST', endpoint + '/approve', { expectedRevision: next.json.revision });
  assert.equal(full.status, 200, full.text);
  assert.deepEqual((await fidelity()).pages[0].missing, missingFor([0, 1, 2]));
});

test('demo üç ana sayfa, açık menü varyantı ve ortak stiller sunar', async (t) => {
  const { app, dir, port, call } = await setup(t, async (opts) => ({
    png: Buffer.from('PNG'), width: opts.width, height: opts.height,
  }));
  const project = fs.mkdtempSync(path.join(dir, 'proje-'));
  const demo = await createDemoSession(app, port, project);
  assert.equal(demo.sessionId, 'demo-studio');
  const endpoint = '/api/sessions/' + demo.sessionId;
  const session = await call('GET', endpoint);
  assert.equal(session.json.phase, 'awaiting_approval');
  assert.equal(session.json.decisions.length, 5);
  const view = await waitForView(call, endpoint + '/prototype', (v) => v.pages.every((page) => page.shot));
  assert.deepEqual(view.pages.map((page) => page.id), ['ana-sayfa', 'projeler', 'iletisim', 'ana-sayfa-menu']);
  assert.deepEqual(view.pages.filter((page) => page.variantOf).map(({ id, variantOf, stateLabel }) => ({
    id, variantOf, stateLabel,
  })), [{ id: 'ana-sayfa-menu', variantOf: 'ana-sayfa', stateLabel: 'Menü açık' }]);
  const files = ['index.html', 'projeler.html', 'iletisim.html', 'ana-sayfa-menu.html'];
  const targets = [['hero', 'cta', 'ozellikler'], ['projeler-liste'], ['iletisim-form'], ['hero', 'cta', 'ozellikler']];
  const version = versionDir(dir, demo.sessionId, view.hash);
  const css = fs.readFileSync(path.join(project, 'prototype.css'), 'utf8');
  assert.match(css, /@media/);
  assert.equal(fs.readFileSync(path.join(version, CSS_FILE), 'utf8'), css);
  for (const [i, page] of view.pages.entries()) {
    const prototypeHtml = fs.readFileSync(path.join(version, page.id + '.html'), 'utf8');
    const appHtml = fs.readFileSync(path.join(project, files[i]), 'utf8');
    for (const target of ['nav', 'footer', ...targets[i]]) {
      assert.ok(prototypeHtml.includes('data-tuval="' + target + '"'));
      assert.ok(appHtml.includes('data-tuval="' + target + '"'));
    }
  }
  assert.match(fs.readFileSync(path.join(project, files[3]), 'utf8'), /<details class="mobile-menu" open>/);
});

test('gerçek yakalama hesaplanan renkleri ve yazı tiplerini özetler', { skip: !browserPath(), timeout: 35000 }, async (t) => {
  const { call } = await setup(t);
  const sizes = Array.from({ length: 8 }, (_, i) =>
    `<p style="font-size:${16 + i}px;font-weight:${100 * (i + 1)}">Metin</p>`).join('');
  const otherFonts = Array.from({ length: 8 }, (_, i) =>
    `<p style="font-family: Family${i}; color: rgb(${i + 40}, 1, 2)">Örnek</p>`).join('');
  const plan = await call('POST', '/api/plan', {
    session_id: 's11-styles', summary: 'Renk ve tipografi',
    items: [{ id: 'hero', kind: 'component', title: 'Başlık', text: 'Metin' }],
    prototype: {
      css: 'html { background: #e0d0c0 } body { color: #123456; font-family: "Test, Family", sans-serif; } ' +
        'h1 { background: rgba(1,2,3,0); border: 2px solid #123456; }',
      pages: [{ ...home, html: '<h1>Başlık</h1>' + sizes + otherFonts }],
    },
  }, AGENT);
  assert.equal(plan.status, 200, plan.text);
  const view = await waitForView(call, '/api/sessions/s11-styles/prototype', (v) => v.pages[0].shot, 25000);
  const { colors, fonts } = view.pages[0].shot.styles;
  assert.equal(colors.length, 10);
  assert.equal(fonts.length, 6);
  assert.equal(colors[0].hex, '#123456');
  assert.deepEqual(colors[0].roles, ['text', 'border']);
  assert.ok(colors.some((color) => color.hex === '#e0d0c0' && color.roles.includes('bg')));
  assert.ok(colors.every((color, i) => /^#[0-9a-f]{6}$/.test(color.hex) && color.hex !== '#010203' &&
    (!i || colors[i - 1].count >= color.count)));
  assert.equal(fonts[0].family, 'Test, Family');
  assert.equal(new Set(fonts[0].sizes).size, 6);
  assert.equal(new Set(fonts[0].weights).size, 4);
  assert.ok(fonts[0].sizes.every(Number.isFinite));
  assert.ok(fonts[0].weights.every(Number.isFinite));
});
