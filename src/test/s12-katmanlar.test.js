'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { request } = require('../common');
const { waitForApproval } = require('../plan-core');
const { createApp } = require('../server');
const { LIMITS, validate, applyHtmlPatch, applyHtmlPatchDetailed, composePrototype, versionDir, loadLayerState, saveLayerState } = require('../prototip');

const AGENT = 's12-test-agent';
const UI = 's12-test-ui';
const SID = 'mamatlar-bahce';
const ENDPOINT = '/api/sessions/' + SID;
const nav = '<nav data-tuval="nav"><a href="/">Mamatlar Bahçe</a></nav>';
const products = '<section data-tuval="urunler"><div><p>Bahçeden ürünler</p></div></section>';
const base = {
  css: 'body { color: #23341e; }',
  pages: [
    { id: 'ana', title: 'Mamatlar Bahçe', path: '/', html: nav + products },
    { id: 'urunler', title: 'Ürünler', path: '/urunler.html', html: nav + products },
    { id: 'ana-menu', title: 'Menü açık', variantOf: 'ana', stateLabel: 'Mobil menü açık', html: nav + '<details open>Menü</details>' },
  ],
};
const palette = {
  id: 'renk-paleti', label: 'Renk paleti', css: ':root { --bahce-rengi: #647a4c; } .urun-karti { border-radius: 0; }',
  patches: [{ target: 'nav', op: 'addClass', className: 'bahce-paleti' }],
};
const cards = {
  id: 'urun-kartlari', label: 'Ürün kartları', css: '.urun-karti { border-radius: 12px; }',
  requires: ['renk-paleti'],
  patches: [{ target: 'urunler', op: 'replaceInner', html: '<article class="urun-karti" data-tuval="zeytinyagi">Soğuk sıkım zeytinyağı</article>' }],
};
const branches = {
  id: 'zeytin-dallari', label: 'Zeytin dalları', css: '.zeytin-dali { color: #405433; }',
  patches: [{ target: 'nav', op: 'append', html: '<span class="zeytin-dali">Zeytin dalı</span>' }],
};
const items = [{ id: 'nav', kind: 'component', title: 'Gezinme', text: 'Mamatlar Bahçe ana bağlantısı her sayfada üstte.' }];

test('katman şeması ve kaynak bayt sınırları doğrulanır', () => {
  assert.equal(validate({ ...base, layers: [palette, cards, branches] }), null);
  const invalid = [
    { id: 'CON' }, { label: ' \t ' }, { label: 'x'.repeat(81) }, { description: 'x'.repeat(241) },
    { enabled: null }, { locked: 1 }, { sourceRevision: 0 }, { sourceRevision: 1.5 }, { noteId: 'x'.repeat(65) },
    { requires: [palette.id] }, { requires: ['a b'] }, { css: 'ğ'.repeat(LIMITS.layerCssBytes / 2 + 1) },
    { css: '', patches: [] }, { patches: Array(25).fill(palette.patches[0]) },
    { patches: [{ target: 'a b', op: 'append', html: '' }] },
    { patches: [{ target: 'nav', page: '../a', op: 'append', html: '' }] },
    { patches: [{ target: 'nav', op: 'replaceInner' }] },
    { patches: [{ target: 'nav', op: 'append', html: 'ş'.repeat(LIMITS.patchHtmlBytes / 2 + 1) }] },
    { patches: [{ target: 'nav', op: 'removeClass', className: 'a b' }] },
    { patches: [{ target: 'nav', op: 'replaceOuter', html: '' }] },
  ];
  for (const fields of invalid) assert.ok(validate({ ...base, layers: [{ ...palette, ...fields }] }), Object.keys(fields).join(', '));
  assert.match(validate({ ...base, layers: [cards, cards] }), /tekrarlanıyor/);
  assert.match(validate({ ...base, layers: Array(25).fill(cards) }), /24/);
  const almostFull = {
    pages: Array.from({ length: 7 }, (_, i) => ({ id: 's-' + i, title: 'S', html: 'x'.repeat(LIMITS.pageBytes) })),
    css: 'x'.repeat(LIMITS.totalBytes - 7 * LIMITS.pageBytes),
  };
  assert.equal(validate(almostFull), null);
  assert.match(validate({ ...almostFull, layers: [palette] }), /toplam/);
});

