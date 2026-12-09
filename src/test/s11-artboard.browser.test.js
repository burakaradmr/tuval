'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { createApp } = require('../server');
const { createDemoSession } = require('../cli');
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
  async function key(key, code, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, modifiers });
  }
  return { send, read, until, click, key, errors };
}

test('Sprint 11 · artboard kararları, durum varyantları, cihaz çifti ve stil notu (gerçek Chromium)',
  { skip: !browser, timeout: 240000 }, async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-s11-'));
    const project = fs.mkdtempSync(path.join(scratch, 'proje-'));
    const app = createApp({ dataDir: path.join(scratch, 'data'), token: 'TEST-ONLY-s11-agent', uiToken: 'TEST-ONLY-s11-ui' });
    // Önce yalnız bu testin tarayıcısını kapat, ardından servisi ve geçici profili temizle.
    const cleanup = [];
    try {
      const port = await app.listen(0);
      await createDemoSession(app, port, project);
      const { send, read, until, click, key, errors } = await openPage(path.join(scratch, 'browser'), cleanup);
      await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url: app.getSetupUrl() });
      const mainReady = "!$('design-stage').hidden && !$('design-stage').classList.contains('is-loading') && $('design-image').naturalWidth === 1440";
      await until("typeof view !== 'undefined' && view === 'design' && " + mainReady);
      assert.equal(await read("$('design-artboard-btn').getAttribute('aria-pressed')"), 'false');
      assert.deepEqual(await read("[...$('design-pages').children].map(b => b.dataset.page)"), ['ana-sayfa', 'projeler', 'iletisim']);
      assert.deepEqual(await read("[...$('design-variants').querySelectorAll('button')].map(b => b.textContent)"), ['Varsayılan', 'Menü açık']);

      const home = '.artboard-card[data-page="ana-sayfa"]';
      const menuChip = 'button[data-page="ana-sayfa-menu"]';
      const defaultChip = 'button[data-page="ana-sayfa"]';
      await click('#design-variants ' + menuChip);
      await until("$('design-image').src.includes('/ana-sayfa-menu.png') && " + mainReady);
      assert.equal(await read("document.querySelector('#design-pages [aria-pressed=true]').dataset.page"), 'ana-sayfa');
      await click('#design-variants ' + defaultChip);
      await until("$('design-image').src.includes('/ana-sayfa.png') && " + mainReady);

      await click('#design-artboard-btn');
      await until("!$('artboard-view').hidden && $('design-split').hidden && document.querySelectorAll('.ab-box[data-target=nav]').length === 3");
      assert.deepEqual(await read("[...document.querySelectorAll('.artboard-card')].filter(c => c.getClientRects().length).map(c => c.dataset.page)"),
        ['ana-sayfa', 'projeler', 'iletisim']);
      await key('g', 'KeyG');
      await until("$('artboard-view').hidden && !$('design-split').hidden");
      await key('G', 'KeyG', 8);
      await until("!$('artboard-view').hidden");
      await click(home + ' .ab-box[data-target="hero"]');
      await until("$('behavior-title').textContent === 'Stüdyo ve hizmetler'");
      await click(home + ' .ab-box[data-target="nav"]');
      await until("document.querySelectorAll('.artboard-card.is-shared-hit .ab-box.is-selected[data-target=nav]').length === 3");
      assert.match(await read("$('artboard-summary').textContent"), /Ortak gezinme.*3 sayfada ortak/);
      assert.match(await read("document.querySelector('#inspector #decision-text').value"), /Gezinme tüm sayfalarda/);
      await click('#decision-text');
      await send('Input.insertText', { text: ' TEST ONLY' });
      await until("[...document.querySelectorAll('.artboard-badges')].filter(n => n.textContent.includes('1 değiştirildi')).length === 3");
      await key('g', 'KeyG');
      assert.equal(await read("$('artboard-view').hidden"), false, 'karar yazarken kısayol çalışmaz');

      await click(home + ' ' + menuChip);
      await until("document.querySelector('.artboard-card img').src.includes('/ana-sayfa-menu.png') && document.querySelector('.artboard-card img').naturalWidth === 1440");
      await click(home + ' .artboard-actions button:first-child');
      await until("$('artboard-view').hidden && $('design-image').src.includes('/ana-sayfa-menu.png') && " + mainReady);
      await key('3', 'Digit3');
      await until("$('design-image').complete && $('design-image').naturalWidth === 390");
      await click('#design-resp-pair');
      await until("$('design-split').classList.contains('is-both') && !$('design-resp-mobile').hidden && $('design-resp-mobile-image').naturalWidth === 390 && " + mainReady);
      assert.match(await read("$('design-resp-mobile-image').src"), /ana-sayfa-menu\.png\?vp=390x844/);
      assert.equal(await read("$('design-main').getBoundingClientRect().right <= $('design-resp-mobile').getBoundingClientRect().left"), true);
      assert.equal(await read("!!document.querySelector('#design-overlays [data-target=nav]')"), true);

      await click('#design-styles-btn');
      await until("!$('design-styles-panel').hidden && !!document.querySelector('.style-swatch')");
      const token = '#design-styles-panel .style-token';
      assert.deepEqual(await read("[...document.querySelectorAll('#design-styles-panel h3')].map(n => n.textContent)"), ['Renkler', 'Tipografi']);
      assert.match(await read("document.querySelector('#design-styles-panel .style-list:last-child button').textContent"), /px.*Ağırlık/);
      await click('#design-styles-panel .style-list:last-child button');
      await until("!$('pin-pop').hidden && /^Yazı tipi .+ yerine/.test($('pin-pop-text').value)");
      await key('Escape', 'Escape');
      await until("$('pin-pop').hidden");
      await click(token);
      await until("!$('pin-pop').hidden && document.activeElement === $('pin-pop-text')");
      assert.match(await read("$('pin-pop-text').value"), /^Renk #[a-f\d]{6} yerine \.\.\.$/i);
      await click('#pin-pop-save');
      await until("$('notes-count').textContent === '1'");
      await key('Escape', 'Escape');
      await until("$('design-styles-panel').hidden");
      await key('n', 'KeyN');
      await until("$('note-mode').getAttribute('aria-pressed') === 'true'");
      await key('Escape', 'Escape');
      await until("$('note-mode').getAttribute('aria-pressed') === 'false'");
      await key('g', 'KeyG');
      await until("!$('artboard-view').hidden && document.querySelector('.ab-note')?.textContent === '1 not'");
      await click(home + ' .artboard-actions button:last-child');
      await until("$('artboard-view').hidden && $('note-mode').getAttribute('aria-pressed') === 'true'");
      await key('2', 'Digit2');
      await until("$('design-image').complete && $('design-image').naturalWidth === 768");
      await key('1', 'Digit1');
      await until(mainReady);
      assert.deepEqual(errors, []);
    } finally {
      for (const fn of cleanup) fn();
      await app.close();
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
