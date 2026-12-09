'use strict';
// Sprint 10: VPS/uzak erisim calismasinin main ile butunlestirilmesinde bulunan guvenlik aciklarinin regresyonlari.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const servis = require('../servis');

const CLI = path.join(__dirname, '..', 'cli.js');
const HOOK = path.join(__dirname, '..', 'hook.js');
const mkTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function bosPort() {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

test('S10: calisan servis istenen guvenlik yapilandirmasiyla karsilastirilir (Tailscale iki yonde, siki Bash)', () => {
  const st = (ts, siki) => ({ ok: true, tailscale: { enabled: ts }, settings: { strictBash: siki } });
  assert.equal(servis.configMatches(st(false, false), {}), true);
  assert.equal(servis.configMatches(st(true, false), {}), false, 'bayraksiz istek acik Tailscale dinleyicisini kabul etmemeli');
  assert.equal(servis.configMatches(st(false, false), { tailscale: true }), false);
  assert.equal(servis.configMatches(st(false, false), { sikiBash: true }), false, 'siki Bash sessizce dusmemeli');
  assert.equal(servis.configMatches(st(false, true), { sikiBash: true }), true);
  assert.equal(servis.configMatches({ ok: true }, { sikiBash: true }), false, 'ayar bildirmeyen eski servis siki sayilmaz');
  assert.match(servis.buildSystemdUnit({ sikiBash: true }), /Environment="TUVAL_SIKI_BASH=1"/);
  assert.doesNotMatch(servis.buildSystemdUnit({}), /TUVAL_SIKI_BASH|TUVAL_TAILSCALE/);
});

test('S10: daemon siki Bash ile baslar; farkli yapilandirmayla istenince yeniden baslatilir; soket 0600, umask geri yuklenir', { skip: process.platform === 'win32' }, async (t) => {
  const dataDir = mkTmp('tuval-s10-daemon-');
  const port = await bosPort();
  t.after(async () => { await servis.stopDaemon({ dataDir }); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const mask = process.umask(); process.umask(mask);

  const env = { ...process.env }; delete env.TUVAL_SIKI_BASH; delete env.TUVAL_TAILSCALE;
  const a = await servis.startDaemon({ dataDir, port, sikiBash: true, env });
  const sa = await servis.requestControl(dataDir, 'status');
  assert.equal(sa.settings.strictBash, true);
  const sock = servis.controlSocketPath(dataDir);
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);

  const ayni = await servis.startDaemon({ dataDir, port, sikiBash: true, env });
  assert.equal(ayni.alreadyRunning, true);
  assert.equal(ayni.pid, a.pid);

  const b = await servis.startDaemon({ dataDir, port, sikiBash: false, env });
  assert.notEqual(b.pid, a.pid, 'yapilandirma farkinda eski surec yeniden kullanilmamali');
  const sb = await servis.requestControl(dataDir, 'status');
  assert.equal(sb.settings.strictBash, false);

  // Ayni surecte kontrol sunucusu: umask kalici olarak degismez.
  const { createControlServer } = servis;
  const d2 = mkTmp('tuval-s10-ctl-');
  const ctl = await createControlServer({ server: { address: () => null }, dir: d2, getSetupUrl: () => 'x' }, { dataDir: d2 });
  try {
    assert.equal(process.umask(), mask);
    assert.equal(fs.statSync(ctl.sockPath).mode & 0o777, 0o600);
  } finally { await ctl.close(); fs.rmSync(d2, { recursive: true, force: true }); }
});

test('S10: `tuval url` etkilesimsiz (ajan kabugu) ortamda baglanti vermez; --print-url bayragi yok', () => {
  const dataDir = mkTmp('tuval-s10-url-');
  try {
    const r = spawnSync(process.execPath, [CLI, 'url'], { encoding: 'utf8', env: { ...process.env, TUVAL_DATA: dataDir }, timeout: 15000 });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /etkilesimli bir terminalde/);
    assert.doesNotMatch(r.stdout + r.stderr, /bootstrap\?key=/);
    assert.doesNotMatch(fs.readFileSync(CLI, 'utf8'), /--print-url/);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('S10: Codex apply_patch sonrasi yamanin her hedefi ayri write_done olayi (sha256 ile) olarak bildirilir', async (t) => {
  const proj = mkTmp('tuval-s10-patch-');
  const veri = mkTmp('tuval-s10-veri-');
  fs.writeFileSync(path.join(proj, '.tuval'), '# test');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'merhaba\n');
  fs.mkdirSync(path.join(proj, 'alt'));
  fs.writeFileSync(path.join(proj, 'alt', 'b.txt'), 'dunya\n');
  const olaylar = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      if (req.url === '/api/event') { try { olaylar.push(JSON.parse(b)); } catch { /* yok */ } }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); fs.rmSync(proj, { recursive: true, force: true }); fs.rmSync(veri, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(veri, 'token'), 'test-token');
  const yama = '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** Add File: alt/b.txt\n+dunya\n*** End Patch';
  const girdi = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's10-patch', cwd: proj, tool_name: 'apply_patch',
    tool_use_id: 'u1', tool_input: { input: yama } });
  const env = { ...process.env, TUVAL_URL: 'http://127.0.0.1:' + srv.address().port, TUVAL_DATA: veri, TUVAL_TOKEN: 'test-token' };
  await new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [HOOK, '--codex'], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    c.on('error', reject); c.on('exit', resolve); c.stdin.end(girdi);
  });
  const yazmalar = olaylar.filter((e) => e.type === 'write_done');
  assert.equal(yazmalar.length, 2, JSON.stringify(olaylar));
  const dosyalar = yazmalar.map((e) => e.data ? e.data.file : e.file).map((f) => String(f).replace(/\\/g, '/'));
  assert.ok(dosyalar.some((f) => f.endsWith('/a.txt')), dosyalar.join(','));
  assert.ok(dosyalar.some((f) => f.endsWith('/alt/b.txt')), dosyalar.join(','));
  assert.ok(yazmalar.every((e) => /^[a-f0-9]{64}$/.test(String((e.data || e).sha256))), JSON.stringify(yazmalar));
});

