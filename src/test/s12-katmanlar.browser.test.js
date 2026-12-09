'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { createApp } = require('../server');
const { request } = require('../common');
const { browserArgs, browserPath } = require('../onizleme');

const browser = browserPath();

async function openPage(profile, cleanup) {
  const child = spawn(browser, browserArgs(profile, { cdp: 'port' }), {
    stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32',
  });
  cleanup.unshift(() => {
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    } else child.kill();
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !fs.existsSync(portFile) && child.exitCode === null; i++) await wait(100);
  assert.ok(fs.existsSync(portFile), 'Chromium hata ayıklama portunu açamadı');
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const target = await (await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  cleanup.unshift(() => socket.close());

  let seq = 0;
  const pending = new Map(), errors = [], posts = [];
  socket.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Network.requestWillBeSent' && msg.params.request.method === 'POST') {
      const { url, postData } = msg.params.request;
      posts.push({ path: new URL(url).pathname, body: JSON.parse(postData || 'null') });
    }
    pending.get(msg.id)?.(msg);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP zaman aşımı: ' + method)); }, 15000);
      pending.set(id, msg => {
        pending.delete(id);
        clearTimeout(timer);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function read(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async function until(expression) {
    const deadline = Date.now() + 60000;
    while (!await read(expression)) {
      if (errors.length || Date.now() > deadline) assert.fail('Beklenen: ' + expression + '\n' + errors.join('\n'));
      await wait(100);
    }
  }
  async function click(selector) {
    const point = await read(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)});
      b.scrollIntoView({block:'center', inline:'nearest'});
      const r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!b.contains(document.elementFromPoint(x,y))) throw Error('Tıklanamadı: ' + b.outerHTML.slice(0,120));
      return {x,y};
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
  return { send, read, until, click, errors, posts };
}

const sid = 'mamatlar-bahce', endpoint = '/api/sessions/' + sid;
const agent = 'TEST-ONLY-s12-agent', ui = 'TEST-ONLY-s12-ui';
const nav = '<nav data-tuval="nav"><strong>Mamatlar Bahçe</strong> · Ana sayfa · Ürünler · İletişim</nav>';
const footer = '<footer data-tuval="footer">Mamatlar Bahçe · İletişim</footer>';
function page(id, title, pathname, content) {
  return { id, title, path: pathname, html: nav + '<main>' + content + '</main>' + footer };
}
const base = {
  css: 'body{margin:0;background:#f4f6e8;color:#233420;font:18px system-ui}nav,main,footer{padding:24px}.kart{width:180px}',
  pages: [
    page('ana-sayfa', 'Ana sayfa', '/index.html', '<h1>Bahçeden sofraya</h1>'),
    page('urunler', 'Ürünler', '/urunler.html', '<h1>Ürünler</h1><section data-tuval="kartlar"><article class="kart">Zeytin</article></section>'),
    page('iletisim', 'İletişim', '/iletisim.html', '<h1>Bize ulaşın</h1>'),
    { ...page('ana-sayfa-sepet', 'Alışveriş sepeti', '/index.html', '<h1>Sepetiniz</h1><p>1 şişe zeytinyağı</p>'),
      variantOf: 'ana-sayfa', stateLabel: 'Sepet açık' },
  ],
};
const palette = {
  id: 'renk-paleti', label: 'Sıcak renk paleti', sourceRevision: 2,
  css: 'body{background:#ffcf99}nav{color:#883c16}',
};
const cards = {
  id: 'urun-kartlari', label: 'Geniş ürün kartları', sourceRevision: 2,
  css: '.kart{width:480px;padding:24px;background:white}',
  patches: [{ target: 'kartlar', page: 'urunler', op: 'replaceInner', html: '<article class="kart" data-tuval="urun-karti">Erken hasat zeytinyağı</article>' }],
};
const branches = {
  id: 'zeytin-dallari', label: 'Ortak navbar zeytin dalları', sourceRevision: 3,
  patches: [{ target: 'nav', op: 'append', html: '<span class="zeytin-dal">Zeytin Dalı</span>' }],
};

test('Mamatlar Bahçe · kilitli katmanlar, canlı PNG ve Artboard, çakışma ve bağımlılık (gerçek Chromium)',
  { skip: !browser, timeout: 240000 }, async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-s12-browser-'));
    const app = createApp({ dataDir: path.join(scratch, 'data'), token: agent, uiToken: ui });
    const cleanup = [];
    try {
      const baseUrl = 'http://127.0.0.1:' + await app.listen(0);
      async function api(method, url, body, token = ui) {
        const response = await request(method, url, body, { baseUrl, token, timeoutMs: 10000 });
        assert.equal(response.status, 200, response.text);
        return response.json;
      }
      const submit = prototype => api('POST', '/api/plan', { session_id: sid, summary: 'Mamatlar Bahçe', cwd: scratch, prototype,
        items: [{ id: 'nav', kind: 'component', title: 'Ortak gezinme', text: 'Bahçe bağlantıları her sayfada üstte.' }] }, agent);
      await submit(base);
      const { send, read, until, click, errors, posts } = await openPage(path.join(scratch, 'browser'), cleanup);
      await send('Runtime.enable');
      await send('Network.enable', { maxPostDataSize: 65536 });
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url: app.getSetupUrl() });
      const mainReady = "!$('design-stage').hidden && !$('design-stage').classList.contains('is-loading') && $('design-image').complete && $('design-image').naturalWidth === 1440";
      await until("typeof view !== 'undefined' && view === 'design' && " + mainReady);
      assert.equal(await read("$('layers-panel').hidden && $('design-layers-btn').hidden"), true);

      await submit({ ...base, layers: [palette, cards] });
      await submit({ ...base, layers: [branches] });
      await until("!!$('layers-panel').getClientRects().length && $('layers-count').textContent === '3/3 açık'");
      assert.deepEqual(await read("[...document.querySelectorAll('.layer-row strong')].map(n => n.textContent)"),
        [palette.label, cards.label, branches.label]);
      assert.equal(await read("$('design-layers-btn').textContent"), 'Katmanlar 3/3');
      assert.equal(await read("$('layers-warnings').hidden"), true);
      await click('#design-layers-btn');
      await until("document.activeElement === $('layers-panel')");

      const row = id => '.layer-row[data-layer="' + id + '"]';
      for (const { id } of [cards, branches]) {
        await click(row(id) + ' .layer-lock');
        await until("!busy && document.querySelector('" + row(id) + ".is-locked .layer-lock')?.getAttribute('aria-pressed') === 'true'");
        assert.equal(await read("document.querySelector('" + row(id) + " .layer-toggle').disabled && document.querySelector('" + row(id) + " .layer-remove').disabled"), true);
      }
      // Gerçekte ekranda gösterilen PNG'nin boş köşesinden arka plan rengini oku.
      function background(selector) {
        return read(`(() => {
          const image = document.querySelector(${JSON.stringify(selector)});
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.drawImage(image, 1400, 850, 1, 1, 0, 0, 1, 1);
          return Array.from(ctx.getImageData(0, 0, 1, 1).data);
        })()`);
      }
      const before = await api('GET', endpoint);
      const imageVersion = hash => "new URL($('design-image').src).searchParams.get('v') === " + JSON.stringify(hash);
      await until(mainReady + ' && ' + imageVersion(before.prototype.hash));
      assert.deepEqual(await background('#design-image'), [255, 207, 153, 255]);
      const start = posts.length;
      await click(row(palette.id) + ' .layer-toggle');
      await until("!busy && $('layers-count').textContent === '2/3 açık' && $('layers-msg').textContent.includes('model çağrısı yapılmadı')");
      const after = await api('GET', endpoint);
      assert.notEqual(after.prototype.hash, before.prototype.hash);
      await until(mainReady + ' && ' + imageVersion(after.prototype.hash));
      const baseColor = [244, 246, 232, 255];
      assert.deepEqual(await background('#design-image'), baseColor);
      assert.deepEqual(posts.slice(start), [{ path: endpoint + '/layers',
        body: { action: 'toggle', id: palette.id, enabled: false, expectedRevision: before.revision } }]);
      const { events } = await api('GET', '/api/state');
      assert.equal(events.filter(e => e.session_id === sid && e.type === 'plan_submitted').length, 3);
      assert.equal(events.filter(e => e.session_id === sid && e.type === 'design_revision_requested').length, 0);
      assert.equal(await read("$('layers-reset').disabled && $('design-layers-btn').textContent === 'Katmanlar 2/3'"), true);

      await click('#design-artboard-btn');
      function boardReady(hash) {
        return `!$('artboard-view').hidden && document.querySelectorAll('.artboard-card img').length === 3 &&
          [...document.querySelectorAll('.artboard-card img')].every(i => i.complete && i.naturalWidth === 1440 && new URL(i.src).searchParams.get('v') === ${JSON.stringify(hash)})`;
      }
      await until(boardReady(after.prototype.hash));
      async function elements(id) {
        const data = await api('GET', endpoint + '/prototype/' + id + '.elements?vp=1440x900&v=' + after.prototype.hash);
        return data.elements;
      }
      for (const id of ['ana-sayfa', 'urunler', 'iletisim']) {
        assert.deepEqual(await background('.artboard-card[data-page="' + id + '"] img'), baseColor, id);
        const els = await elements(id);
        assert.ok(els.some(e => e.tv === 'nav' && e.text === 'Zeytin Dalı'), id);
        if (id === 'urunler') assert.ok(els.some(e => e.tv === 'kartlar' && e.text === 'Erken hasat zeytinyağı' && e.w >= 480));
      }
      const home = '.artboard-card[data-page="ana-sayfa"]';
      assert.equal(await read(`document.querySelector('${home} button[data-page="ana-sayfa-sepet"]').textContent`), 'Sepet açık');
      await click(home + ' button[data-page="ana-sayfa-sepet"]');
      await until(`document.querySelector('${home} img')?.src.includes('/ana-sayfa-sepet.png') && ` + boardReady(after.prototype.hash));
      const cart = await elements('ana-sayfa-sepet');
      assert.ok(cart.some(e => e.text === 'Sepetiniz') && cart.some(e => e.tv === 'nav' && e.text === 'Zeytin Dalı'));

      const cardColor = { id: 'kart-rengi', label: 'Kart rengi önerisi', css: 'body .kart { background-color: #b73b36 !important }' };
      await submit({ ...base, layers: [cardColor] });
      const runtimeVersion = await api('GET', endpoint);
      assert.deepEqual(runtimeVersion.conflicts, []);
      const runtimeText = 'Tarayıcı doğrulaması: kilitli stil “urun-karti” (backgroundColor) başka bir katman tarafından ezildi — görseli kontrol et.';
      await until("!$('layers-warnings').hidden && $('layers-warnings').textContent.includes(" + JSON.stringify(runtimeText) + ")");
      const runtimeView = await api('GET', endpoint + '/prototype?vp=1440x900&v=' + runtimeVersion.prototype.hash);
      assert.deepEqual(runtimeView.runtimeLockWarnings, [{
        page: 'urunler', target: 'urun-karti', prop: 'backgroundColor', lockedValue: 'rgb(255, 255, 255)', actualValue: 'rgb(183, 59, 54)',
      }]);
      await until(boardReady(runtimeVersion.prototype.hash));
      const rendered = await api('GET', endpoint + '/prototype/urunler.elements?vp=1440x900&v=' + runtimeVersion.prototype.hash);
      const card = rendered.elements.find(e => e.tv === 'urun-karti');
      assert.ok(card);
      assert.deepEqual(await read(`(() => {
        const image = document.querySelector('.artboard-card[data-page="urunler"] img');
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(image, ${card.x + 5}, ${card.y + 5}, 1, 1, 0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      })()`), [183, 59, 54, 255]);
      await click(row(cardColor.id) + ' .layer-remove');
      await until("!busy && $('layers-count').textContent === '2/3 açık' && $('layers-warnings').hidden");

      // Ayrı öneri, kilitli kart genişliğiyle çakışır ve kapalı renk paletine ihtiyaç duyar.
      const offer = { id: 'hasat', label: 'Hasat önerisi', requires: [palette.id], css: '.kart{width:220px}' };
      await submit({ ...base, layers: [offer] });
      await until("!$('layers-warnings').hidden && !!$('layers-warnings').querySelector('button')");
      const warnings = await read("$('layers-warnings').textContent");
      assert.match(warnings, /“Geniş ürün kartları” ile “Hasat önerisi” aynı alanda çakışıyor \(\.kart:width\)\. Kilitli stil etkilenebilir — görseli kontrol et\./);
      assert.match(warnings, /“Hasat önerisi” katmanı kapalı olan “Sıcak renk paleti” katmanına bağlı\./);
      await click('#layers-warnings button');
      await until("!busy && $('layers-count').textContent === '4/4 açık' && !$('layers-warnings').querySelector('button')");
      const restored = await api('GET', endpoint);
      await until(boardReady(restored.prototype.hash));
      assert.deepEqual(await background(home + ' img'), [255, 207, 153, 255]);
      await click('#layers-reset');
      await until("!busy && $('layers-count').textContent === '2/4 açık' && $('layers-reset').disabled");
      assert.deepEqual((await api('GET', endpoint)).layers.filter(l => l.enabled).map(l => l.id), [cards.id, branches.id]);

      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await click('#design-layers-btn');
      await until("document.body.dataset.mtab === 'notes' && !!$('layers-panel').getClientRects().length");
      assert.equal(await read("$('layers-panel').scrollWidth <= $('layers-panel').clientWidth && $('layers-panel').getBoundingClientRect().right <= innerWidth"), true);
      assert.equal(await read("document.querySelector('#layers-list li:first-child .layer-up').disabled && document.querySelector('#layers-list li:last-child .layer-down').disabled"), true);
      await click(row(offer.id) + ' .layer-up');
      await until("!busy && $('layers-list').children[2].dataset.layer === 'hasat'");
      await click(row(offer.id) + ' .layer-remove');
      await until("!busy && $('layers-count').textContent === '2/3 açık' && $('layers-warnings').hidden");
      assert.deepEqual(errors, []);
    } finally {
      for (const fn of cleanup) fn();
      await app.close();
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