test('HTML yamaları doğru nitelikleri bulur ve iç içe aynı etiketleri işler', () => {
  const untouched = '<!-- <div data-tuval="nav">yorum</div> --><script>const text = \'<div data-tuval="nav">betik</div>\';</script>';
  const structure = '<DIV title="> data-tuval=\'nav\'" data-tuval=\'nav\'><div><div data-tuval=nav>İç</div></div></DIV>' +
    '<div title="data-tuval=\'nav\'">Başka</div>';
  const html = untouched + structure;
  const patch = (op, other) => applyHtmlPatch(html, { target: 'nav', op, ...other });
  assert.equal(patch('append', { html: 'SON' }), untouched + structure.replace('İç</div></div></DIV>', 'İçSON</div></div>SON</DIV>'));
  assert.equal(patch('prepend', { html: 'İLK' }), untouched + structure.replace("data-tuval='nav'><div>", "data-tuval='nav'>İLK<div>").replace('=nav>İç', '=nav>İLKİç'));
  assert.equal(patch('replaceInner', { html: '<p>Yeni</p>' }), untouched + '<DIV title="> data-tuval=\'nav\'" data-tuval=\'nav\'><p>Yeni</p></DIV><div title="data-tuval=\'nav\'">Başka</div>');
  assert.equal(patch('addClass', { className: 'test' }), untouched + structure.replace("data-tuval='nav'>", "data-tuval='nav' class=\"test\">").replace('=nav>İç', '=nav class="test">İç'));
  const img = '<img data-tuval="nav" class=\'bir iki bir\' src="x">';
  assert.equal(applyHtmlPatch(img, { target: 'nav', op: 'removeClass', className: 'bir' }), '<img data-tuval="nav" class=\'iki\' src="x">');
  assert.equal(applyHtmlPatch(img, { target: 'nav', op: 'append', html: 'SON' }), img);
  assert.equal(applyHtmlPatch(html, { target: 'yok', op: 'replaceInner', html: 'SON' }), html);
});

test('bileşim deterministiktir, kilit CSS sırasını ve aynı sayfadaki replaceInner hedefini korur', () => {
  const locked = { ...cards, locked: true };
  const proposal = {
    id: 'oneri', label: 'Öneri', css: '@media (min-width: 20px) { .other, .urun-karti { BORDER-RADIUS: 0 } }',
    patches: [{ target: 'urunler', op: 'replaceInner', html: '<p>Mevsim meyvesi</p>' }],
  };
  const scoped = {
    id: 'sayfali', label: 'Sayfalı', css: '.baska { color: red }',
    patches: [{ page: 'urunler', target: 'urunler', op: 'replaceInner', html: 'Silinmemeli' }],
  };
  const disabled = { ...palette, enabled: false, patches: [{ target: 'nav', op: 'append', html: '<i data-tuval="ikon"></i>' }] };
  const dependent = {
    id: 'detay', label: 'Detay', requires: ['renk-paleti', 'olmayan'],
    patches: [{ target: 'ikon', op: 'addClass', className: 'yeni' }],
  };
  const implicit = { ...dependent, id: 'ortuk', requires: [] };
  const sameVar = { id: 'degisken', label: 'Değişken', css: '.card { --bahce-rengi: #888 }' };
  const input = structuredClone(base);
  const layers = [locked, proposal, disabled, dependent, scoped, implicit, sameVar];
  const out = composePrototype(input, layers);
  assert.deepEqual(out, composePrototype(input, layers));
  assert.deepEqual(input, base);
  assert.deepEqual(out.layerCss.map((l) => l.id), ['oneri', 'sayfali', 'degisken', 'urun-kartlari']);
  assert.match(out.pages[1].html, /Soğuk sıkım zeytinyağı/);
  assert.doesNotMatch(out.pages[1].html, /Mevsim meyvesi|Silinmemeli/);
  assert.deepEqual(out.analysis.conflicts, [
    { a: 'urun-kartlari', b: 'oneri', scope: '*:urunler', kind: 'dom_replace', lockedConflict: true },
    { a: 'urun-kartlari', b: 'oneri', scope: '.urun-karti:border-radius', kind: 'css_overlap', lockedConflict: true },
    { a: 'urun-kartlari', b: 'sayfali', scope: '*:urunler', kind: 'dom_replace', lockedConflict: true },
    { a: 'oneri', b: 'sayfali', scope: '*:urunler', kind: 'dom_replace', lockedConflict: false },
  ]);
  assert.deepEqual(out.analysis.dependencies, [
    { layerId: 'urun-kartlari', dependsOn: 'renk-paleti', reason: 'disabled' },
    { layerId: 'detay', dependsOn: 'renk-paleti', reason: 'disabled' },
    { layerId: 'detay', dependsOn: 'olmayan', reason: 'missing' },
    { layerId: 'ortuk', dependsOn: 'renk-paleti', reason: 'disabled' },
  ]);
  assert.equal(composePrototype(base, [palette, sameVar]).analysis.conflicts[0].scope, '--bahce-rengi');
  const pageOnly = composePrototype(base, [scoped]);
  assert.match(pageOnly.pages[1].html, /Silinmemeli/);
  assert.equal(pageOnly.pages[0].html, base.pages[0].html);
  assert.notEqual(composePrototype(base, [cards]).summary.hash, composePrototype(base, [locked]).summary.hash);
  const manyTargets = { pages: [{ id: 'a', title: 'a', html: '<p data-tuval="a"></p>'.repeat(100) }] };
  assert.throws(() => composePrototype(manyTargets, [{ id: 'a', patches: [{ target: 'a', op: 'append', html: 'x'.repeat(LIMITS.patchHtmlBytes) }] }]), /boyut sınırı/);
});

