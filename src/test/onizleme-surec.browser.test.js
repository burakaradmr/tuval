'use strict';
// Tarayici yolu bir sarmalayici betik oldugunda (or. Linux'ta /usr/bin/microsoft-edge) asil tarayici sarmalayicinin
// alt surecidir. Yakalama bitip sicak tarayici kapatilinca TUM surec grubu olmeli: aksi halde oksuz tarayici,
// devraldigi stderr borusuyla Node surecini sonsuza dek canli tutabiliyordu (PR #16 sonrasi CI'da 15 dk asimi).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { browserPath } = require('../onizleme');

const real = browserPath();
const alive = (mark) => { try { return execFileSync('pgrep', ['-f', mark], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch { return 0; } };

test('sarmalayici tarayici: yakalama sonrasi surec grubu kapanir, Node sureci takilmaz', { skip: !real || process.platform === 'win32', timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-surec-'));
  const mark = 'tuval-surec-testi-' + crypto.randomBytes(6).toString('hex');
  t.after(() => {
    try { execFileSync('pkill', ['-9', '-f', mark]); } catch { /* kalmadi */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const wrapper = path.join(dir, 'tarayici.sh');
  // exec DEGIL: asil tarayici alt surec, stderr'i devralir (microsoft-edge sarmalayicisi gibi). Edge'in
  // msedge_crashpad_handler'i gibi Browser.close'dan sonra yasayan bir yardimci da stderr'i devralir.
  fs.writeFileSync(wrapper, `#!/bin/bash\n(exec -a "crashpad-${mark}" sleep 300) &\n"${real}" "$@" --${mark} &\nwait\n`, { mode: 0o755 });
  const script = `
    const http = require('node:http');
    const o = require(${JSON.stringify(path.join(__dirname, '..', 'onizleme.js'))});
    const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<h1>merhaba</h1>'); });
    o.listenBrowserSafe(srv).then(async (port) => {
      const r = await o.capture({ url: 'http://127.0.0.1:' + port + '/', width: 400, height: 300 });
      process.stdout.write('yakalandi ' + r.png.length + '\\n');
      srv.close();
    }).catch((e) => { process.stdout.write('hata ' + e.message + '\\n'); process.exitCode = 1; srv.close(); });
  `;
  const env = Object.assign({}, process.env, { TUVAL_BROWSER: wrapper });
  const started = Date.now();
  const res = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { c.kill('SIGKILL'); resolve({ hung: true, out }); }, 30000);
    c.on('close', (code) => { clearTimeout(timer); resolve({ hung: false, code, out }); });
  });
  assert.match(res.out, /yakalandi \d+/, res.out);
  assert.equal(res.hung, false, 'Node sureci yakalamadan sonra kapanmali (takildi): ' + res.out);
  assert.equal(res.code, 0, res.out);
  // Grup kapatildiktan sonra isaretli (asil) tarayici surecleri kalmamali.
  let n = alive(mark);
  for (let i = 0; i < 20 && n; i++) { await new Promise((r) => setTimeout(r, 100)); n = alive(mark); }
  assert.equal(n, 0, 'oksuz tarayici surecleri kaldi: ' + n);
  t.diagnostic('surec ' + (Date.now() - started) + ' ms icinde kapandi; oksuz tarayici yok');
});

// Tarayici ayri surec grubunda calistigi icin terminalin Ctrl+C'si (gruba SIGINT) ona ulasmaz; Node varsayilan
// sinyal davranisiyla olurse 'exit' olayi da calismaz. Tuval sinyalle kapaninca tarayici grubu da kapanmali
// (PR #17 incelemesi: Codex buldu, gercek denemede 13 surec kaldi).
for (const [sig, grup] of [['SIGINT', true], ['SIGTERM', false]]) {
  test('sinyalle kapanis (' + sig + (grup ? ', terminal grubu' : ', yalniz Node') + '): sicak tarayici grubu geride kalmaz', { skip: !real || process.platform === 'win32', timeout: 60000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-sinyal-'));
    const mark = 'tuval-sinyal-testi-' + crypto.randomBytes(6).toString('hex');
    t.after(() => {
      try { execFileSync('pkill', ['-9', '-f', mark]); } catch { /* kalmadi */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const wrapper = path.join(dir, 'tarayici.sh');
    fs.writeFileSync(wrapper, `#!/bin/bash\n"${real}" "$@" --${mark} &\nwait\n`, { mode: 0o755 });
    const script = `
      const http = require('node:http');
      const o = require(${JSON.stringify(path.join(__dirname, '..', 'onizleme.js'))});
      const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<h1>merhaba</h1>'); });
      o.listenBrowserSafe(srv).then(async (port) => {
        await o.capture({ url: 'http://127.0.0.1:' + port + '/', width: 400, height: 300 });
        process.stdout.write('yakalandi\\n'); // sicak tarayici acik, servis calismaya devam ediyor
      }).catch((e) => { process.stdout.write('hata ' + e.message + '\\n'); });
    `;
    const env = Object.assign({}, process.env, { TUVAL_BROWSER: wrapper });
    // detached: cocuk kendi surec grubunun lideri (terminalde calisan `tuval start` gibi).
    const c = spawn(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    const closed = new Promise((resolve) => c.on('close', (code, signal) => resolve({ code, signal })));
    for (let i = 0; i < 300 && !/yakalandi|hata/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(out, /yakalandi/, out);
    assert.ok(alive(mark) > 0, 'yakalamadan sonra sicak tarayici acik olmali');
    process.kill(grup ? -c.pid : c.pid, sig);
    const r = await Promise.race([closed, new Promise((res) => setTimeout(() => res({ hung: true }), 10000))]);
    assert.ok(!r.hung, 'Node sureci sinyalle kapanmali: ' + out);
    assert.equal(r.signal, sig, 'varsayilan sinyal davranisi (cikis nedeni) korunmali');
    let n = alive(mark);
    for (let i = 0; i < 20 && n; i++) { await new Promise((res) => setTimeout(res, 100)); n = alive(mark); }
    assert.equal(n, 0, sig + ' sonrasi oksuz tarayici surecleri kaldi: ' + n);
  });
}

test('es zamanli yakalamalar sirayla calisir: ikisi de kendi sayfasini dogru yakalar', { skip: !real, timeout: 60000 }, async (t) => {
  const http = require('node:http');
  const { capture, listenBrowserSafe } = require('../onizleme');
  // Yavas yuklenen sayfa: ikinci yakalama ayni sekmede gezinirse birincinin gezinmesi kesilirdi.
  const mk = (title, delay) => http.createServer((q, r) => setTimeout(() => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end('<!doctype html><title>' + title + '</title><h1>' + title + '</h1>'); }, delay));
  const a = mk('Birinci', 700), b = mk('Ikinci', 0);
  await listenBrowserSafe(a); await listenBrowserSafe(b);
  t.after(() => { a.close(); b.close(); });
  const [ra, rb] = await Promise.all([
    capture({ url: 'http://127.0.0.1:' + a.address().port + '/', width: 400, height: 300 }),
    capture({ url: 'http://127.0.0.1:' + b.address().port + '/', width: 400, height: 300 }),
  ]);
  assert.equal(ra.title, 'Birinci');
  assert.equal(rb.title, 'Ikinci');
  assert.ok(ra.elements.some((e) => e.text === 'Birinci') && rb.elements.some((e) => e.text === 'Ikinci'));
});

test('yavas soguk baslatma: suren tarayici oldurulup yeniden baslatilmaz, sonraki deneme ayni sureci bekler', { skip: !real || process.platform === 'win32', timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-soguk-'));
  const mark = 'tuval-soguk-testi-' + crypto.randomBytes(6).toString('hex');
  t.after(() => { try { execFileSync('pkill', ['-9', '-f', mark]); } catch { /* kalmadi */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const starts = path.join(dir, 'baslatmalar');
  const wrapper = path.join(dir, 'tarayici.sh');
  // Her baslatma 2,5 sn gecikir (CI'daki soguk baslatma gibi); baslatma butcesi 1,5 sn. Her denemede yeniden
  // baslatilirsa hicbir deneme port goremez; ayni surec beklenirse ikinci denemede acilir.
  fs.writeFileSync(wrapper, `#!/bin/bash\necho x >> "${starts}"\nsleep 2.5\nexec "${real}" "$@" --${mark}\n`, { mode: 0o755 });
  const script = `
    const http = require('node:http');
    const o = require(${JSON.stringify(path.join(__dirname, '..', 'onizleme.js'))});
    const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<title>soguk</title><h1>soguk</h1>'); });
    o.listenBrowserSafe(srv).then(async (port) => {
      const r = await o.capture({ url: 'http://127.0.0.1:' + port + '/', width: 400, height: 300, timeoutMs: 1500 });
      process.stdout.write('yakalandi ' + r.title + '\\n'); srv.close();
    }).catch((e) => { process.stdout.write('hata ' + e.message + '\\n'); process.exitCode = 1; srv.close(); });
  `;
  const env = Object.assign({}, process.env, { TUVAL_BROWSER: wrapper, TUVAL_BROWSER_START_MS: '1500' });
  const res = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { c.kill('SIGKILL'); resolve({ hung: true, out }); }, 40000);
    c.on('close', (code) => { clearTimeout(timer); resolve({ hung: false, code, out }); });
  });
  assert.equal(res.hung, false, 'surec kapanmali: ' + res.out);
  assert.match(res.out, /yakalandi soguk/, res.out);
  assert.equal(fs.readFileSync(starts, 'utf8').trim().split('\n').length, 1, 'tarayici yalniz bir kez baslatilmali');
});