// ---------------- Codex bagimsiz denetimi (S10) bulgulari ----------------
test('S10 denetim #7: ana dinleyici yalniz loopback; IPv6 belirsiz adresin her yazimi reddedilir', async () => {
  const { createApp } = require('../server');
  const veri = mkTmp('tuval-s10-listen-');
  const app = createApp({ dataDir: veri });
  try {
    for (const h of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0', '10.0.0.5', '100.101.102.103', 'localhost']) {
      await assert.rejects(() => app.listen(0, h), /yalniz 127\.0\.0\.1/, h);
    }
  } finally { await app.close(); fs.rmSync(veri, { recursive: true, force: true }); }
});

test('S10 denetim #9: denetim soketi parcali gelen JSON satirini dogru ayristirir', { skip: process.platform === 'win32' }, async () => {
  const net = require('node:net');
  const d = mkTmp('tuval-s10-ipc-');
  const ctl = await servis.createControlServer({ server: { address: () => ({ port: 1 }) }, dir: d, getSetupUrl: () => 'x' }, { dataDir: d });
  try {
    const yanit = await new Promise((resolve, reject) => {
      const c = net.createConnection(ctl.sockPath); let b = '';
      c.setEncoding('utf8'); c.on('data', (x) => { b += x; }); c.on('end', () => resolve(b)); c.on('error', reject);
      c.on('connect', () => { c.write('{"cmd":"st'); setTimeout(() => c.write('atus"}\n'), 50); });
    });
    assert.equal(JSON.parse(yanit).ok, true, yanit);
  } finally { await ctl.close(); fs.rmSync(d, { recursive: true, force: true }); }
});

test('S10 denetim #4: PID dosyasi yalniz Tuval sunucusu olarak dogrulanan surece sinyal verdirir', () => {
  assert.equal(servis.isTuvalServerPid(process.pid), false, 'test sureci Tuval sunucusu degil');
  const sahte = { readFileSync: () => ['/usr/bin/node', path.join(__dirname, '..', 'server.js'), ''].join('\0') };
  assert.equal(servis.isTuvalServerPid(123, { fs: sahte }), true);
  const veriliSahte = (veri) => ({ readFileSync: (f) => f.endsWith('environ') ? 'A=1\0TUVAL_DATA=' + veri + '\0'
    : ['/usr/bin/node', path.join(__dirname, '..', 'server.js'), ''].join('\0') });
  assert.equal(servis.isTuvalServerPid(123, { fs: veriliSahte('/veri/a'), dataDir: '/veri/a' }), true);
  assert.equal(servis.isTuvalServerPid(123, { fs: veriliSahte('/veri/b'), dataDir: '/veri/a' }), false, 'baska veri klasorundeki Tuval');
  const argBaska = { readFileSync: () => ['/usr/bin/vim', path.join(__dirname, '..', 'server.js'), ''].join('\0') };
  assert.equal(servis.isTuvalServerPid(123, { fs: argBaska }), false, 'betigi argumanda acan baska program');
  const baska = { readFileSync: () => '/usr/bin/sleep\u00001000\u0000' };
  assert.equal(servis.isTuvalServerPid(123, { fs: baska }), false);
});

