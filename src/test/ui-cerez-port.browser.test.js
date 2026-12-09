'use strict';
// Guvenlik (S10 izolasyon): cerezler porta bagli degildir. Kullanici ayni tarayicida ajanin 127.0.0.1'de baska
// porttaki sunucusunu acsa bile o sunucu onay yetkisi ELDE EDEMEMELI. Onay sirri yalniz Tuval kokeninin
// sessionStorage'indadir; cerez yalniz ekran goruntusu okur. Gercek Chromium + gercek servis; yalniz TEST verisi.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createApp } = require('../server');
const browser = require('../onizleme').browserPath();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('baska porttaki ajan sunucusu tarayicidan onay yetkisi alamaz (gercek Chromium)', { skip: !browser, timeout: 120000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cerez-port-'));
  const app = createApp({ dataDir: path.join(scratch, 'data'), token: 'TEST-ONLY-agent' });
  const seen = []; // saldirgan sunucunun gordugu Cookie basliklari
  const att = http.createServer((req, res) => {
    seen.push(String(req.headers.cookie || ''));
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>dev</title><script>window.sonuc={ss:sessionStorage.getItem("tuval_ui")};' +
      'fetch("/api/topla").then(()=>fetch(TUVAL+"/api/sessions/TEST-ONLY-cerez/approve",{method:"POST",mode:"no-cors",credentials:"include",body:"{\\"expectedRevision\\":1}"})).then(()=>window.sonuc.post="gonderildi",e=>window.sonuc.post="hata");</script>'
      .replace('TUVAL+', JSON.stringify('http://127.0.0.1:' + app.server.address().port) + '+'));
  });
  let chrome; let ws;
  t.after(async () => {
    try { ws && ws.close(); } catch { /* yok */ }
    try { chrome && chrome.kill('SIGKILL'); } catch { /* yok */ }
    if (chrome && process.platform !== 'win32') { try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* yok */ } }
    await new Promise((r) => att.close(r));
    await app.close(); await wait(150);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  const port = await app.listen(0); const base = 'http://127.0.0.1:' + port;
  await new Promise((r) => att.listen(0, '127.0.0.1', r));
  const attBase = 'http://127.0.0.1:' + att.address().port;
  const agent = { 'x-tuval-token': 'TEST-ONLY-agent', 'content-type': 'application/json' };
  await fetch(base + '/api/plan', { method: 'POST', headers: agent, body: JSON.stringify({ session_id: 'TEST-ONLY-cerez', items: [{ id: 'bir', title: 'TEST ONLY', text: 'TEST ONLY' }] }) });

  const prof = path.join(scratch, 'prof');
  chrome = spawn(browser, ['--headless=new', '--disable-gpu', '--no-sandbox', '--password-store=basic', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + prof, 'about:blank'],
  { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  let dp; for (let i = 0; i < 150 && !dp; i++) { try { dp = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await wait(100); } }
  assert(dp, 'tarayici hata ayiklama portu yok');
  const target = await (await fetch('http://127.0.0.1:' + dp + '/json/new?about:blank', { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', no, { once: true }); });
  const pending = new Map(); let seq = 0;
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); const p = m.id && pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.no(new Error(m.error.message)) : p.ok(m.result); } });
  const send = (method, params = {}) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r.result.value; };
  const until = async (expr, ms = 30000) => { const end = Date.now() + ms; while (!(await ev(expr))) { if (Date.now() > end) throw new Error('zaman asimi: ' + expr); await wait(100); } };
  await send('Runtime.enable'); await send('Page.enable');

  // 1) Kullanici tek kullanimlik baglantiyi acar: arayuz yuklenir, durum okunur (onay sirri sessionStorage'da).
  await send('Page.navigate', { url: app.getSetupUrl() });
  await until(`location.pathname==='/' && typeof state!=='undefined' && !!state && Array.isArray(state.sessions)`);
  const uiKey = await ev(`sessionStorage.getItem('tuval_ui')`);
  assert.match(uiKey, /^[0-9a-f]{64}$/);
  assert.equal(await ev(`document.cookie`), '', 'goruntu cerezi HttpOnly');

  // 2) Ayni sekmede ajanin baska porttaki gelistirme sunucusu acilir.
  await send('Page.navigate', { url: attBase + '/' });
  await until(`!!window.sonuc && !!window.sonuc.post`);
  assert.equal(await ev(`window.sonuc.ss`), null, 'baska koken Tuval sessionStorage\'ini okuyamaz');
  assert(seen.length >= 2);
  // Cerezin porta bagli olmadigi GOZLENIR (saldirganin /api/ yoluna giden goruntu cerezi): sizinti var, yetki yok.
  assert(seen.some((c) => /(^|; )tuval_ui=[0-9a-f]{64}/.test(c)), 'goruntu cerezi baska porta gidiyor (beklenen tarayici davranisi): ' + JSON.stringify(seen));
  for (const c of seen) assert(!c.includes(uiKey), 'onay sirri baska porta gitmemeli');

  // 3) Saldirgan, gordugu her cerezi Tuval'e (Origin taklidiyle) tekrar oynatir: onay ve durum okuma reddedilir.
  const cookies = [...new Set(seen.filter(Boolean))];
  for (const cookie of cookies.length ? cookies : ['']) {
    const h = { cookie, origin: base, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
    assert.equal((await fetch(base + '/api/state', { headers: h })).status, 401);
    assert.equal((await fetch(base + '/api/sessions/TEST-ONLY-cerez/approve', { method: 'POST', headers: h, body: '{"expectedRevision":1}' })).status, 401);
  }
  assert.equal(app.model().sessions['TEST-ONLY-cerez'].approvedRevision, null, 'kendiliginden onay yok');
  t.diagnostic('saldirgan sunucuya giden cerez sayisi: ' + cookies.length + ' (yalniz goruntu cerezi olabilir)');
});