test('CSS özellik aileleri örtüşür ve kilitsiz !important diğer örtüşmelerden önce bildirilir', () => {
  const locked = { id: 'kilitli', locked: true, css: '.kart { color: black; background: white; --background-color: white }' };
  const proposal = { id: 'oneri', css: '.kart { color: red; BACKGROUND-COLOR: tan ! IMPORTANT }' };
  const overlap = { a: locked.id, b: proposal.id, scope: '.kart:background', kind: 'css_important_override', lockedConflict: true };
  assert.deepEqual(composePrototype(base, [locked, proposal]).analysis.conflicts, [overlap]);
  assert.deepEqual(composePrototype(base, [proposal, locked]).analysis.conflicts, [{ ...overlap, a: proposal.id, b: locked.id }]);
  const plain = { ...proposal, css: '.kart { background-color: tan }' };
  assert.deepEqual(composePrototype(base, [locked, plain]).analysis.conflicts, [{ ...overlap, kind: 'css_overlap' }]);
  const importantLock = { ...locked, css: '.kart { background: white !important }' };
  const importantProposal = { ...proposal, css: '.kart { background-color: tan !important }' };
  assert.deepEqual(composePrototype(base, [importantLock, importantProposal]).analysis.conflicts, [{ ...overlap, kind: 'css_overlap' }]);
  const mixed = { ...locked, css: '.kart { background-image: none !important; background-color: white }' };
  assert.deepEqual(composePrototype(base, [mixed, importantProposal]).analysis.conflicts, [overlap]);
  assert.deepEqual(composePrototype(base, [locked, { ...plain, css: '.kart { --background: tan }' }]).analysis.conflicts, []);
});

test('replaceInner yalnız kilitli alt hedef içeren eşleşmeyi engeller', () => {
  const html = '<main data-tuval="govde"><section><p data-tuval="urun">Zeytin</p></section></main>' +
    '<main data-tuval="govde"><p>Eski içerik</p></main>';
  const patch = { op: 'replaceInner', target: 'govde', html: '<p>Yeni içerik</p>' };
  const details = applyHtmlPatchDetailed(html, patch, Infinity, { protectTargets: new Set(['urun']) });
  assert.deepEqual(details, { html: html.replace('Eski içerik', 'Yeni içerik'), applied: 1, blockedLocked: ['urun'] });
  const locked = { id: 'kilit', locked: true, patches: [{ target: 'urun', page: 'ana', op: 'append', html: ' · Erken hasat' }] };
  const out = composePrototype({ pages: [{ ...base.pages[0], html }, { ...base.pages[1], html }] }, [
    { id: 'oneri', patches: [patch] }, locked,
  ]);
  assert.deepEqual(out.analysis.conflicts, [{ a: 'kilit', b: 'oneri', scope: '*:govde', kind: 'dom_ancestor_lock', lockedConflict: true }]);
  assert.deepEqual(out.analysis.lockWarnings, []);
  assert.match(out.pages[0].html, /Zeytin · Erken hasat/);
  assert.match(out.pages[0].html, /Yeni içerik/);
  assert.doesNotMatch(out.pages[1].html, /Zeytin|Eski içerik/);
});