test('S10 denetim #10/#11: systemd birimi % ve kontrol karakterlerini guvenli isler; KillMode=mixed', () => {
  assert.match(servis.buildSystemdUnit({ dataDir: '/veri/%h' }), /TUVAL_DATA=\/veri\/%%h"/);
  assert.throws(() => servis.buildSystemdUnit({ dataDir: '/veri\nExecStartPre=/bin/kotu' }), /kontrol karakteri/);
  const u = servis.buildSystemdUnit({});
  assert.match(u, /KillMode=mixed/);
  assert.match(servis.buildSystemdUnit({ serverScript: '/a/$HOME/s.js' }), /ExecStart="[^"]*" (?:--disable-sigusr1 )?"\/a\/\$\$HOME\/s\.js"/);
  assert.doesNotMatch(u, /KillMode=process/);
});

test('S10 denetim #5: yonetilen tarayici klasoru TUVAL_DATA\'dan turetilmez; baskasinin yazabildigi yol reddedilir', { skip: process.platform === 'win32' }, () => {
  const tarayici = require('../tarayici');
  assert.equal(tarayici.defaultBrowsersDir({ TUVAL_DATA: '/tmp/x/veri' }, '/home/k'), path.join('/home/k', '.tuval', 'browsers'));
  const kok = mkTmp('tuval-s10-br-');
  try {
    const exe = path.join(kok, 'cft-1', 'chrome-linux64', 'chrome');
    fs.mkdirSync(path.dirname(exe), { recursive: true, mode: 0o700 });
    fs.writeFileSync(exe, 'x', { mode: 0o700 });
    fs.chmodSync(kok, 0o700);
    assert.equal(tarayici.managedPathSafe(kok, exe), true);
    fs.chmodSync(path.join(kok, 'cft-1'), 0o777);
    assert.equal(tarayici.managedPathSafe(kok, exe), false, 'herkesin yazabildigi ara klasor');
    fs.chmodSync(path.join(kok, 'cft-1'), 0o700);
    const link = path.join(kok, 'cft-2');
    fs.symlinkSync(path.join(kok, 'cft-1'), link);
    assert.equal(tarayici.managedPathSafe(kok, path.join(link, 'chrome-linux64', 'chrome')), false, 'symlink');
    assert.equal(tarayici.managedPathSafe(kok, '/usr/bin/env'), false, 'kok disi');
  } finally { fs.rmSync(kok, { recursive: true, force: true }); }
});

test('S10 denetim #3: dolu portta calisan servis istenen siki Bash ile dogrulanamazsa basari sayilmaz', async () => {
  const { diagnosePortInUse } = require('../cli');
  const tuvalYanit = async () => ({ status: 401, json: { error: 'yetkisiz' } });
  const st = (siki, port = 7788) => async () => ({ ok: true, port, tailscale: { enabled: false }, settings: { strictBash: siki } });
  const r1 = await diagnosePortInUse(7788, { request: tuvalYanit, requestControl: st(false), want: { sikiBash: true } });
  assert.equal(r1.exitCode, 1); assert.equal(r1.kind, 'tuval_mismatch');
  const r2 = await diagnosePortInUse(7788, { request: tuvalYanit, requestControl: st(true), want: { sikiBash: true } });
  assert.equal(r2.exitCode, 0);
  const r2b = await diagnosePortInUse(7788, { request: tuvalYanit, requestControl: st(true, 7790), want: { sikiBash: true } });
  assert.equal(r2b.exitCode, 1, 'baska porttaki servisin soketi dolu portu dogrulamaz');
  const r3 = await diagnosePortInUse(7788, { request: tuvalYanit, requestControl: async () => { throw new Error('yok'); }, want: { sikiBash: true } });
  assert.equal(r3.exitCode, 1, 'dogrulanamayan servis siki mod istenince kabul edilmez');
  const r4 = await diagnosePortInUse(7788, { request: tuvalYanit, requestControl: async () => { throw new Error('yok'); }, want: {} });
  assert.equal(r4.exitCode, 0, 'ozel istek yoksa eski davranis korunur');
});

test('S10 denetim #2: arka plan servisi baslatildiktan sonra gercek durumu istenenle eslesmezse hata', { skip: process.platform === 'win32' }, async (t) => {
  // systemd yok sayilir (execFileSync hata), gercek daemon baslar; dogrulama katmanina eslesmeyen durum verilir.
  const d = mkTmp('tuval-s10-ens-');
  const port = await bosPort();
  t.after(async () => { await servis.stopDaemon({ dataDir: d }); fs.rmSync(d, { recursive: true, force: true }); });
  const eslesmeyen = async () => ({ ok: true, port, tailscale: { enabled: false }, settings: { strictBash: false } });
  await assert.rejects(() => servis.ensureBackgroundService({ dataDir: d, port, sikiBash: true, requestControl: eslesmeyen,
    execFileSync: () => { throw Object.assign(new Error('yok'), { code: 'ENOENT' }); }, home: d }), (e) => e.code === 'CONFIG_MISMATCH');
  const eslesen = async () => ({ ok: true, port, tailscale: { enabled: false }, settings: { strictBash: true } });
  await servis.ensureBackgroundService({ dataDir: d, port, sikiBash: true, requestControl: eslesen,
    execFileSync: () => { throw Object.assign(new Error('yok'), { code: 'ENOENT' }); }, home: d });
});
