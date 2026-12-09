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
  const pending = new Map(), errors = [];
  socket.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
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
  return { send, read, until, click, errors };
}

function gardenPage(id, title, content) {
  const html = '<nav data-tuval="nav">Mamatlar Bahçe</nav><main><h1>' + content + '</h1></main>';
  return { id, title, path: '/' + id + '.html', html };
}

test('Sprint 13 · Mamatlar Bahçe stüdyosunda sahne, odak ve mobil araçlar (gerçek Chromium)',
  { skip: !browser, timeout: 240000 }, async t => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-s13-'));
    const app = createApp({ dataDir: path.join(scratch, 'data'), token: 'TEST-ONLY-s13-agent', uiToken: 'TEST-ONLY-s13-ui' });
    const cleanup = [];
    try {
      const baseUrl = 'http://127.0.0.1:' + await app.listen(0);
      const home = gardenPage('ana-sayfa', 'Ana sayfa', 'Bahçeden sofraya');
      const response = await request('POST', '/api/plan', {
        session_id: 'mamatlar-bahce', summary: 'Mamatlar Bahçe', cwd: scratch,
        items: [{ id: 'nav', kind: 'component', title: 'Ortak gezinme', text: 'Bahçe bağlantıları üstte.' }],
        prototype: {
          css: 'body{margin:0;color:#233420;font:18px system-ui}nav,main{padding:24px}',
          pages: [home, gardenPage('urunler', 'Ürünler', 'Erken hasat zeytinyağı'),
            gardenPage('iletisim', 'İletişim', 'Bize ulaşın'),
            { ...gardenPage('ana-sayfa-sepet', 'Alışveriş sepeti', 'Sepetiniz'),
              path: home.path, variantOf: home.id, stateLabel: 'Sepet açık' }],
          layers: [
            { id: 'palet', label: 'Sıcak renk paleti', css: 'body{background:#ffcf99}' },
            { id: 'kartlar', label: 'Geniş ürün kartları', css: 'main{max-width:480px}' },
            { id: 'zeytin', label: 'Ortak navbar zeytin dalları', patches: [
              { target: 'nav', op: 'append', html: '<span>Zeytin Dalı</span>' },
            ] },
          ],
        },
      }, { baseUrl, token: app.token, timeoutMs: 10000 });
      assert.equal(response.status, 200, response.text);

      const { send, read, until, click, errors } = await openPage(path.join(scratch, 'browser'), cleanup);
      await send('Runtime.enable');
      const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width <= 600,
      });
      const ready = pixels => until(`document.body?.classList.contains('is-studio') &&
        !$('design-stage').hidden && !$('design-stage').classList.contains('is-loading') &&
        $('design-image').complete && $('design-image').naturalWidth === ${pixels} &&
        $('layers-count').textContent === '3/3 açık' && !$('design-variants').hidden`);
      const visible = selector => read(`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
      const pressed = id => read(`document.getElementById(${JSON.stringify(id)}).getAttribute('aria-pressed')`);
      async function geometry(label) {
        const metrics = await read(`(() => {
          const stage = $('design-stage').getBoundingClientRect();
          return { y: stage.top, width: stage.width, toolbar: $('studio-tools').parentElement.offsetHeight,
            actions: $('actionbar').offsetHeight, pageWidth: document.documentElement.scrollWidth, scrollY };
        })()`);
        t.diagnostic(label + ' (CSS px) ' + JSON.stringify(metrics));
        assert.equal(metrics.scrollY, 0, 'Geometri ilk görünür ekrandan ölçülmeli');
        assert.ok(metrics.y >= 0 && metrics.width > 0);
        return metrics;
      }

      await size(1440, 900);
      await send('Page.navigate', { url: app.getSetupUrl() });
      await ready(1440);
      const desktop = await geometry('1440×900');
      assert.ok(desktop.y <= 225 && desktop.actions <= 58 && desktop.toolbar <= 42);
      assert.equal(await read(`['design-artboard-btn','design-layers-btn','design-styles-btn','design-resp-pair','note-mode'].every(id => {
        const button = $(id), r = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })`), true, 'Araçlara şeridi kaydırmadan tıklanabilmeli');
      assert.equal(await read("document.documentElement.dataset.theme"), 'light', 'Varsayılan tema açık olmalı');
      assert.equal(await read("$('theme').value"), 'light');
      const surfaces = [];
      for (const theme of ['light', 'dark']) {
        surfaces.push(await read(`(() => {
          $('theme').value = ${JSON.stringify(theme)};
          $('theme').dispatchEvent(new Event('change'));
          const canvas = getComputedStyle($('center-canvas'));
          return { color: canvas.backgroundColor, grid: canvas.backgroundImage };
        })()`));
      }
      assert.equal(await read("localStorage.getItem('tuval-theme')"), 'dark', 'Kullanıcı tema tercihi hatırlanmalı');
      await read("$('theme').value = 'light'; $('theme').dispatchEvent(new Event('change'));");
      assert.ok(surfaces.every(surface => surface.grid.includes('radial-gradient')));
      assert.notEqual(surfaces[0].color, surfaces[1].color);
      assert.equal(await visible('#metrik-panel'), false);
      assert.equal(await visible('#politika-panel'), false);
      assert.equal(await visible('#parca-panel'), false);
      assert.equal(await pressed('studio-focus-btn'), 'false');
      await click('#studio-focus-btn');
      assert.equal(await pressed('studio-focus-btn'), 'true');
      assert.equal(await visible('.sidebar'), false);
      const focused = await read("$('design-stage').getBoundingClientRect().width");
      t.diagnostic('Odak sahne genişliği ' + focused + ' px');
      assert.ok(focused >= desktop.width + 150);
      await click('#studio-focus-btn');
      assert.equal(await visible('.sidebar'), true);
      assert.equal(await read("$('design-stage').getBoundingClientRect().width"), desktop.width);

      await size(1280, 800);
      const laptop = await geometry('1280×800');
      assert.ok(laptop.y <= 225 && laptop.toolbar <= 42 && laptop.pageWidth <= 1280);
      await size(1440, 900);
      await click('#design-artboard-btn');
      await until("!$('artboard-view').hidden && document.querySelectorAll('.artboard-card').length === 3");
      await click('#sv-screen');
      await click('#design-resp-pair');
      await until("!$('design-resp-mobile').hidden && $('design-resp-mobile-image').naturalWidth === 390");
      await click('#design-resp-pair');
      await click('#design-styles-btn');
      await until("!$('design-styles-panel').hidden && !!document.querySelector('.style-swatch')");
      await click('#design-styles-btn');
      await click('#design-layers-btn');
      await until("document.activeElement === $('layers-panel')");
      await until("!$('note-mode').disabled");
      await click('#note-mode');
      assert.equal(await pressed('note-mode'), 'true');
      await click('#note-mode');
      assert.equal(await pressed('note-mode'), 'false');

      // Telefonda ilk açılışı ölç: masaüstündeki odak, cihaz seçimi ve kaydırma konumu taşınmaz.
      await send('Page.navigate', { url: 'about:blank' });
      await size(390, 844);
      await send('Page.navigate', { url: baseUrl + '/' });
      await ready(390);
      const mobile = await geometry('390×844');
      assert.ok(mobile.y <= 245 && mobile.actions <= 92 && mobile.toolbar <= 40);
      assert.equal(mobile.pageWidth, 390);
      assert.equal(await read("$('approve').getBoundingClientRect().top === $('reject').getBoundingClientRect().top"), true);
      await click('#ab-hook-summary');
      assert.equal(await visible('#ab-hook'), true);
      await click('#ab-hook-summary');
      assert.equal(await pressed('mobile-tools-btn'), 'false');
      assert.equal(await visible('.design-tools'), false);
      await click('#mobile-tools-btn');
      assert.equal(await pressed('mobile-tools-btn'), 'true');
      for (const id of ['studio-tools', 'design-layers-btn', 'design-artboard-btn', 'note-mode']) {
        assert.equal(await visible('#' + id), true, id);
      }
      await click('#design-artboard-btn');
      await until("!$('artboard-view').hidden");
      await click('#sv-screen');
      await until("$('artboard-view').hidden && !$('note-mode').disabled");
      await click('#note-mode');
      assert.equal(await pressed('note-mode'), 'true');
      await click('#note-mode');
      assert.equal(await read('document.documentElement.scrollWidth'), 390);
      await click('#mobile-tools-btn');
      assert.equal(await visible('.design-tools'), false);
      await click('#mtab-notes');
      for (const id of ['studio-panel', 'layers-panel', 'notes-basket']) {
        assert.equal(await visible('#' + id), true, id);
        assert.equal(await read(`(() => {
          const panel = $(${JSON.stringify(id)}), r = panel.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && panel.scrollWidth <= panel.clientWidth;
        })()`), true, id);
      }
      assert.equal(await read('document.documentElement.scrollWidth'), 390);
      // Mobil uçtan uca akışlar: katman switch, kilitleme, sayfa değiştirme, ret aç/vazgeç ve onay.
      await click('#layers-list .layer-row[data-layer="palet"] .layer-toggle');
      await until("!busy && $('layers-count').textContent === '2/3 açık'");
      await click('#layers-list .layer-row[data-layer="kartlar"] .layer-lock');
      await until("!busy && document.querySelector('#layers-list .layer-row[data-layer=\"kartlar\"].is-locked .layer-lock')?.getAttribute('aria-pressed') === 'true'");
      assert.equal(await read("document.querySelector('#layers-list .layer-row[data-layer=\"kartlar\"] .layer-toggle').disabled"), true);
      await click('#mtab-design');
      await click('#design-pages button[data-page="urunler"]');
      await until("protoEntry(currentSession().id).page === 'urunler'");
      await click('#reject');
      await until("!$('reject-panel').hidden");
      await click('#reject-cancel');
      await until("$('reject-panel').hidden");
      await click('#approve');
      await until("!busy && approvedNow(currentSession()) === true");
      assert.deepEqual(errors, []);
    } finally {
      for (const fn of cleanup) fn();
      await app.close();
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