test('ters sınıf yamalarında kilit korunur ve bulunamayan hedef tek kez bildirilir', () => {
  const input = { pages: [{ ...base.pages[0], html: '<p data-tuval="urun:kart" class="vurgulu">Zeytin</p>' }, base.pages[1]] };
  const add = { target: 'urun:kart', page: 'ana', op: 'addClass', className: 'vurgulu' };
  const remove = { ...add, page: undefined, op: 'removeClass' };
  const missing = { ...add, page: 'urunler' };
  const lock = { id: 'kilit', locked: true, patches: [add, missing, missing] };
  assert.equal(applyHtmlPatchDetailed(input.pages[0].html, add).applied, 1);
  const out = composePrototype(input, [lock, { id: 'oneri', patches: [remove] }]);
  assert.equal(out.pages[0].html, input.pages[0].html);
  assert.ok(out.analysis.conflicts.some((conflict) =>
    conflict.kind === 'dom_class_conflict' && conflict.lockedConflict && conflict.scope === 'ana:urun:kart:vurgulu'));
  assert.deepEqual(out.analysis.lockWarnings, [{ layerId: 'kilit', target: 'urun:kart', page: 'urunler', reason: 'target_missing' }]);
  assert.deepEqual(composePrototype(input, [lock, { id: 'baska', patches: [{ ...remove, page: 'ana-menu' }] }]).analysis.conflicts, []);
});

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-s12-'));
  const captures = [];
  let app, url;
  t.after(async () => { await app?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const start = async () => {
    app = createApp({
      dataDir: dir, token: AGENT, uiToken: UI,
      previewCapture: async (o) => {
        captures.push(o);
        return { png: Buffer.from('PNG'), width: o.width, height: o.height };
      },
    });
    url = 'http://127.0.0.1:' + await app.listen(0);
  };
  await start();
  const call = (method, endpoint, body, token = UI) => request(method, endpoint, body, { baseUrl: url, token, timeoutMs: 5000 });
  return {
    dir, captures, call, url: () => url, setupUrl: () => app.getSetupUrl(),
    restart: async () => { await app.close(); await start(); },
    submit: (prototype) => call('POST', '/api/plan', { session_id: SID, summary: 'Mamatlar Bahçe', items, prototype }, AGENT),
    session: async () => (await call('GET', ENDPOINT)).json,
    change: (action, fields) => call('POST', ENDPOINT + '/layers', { action, ...fields }),
  };
}
async function waitForCapture(call, hash) {
  for (let i = 0; i < 80; i++) {
    // Poll state; a GET to /prototype would schedule its own capture.
    const r = await call('GET', '/api/state');
    if (r.json.events.some((event) => event.type === 'prototype_captured' && event.version === hash.slice(0, 12))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('Katman değişikliği kendiliğinden yakalanmadı: ' + hash);
}
function previewStatus(url, headers) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
}

test('Mamatlar Bahçe: v1 → v2 → v3, ortak gezinme, kalıcı kilitler, sıfır ajan turuyla aç/kapa ve onay teslimi', async (t) => {
  const { dir, captures, call, submit, session, change, restart, url, setupUrl } = await setup(t);
  const v1 = await submit({ ...base, layerCss: [{ id: 'dahil-edilmez', css: 'body { display: none; }' }] });
  assert.equal(v1.status, 200, v1.text);
  const firstHash = (await session()).prototype.hash;
  assert.equal(fs.existsSync(path.join(versionDir(dir, SID, firstHash), 'katman-dahil-edilmez.css')), false);
  const v2 = await submit({ ...base, layers: [palette, cards] });
  assert.equal(v2.json.revision, v1.json.revision + 1, v2.text);
  const secondHash = (await session()).prototype.hash;
  const v3 = await submit({ ...base, css: 'body { display: none; }', layers: [branches] });
  assert.equal(v3.json.revision, v2.json.revision + 1, v3.text);
  const thirdHash = (await session()).prototype.hash;
  assert.equal((await submit({ ...base, layers: [branches] })).json.duplicate, true);
  assert.equal((await change('lock', { id: cards.id, locked: true })).status, 200);
  assert.equal((await change('lock', { id: branches.id, locked: true })).status, 200);
  const previous = await session();
  assert.deepEqual(previous.layers.map((l) => l.sourceRevision), [1, 1, 2]);
  assert.deepEqual(previous.conflicts, [
    { a: palette.id, b: cards.id, scope: '.urun-karti:border-radius', kind: 'css_overlap', lockedConflict: true },
  ]);
  assert.equal((await call('POST', ENDPOINT + '/approve', { expectedRevision: previous.revision })).status, 200);
  assert.equal((await call('GET', ENDPOINT + '/gate')).json.open, true);

  await restart();
  const planCount = async () => (await call('GET', '/api/state')).json.events.filter((e) => e.type === 'plan_submitted').length;
  const beforeCount = await planCount();
  assert.equal((await call('POST', ENDPOINT + '/layers', { action: 'toggle', id: palette.id, enabled: false }, AGENT)).status, 403);
  const bootstrap = await fetch(setupUrl());
  const uiKey = (await bootstrap.text()).match(/sessionStorage\.setItem\('tuval_ui',"([0-9a-f]{64})"\)/)[1];
  const headers = { origin: url(), 'content-type': 'application/json' };
  const body = JSON.stringify({ action: 'toggle', id: palette.id, enabled: false, expectedRevision: previous.revision });
  const browserToggle = (authorization) => fetch(url() + ENDPOINT + '/layers', { method: 'POST', headers: { ...headers, ...authorization }, body });
  assert.equal((await browserToggle({ cookie: bootstrap.headers.get('set-cookie').split(';')[0] })).status, 401);
  const response = await browserToggle({ 'x-tuval-ui': uiKey });
  assert.equal(response.status, 200);
  const toggled = await response.json();
  assert.equal(toggled.revision, previous.revision + 1);
  assert.deepEqual(toggled.conflicts, []);
  assert.deepEqual(toggled.dependencies, [{ layerId: cards.id, dependsOn: palette.id, reason: 'disabled' }]);
  assert.equal(await planCount(), beforeCount, 'layer update does not request another plan from the agent');
  assert.equal((await call('GET', ENDPOINT + '/gate')).json.open, false);
  assert.equal((await session()).phase, 'awaiting_approval');
  assert.equal((await session()).approvedPrototype.hash, previous.prototype.hash);
  const { hash } = toggled.prototype;
  assert.notEqual(hash, previous.prototype.hash);
  await waitForCapture(call, hash);
  const capture = captures.find((o) => o.url.includes('/' + hash + '/'));
  assert.ok(capture);
  const privateUrl = new URL('/katman-durum.json', capture.url);
  assert.equal(await previewStatus(privateUrl, { [capture.auth.header]: capture.auth.key }), 404);
  const current = versionDir(dir, SID, hash);
  assert.equal(fs.readFileSync(path.join(current, 'tuval-ortak.css'), 'utf8'), base.css);
  assert.equal(fs.existsSync(path.join(current, 'katman-renk-paleti.css')), false);
  assert.match(fs.readFileSync(path.join(current, 'katman-urun-kartlari.css'), 'utf8'), /border-radius/);
  for (const pg of base.pages) {
    const html = fs.readFileSync(path.join(current, pg.id + '.html'), 'utf8');
    assert.match(html, /Zeytin dalı/);
    assert.doesNotMatch(html, /bahce-paleti|katman-renk-paleti/);
    assert.match(html, /tuval-ortak\.css.*katman-urun-kartlari\.css.*katman-zeytin-dallari\.css/);
    if (!pg.variantOf) assert.match(html, /Soğuk sıkım zeytinyağı/);
  }
  const view = (await call('GET', ENDPOINT + '/prototype')).json;
  assert.deepEqual(view.layers, toggled.layers);
  assert.deepEqual(view.dependencies, toggled.dependencies);
  assert.ok([firstHash, secondHash, thirdHash].every((v) => view.versions.some((x) => x.hash === v)));
  assert.equal(view.pages[2].variantOf, 'ana');
  assert.equal(view.pages[2].stateLabel, 'Mobil menü açık');
  const historical = (await call('GET', ENDPOINT + '/prototype?v=' + thirdHash)).json;
  assert.equal(historical.layers.find((l) => l.id === cards.id).locked, false);
  assert.equal(historical.layers.find((l) => l.id === palette.id).enabled, true);
  const historicalHtml = fs.readFileSync(path.join(versionDir(dir, SID, thirdHash), 'ana.html'), 'utf8');
  assert.match(historicalHtml, /href="katman-urun-kartlari\.css" data-tuval-layer="urun-kartlari">/);
  const denied = await change('toggle', { id: cards.id, enabled: false });
  assert.equal(denied.status, 409);
  assert.equal(denied.json.error, 'Kilitli katman kapatılamaz; önce kilidi aç.');
  assert.equal((await change('remove', { id: cards.id })).status, 409);
  assert.equal((await change('toggle', { id: palette.id, enabled: true, expectedRevision: previous.revision })).status, 409);

  const active = [cards.id, branches.id], disabled = [palette.id], locked = [...active];
  const revised = await call('POST', ENDPOINT + '/revise', { expectedRevision: toggled.revision, note: 'Zeytin dalı kalsın.' });
  assert.deepEqual(revised.json.lockedLayers, locked);
  assert.deepEqual(revised.json.activeLayers, active);
  assert.deepEqual(revised.json.disabledLayers, disabled);
  const revisionDelivery = await waitForApproval({ session: SID, url: url(), token: AGENT, waitMs: 1000 });
  assert.equal(revisionDelivery.revise, true);
  assert.deepEqual(revisionDelivery.lockedLayers, locked);
  assert.deepEqual(revisionDelivery.activeLayers, active);
  assert.deepEqual(revisionDelivery.disabledLayers, disabled);
  assert.match(revisionDelivery.text, /Kilitli katmanlar: urun-kartlari, zeytin-dallari/);

  assert.equal((await call('POST', ENDPOINT + '/approve', { expectedRevision: toggled.revision })).status, 200);
  const approval = await waitForApproval({ session: SID, url: url(), token: AGENT, waitMs: 1000 });
  assert.equal(approval.status, 'approved');
  assert.deepEqual(approval.layers, { active, disabled, locked });
  assert.match(approval.text, /Kapalı katmanlar: renk-paleti\. Bu katmanları koda ekleme/);
  assert.match(approval.text, /Etkin katmanlar: urun-kartlari, zeytin-dallari/);
  const disk = fs.readFileSync(path.join(dir, 'model.json'), 'utf8');
  assert.doesNotMatch(disk, /border-radius:\s*\d|Soğuk sıkım zeytinyağı/);
  assert.doesNotMatch(JSON.stringify(await session()), /border-radius:\s*\d|Soğuk sıkım zeytinyağı/);
  const replay = await call('POST', '/api/wait', { session_id: SID }, AGENT);
  assert.equal(replay.json.redelivered, true);
  assert.deepEqual(replay.json.layers, approval.layers);
  assert.equal(loadLayerState(dir, SID, hash).layers.find((l) => l.id === palette.id).enabled, false);
});

test('resetBase ve klasik plan kilitli hedefi silerse 409 döner ve mevcut sürüm korunur', async (t) => {
  const { dir, call, submit, session, change } = await setup(t);
  const scopedCards = { ...cards, patches: [{ ...cards.patches[0], page: 'urunler' }] };
  assert.equal((await submit({ ...base, layers: [scopedCards, branches] })).status, 200);
  for (const id of [cards.id, branches.id]) assert.equal((await change('lock', { id, locked: true })).status, 200);
  const before = await session();
  const version = versionDir(dir, SID, before.prototype.hash);
  const storedSource = loadLayerState(dir, SID, before.prototype.hash);
  const storedHtml = fs.readFileSync(path.join(version, 'urunler.html'), 'utf8');
  assert.match(storedHtml, /href="katman-urun-kartlari\.css" data-tuval-layer="urun-kartlari" data-tuval-locked="1">/);
  const withoutTarget = base.pages.map((pg) => pg.id === 'urunler' ? { ...pg, html: nav } : pg);
  const withoutPageOrNav = base.pages.filter((pg) => pg.id !== 'urunler').map((pg) => ({ ...pg, html: pg.html.replace(nav, '') }));
  const cases = [
    [{ ...base, pages: withoutTarget, resetBase: true, layers: [] }, [
      { layerId: cards.id, label: cards.label, target: 'urunler', page: 'urunler' },
    ]],
    [{ ...base, pages: withoutPageOrNav }, [
      { layerId: cards.id, label: cards.label, target: 'urunler', page: 'urunler' },
      { layerId: branches.id, label: branches.label, target: 'nav', page: '*' },
    ]],
  ];
  for (const [input, missing] of cases) {
    const response = await submit(input);
    assert.equal(response.status, 409, response.text);
    assert.equal(response.json.code, 'LOCKED_TARGET_MISSING');
    assert.match(response.json.error, /^Kilitli katman hedefi yeni tabanda yok: “Ürün kartları”/);
    assert.deepEqual(response.json.missing, missing);
    const after = await session();
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.prototype, before.prototype);
    assert.deepEqual(after.layers, before.layers);
    assert.deepEqual(loadLayerState(dir, SID, before.prototype.hash), storedSource);
    assert.equal(fs.readFileSync(path.join(version, 'urunler.html'), 'utf8'), storedHtml);
  }
  const missingPatch = { id: 'detay', label: 'Detay', patches: [{ target: 'yok', page: 'urunler', op: 'append', html: 'Detay' }] };
  assert.equal((await submit({ ...base, layers: [missingPatch] })).status, 200);
  assert.equal((await change('lock', { id: missingPatch.id, locked: true })).status, 200);
  const warnings = [{ layerId: 'detay', target: 'yok', page: 'urunler', reason: 'target_missing' }];
  assert.deepEqual((await session()).lockWarnings, warnings);
  assert.deepEqual((await call('GET', ENDPOINT + '/prototype')).json.lockWarnings, warnings);
});

test('birleştirme ve resetBase kilitleri korur, geçici disk durumu yeniden başlatmada toparlanır', async (t) => {
  const { dir, submit, session, change, restart } = await setup(t);
  assert.equal((await submit({ ...base, layers: [palette, cards] })).status, 200);
  assert.equal((await change('lock', { id: cards.id, locked: true })).status, 200);
  assert.equal((await change('toggle', { id: palette.id, enabled: false })).status, 200);
  const lockedVersion = await session();
  const { base: storedBase, layers } = loadLayerState(dir, SID, lockedVersion.prototype.hash);
  // Simulate interruption after the sidecar rename and before model.json commits.
  saveLayerState(dir, SID, storedBase, layers.filter((l) => l.locked), 'pending', lockedVersion.prototype.hash);
  await restart();
  assert.equal((await change('reorder', { order: [cards.id, cards.id] })).status, 400);
  assert.equal((await change('reorder', { order: [cards.id, palette.id] })).status, 200);
  assert.deepEqual((await session()).layers.map((l) => l.id), [cards.id, palette.id]);
  const changedCards = { ...cards, css: '.urun-karti { display: none }' };
  const merge = await submit({ ...base, layers: [changedCards, { ...palette, enabled: true }, branches] });
  assert.equal(merge.status, 200, merge.text);
  assert.deepEqual(merge.json.lockedRejected, [cards.id]);
  assert.equal((await session()).layers.find((l) => l.id === palette.id).enabled, false);
  const reset = await change('reset');
  assert.deepEqual(reset.json.layers.map((l) => [l.id, l.enabled]), [[cards.id, true], [palette.id, false], [branches.id, false]]);
  const newBase = { ...base, css: 'body { margin: 0; }' };
  assert.equal((await submit({ ...newBase, resetBase: true, layers: [] })).status, 200);
  assert.deepEqual((await session()).layers.map((l) => l.id), [cards.id]);
  const classic = await submit(base);
  assert.equal(classic.status, 200);
  const current = await session();
  const stored = loadLayerState(dir, SID, current.prototype.hash);
  assert.equal(stored.base.css, base.css);
  assert.equal(stored.layers[0].css, cards.css);
  assert.equal((await change('lock', { id: cards.id, locked: false })).status, 200);
  assert.equal((await change('remove', { id: cards.id })).status, 200);
  assert.equal((await submit(base)).status, 200);
  assert.deepEqual((await session()).layers, []);
  assert.equal(loadLayerState(dir, SID), null);
});
