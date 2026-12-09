'use strict';
// Tuval arka plan servis yonetimi:
// 1) Linux'ta kullanilabilirse systemd user servisi (~/.config/systemd/user/tuval.service, sudo gerektirmez)
// 2) Alternatif olarak platform bagimsiz detached daemon (SIGHUP bagisik, PID dosyasi + yerel IPC soketi)
// GUVENLIK:
// - Bootstrap anahtarlari loglara (daemon.log / journald) veya diske ASLA yazilmaz; yalniz bellek ici yerel IPC uzerinden alinir.
// - Yalniz tuval.service birimine dokunulur; diger kullanici/sistem servislerine ASLA mudahale edilmez.
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const common = require('./common');
const { checkSystemdUser } = require('./ortam');

const SERVICE_UNIT = 'tuval.service';
const SERVER_SCRIPT = path.resolve(__dirname, 'server.js');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function pidFilePath(dataDir = common.dataDir()) {
  return path.join(dataDir, 'tuval.pid');
}

function logFilePath(dataDir = common.dataDir()) {
  return path.join(dataDir, 'daemon.log');
}

function controlSocketPath(dataDir = common.dataDir(), platform = process.platform) {
  const resolved = path.resolve(dataDir);
  if (platform === 'win32') {
    let user = process.env.USERNAME || '';
    if (!user) { try { user = os.userInfo().username; } catch { user = 'user'; } }
    const digest = crypto.createHash('sha1').update(`${user}:${resolved.toLowerCase()}`).digest('hex').slice(0, 20);
    return `\\\\.\\pipe\\tuval-ctl-${digest}`;
  }
  const direct = path.join(resolved, 'ctl.sock');
  if (Buffer.byteLength(direct, 'utf8') <= 96) return direct;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const shortDir = path.join(os.tmpdir(), `tuval-ipc-${uid}`);
  fs.mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  const lst = fs.lstatSync(shortDir);
  if (!lst.isDirectory() || lst.isSymbolicLink() || (uid >= 0 && lst.uid !== uid)) {
    throw new Error('Guvenli IPC dizini dogrulanamadi: ' + shortDir);
  }
  fs.chmodSync(shortDir, 0o700);
  const digest = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 14);
  return path.join(shortDir, `ctl-${digest}.sock`);
}

// Denetim soketi kaniti: veri klasorunde 0600 ctl.key. Ayni OS kullanicisindaki her surec sokete
// baglanabilir (Landlock ABI < 6 Unix soket baglantisini kisitlamaz); bootstrap ve stop yalniz bu dosyayi
// OKUYABILEN cagirana yanit verir. `tuval kafes` icindeki ajan veri klasorunu okuyamaz.
function controlKeyPath(dataDir = common.dataDir()) { return path.join(path.resolve(dataDir), 'ctl.key'); }
function readControlKey(dataDir, { create = false } = {}) {
  const p = controlKeyPath(dataDir);
  const ok = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  const check = () => {
    // O_NOFOLLOW ile ac, denetimi AYNI tanitici uzerinde yap (yol ile okuma arasinda degistirme yarisi yok).
    let fd;
    try { fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); } catch (e) {
      if (e.code === 'ELOOP') throw new Error('ctl.key guvenli degil (sembolik bag): ' + p);
      throw e;
    }
    try {
      const st = fs.fstatSync(fd);
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
      if (!st.isFile() || (uid >= 0 && st.uid !== uid) || (process.platform !== 'win32' && (st.mode & 0o077))) {
        throw new Error('ctl.key guvenli degil (sahip ya da izinler): ' + p);
      }
      const v = fs.readFileSync(fd, 'utf8').trim();
      if (!ok(v)) throw new Error('ctl.key bozuk: ' + p);
      return v;
    } finally { fs.closeSync(fd); }
  };
  try { return check(); } catch (e) {
    if (!create || e.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  // Atomik yayim: once gecici dosyaya tam yaz, sonra link ile adlandir (varsa EEXIST; okuyucu yarim dosya gormez).
  const tmp = p + '.' + crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(tmp, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  try { fs.linkSync(tmp, p); } catch (e) { if (e.code !== 'EEXIST') throw e; } finally { try { fs.unlinkSync(tmp); } catch { /* yok */ } }
  return check();
}
const CONTROL_KEYED = new Set(['bootstrap', 'stop']);

function requestControl(dataDir, action, { timeoutMs = 2500, platform = process.platform } = {}) {
  const sockPath = controlSocketPath(dataDir, platform);
  return new Promise((resolve, reject) => {
    if (platform !== 'win32' && !fs.existsSync(sockPath)) {
      const err = new Error('Kontrol soketi yok');
      err.code = 'ENOENT';
      reject(err);
      return;
    }
    let settled = false;
    let buf = '';
    const sock = net.createConnection(sockPath);
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* yok */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => {
      const err = new Error('Kontrol soketi zaman asimi');
      err.code = 'ETIMEDOUT';
      finish(err);
    }, timeoutMs);
    if (timer.unref) timer.unref();

    sock.setEncoding('utf8');
    let msg;
    try {
      msg = CONTROL_KEYED.has(action) ? { cmd: action, key: readControlKey(dataDir) } : { cmd: action };
    } catch (e) { finish(Object.assign(new Error('Denetim anahtari okunamadi: ' + e.message), { code: 'ECTLKEY' })); return; }
    sock.once('connect', () => {
      sock.write(JSON.stringify(msg) + '\n');
    });
    sock.on('data', (chunk) => {
      if (buf.length + chunk.length > 64 * 1024) {
        finish(new Error('Kontrol yaniti cok buyuk'));
        return;
      }
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line));
        } catch {
          finish(new Error('Gecersiz kontrol yaniti'));
        }
      }
    });
    sock.once('error', (err) => finish(err));
    sock.once('end', () => finish(new Error('Kontrol baglantisi yanitsiz kapandi')));
  });
}

async function createControlServer(app, opts = {}) {
  const dataDir = opts.dataDir || app.dir;
  const platform = opts.platform || process.platform;
  const sockPath = controlSocketPath(dataDir, platform);

  if (platform !== 'win32' && fs.existsSync(sockPath)) {
    // Mevcut soket canliysa ezme; olu ise temizle.
    let alive = false;
    try {
      await requestControl(dataDir, 'status', { timeoutMs: 500, platform });
      alive = true;
    } catch { alive = false; }
    if (alive) {
      throw Object.assign(new Error('Kontrol soketi zaten baska bir Tuval sureci tarafindan dinleniyor.'), { code: 'EADDRINUSE' });
    }
    try { fs.unlinkSync(sockPath); } catch { /* yok */ }
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const ctlKey = readControlKey(dataDir, { create: true });

  const srv = net.createServer((conn) => {
    conn.setEncoding('utf8');
    let buf = '';
    const killTimer = setTimeout(() => { try { conn.destroy(); } catch { /* yok */ } }, 3000);
    if (killTimer.unref) killTimer.unref();

    const reply = (obj, after) => {
      clearTimeout(killTimer);
      try {
        conn.end(JSON.stringify(obj) + '\n', after);
      } catch {
        if (after) after();
      }
    };

    conn.on('data', (chunk) => {
      if (buf.length + chunk.length > 4096) { conn.destroy(); return; }
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = '';
      conn.pause(); // tek istek: sonraki veri okunmaz
      let msg;
      try { msg = JSON.parse(line); } catch {
        reply({ ok: false, error: 'gecersiz_json' });
        return;
      }
      const cmd = msg && msg.cmd;
      if (CONTROL_KEYED.has(cmd)) {
        const given = msg && typeof msg.key === 'string' ? msg.key : '';
        if (Buffer.byteLength(given) !== ctlKey.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ctlKey))) {
          reply({ ok: false, error: 'kanit_gerekli' });
          return;
        }
      }
      if (cmd === 'status') {
        const addr = app.server.address();
        reply({
          ok: true,
          pid: process.pid,
          port: addr ? addr.port : null,
          tailscale: typeof app.tailscaleInfo === 'function' ? app.tailscaleInfo() : { enabled: false },
          browser: typeof app.browserInfo === 'function' ? app.browserInfo() : null,
          settings: app.settings ? { strictBash: Boolean(app.settings.strictBash) } : null,
        });
        return;
      }
      if (cmd === 'bootstrap') {
        try {
          const setupUrl = app.getSetupUrl();
          const addr = app.server.address();
          // GUVENLIK: setupUrl yalniz bu IPC yanitinda bellekten doner; loga ya da diske YAZILMAZ.
          reply({
            ok: true,
            pid: process.pid,
            port: addr ? addr.port : null,
            setupUrl,
            tailscale: typeof app.tailscaleInfo === 'function' ? app.tailscaleInfo() : { enabled: false },
          });
        } catch (e) {
          reply({ ok: false, error: (e && e.message) || 'bootstrap_hatasi' });
        }
        return;
      }
      if (cmd === 'stop') {
        reply({ ok: true, stopping: true }, () => {
          if (typeof opts.onStop === 'function') opts.onStop();
        });
        return;
      }
      reply({ ok: false, error: 'bilinmeyen_komut' });
    });
    conn.on('error', () => { clearTimeout(killTimer); });
  });

  // Soket dosyasi umask 077 ile olusur: listen ile chmod arasinda baska kullanicilarin baglanabilecegi pencere yok.
  const eskiMask = platform !== 'win32' ? process.umask(0o077) : null;
  srv.maxConnections = 16; // yarim istekle dosya tanitici tuketimini sinirla
  await new Promise((ok, fail) => {
    srv.once('error', (e) => { if (eskiMask !== null) process.umask(eskiMask); fail(e); });
    srv.listen(sockPath, () => {
      if (eskiMask !== null) process.umask(eskiMask);
      srv.removeAllListeners('error');
      if (platform !== 'win32') {
        try { fs.chmodSync(sockPath, 0o600); } catch { /* yok */ }
      }
      ok();
    });
  });

  return {
    sockPath,
    server: srv,
    close: () => new Promise((ok) => {
      srv.close(() => {
        if (platform !== 'win32') { try { fs.unlinkSync(sockPath); } catch { /* yok */ } }
        ok();
      });
    }),
  };
}

// PID dosyasindaki surec gercekten bir Tuval sunucusu mu? PID'ler yeniden kullanilir: dogrulanamayan surece
// (ilgisiz bir program) SIGTERM/SIGKILL gonderilmez. Linux'ta /proc/<pid>/cmdline okunur; okunamayan
// platformlarda (macOS/Windows) yalniz kontrol soketi ile durdurma yapilir.
// SIGUSR1 Node'da varsayilan olarak V8 denetcisini (127.0.0.1:9229) acar; ayni kullanicidaki her surec bu
// sinyali gonderebildigi icin servis denetcisiz baslatilir (destekleyen Node surumlerinde).
const NODE_FLAGS = process.allowedNodeEnvironmentFlags.has('--disable-sigusr1') ? ['--disable-sigusr1'] : [];
function isTuvalServerPid(pid, opts = {}) {
  const fsImpl = opts.fs || fs;
  try {
    const parts = fsImpl.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const script = path.resolve(opts.serverScript || SERVER_SCRIPT);
    const nodeOk = parts[0] === process.execPath || /^node(?:js)?(?:\.exe)?$/i.test(path.basename(parts[0] || ''));
    while (parts.length > 2 && parts[1] === '--disable-sigusr1') parts.splice(1, 1); // yalniz bilinen bayrak
    if (parts.length < 2 || !nodeOk || path.resolve(parts[1]) !== script) return false; // node [--disable-sigusr1] <server.js>
    if (opts.dataDir) {
      // Ayni betikle calisan BASKA veri klasorundeki Tuval servisine dokunma.
      const env = fsImpl.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      const d = env.find((x) => x.startsWith('TUVAL_DATA='));
      if (!d || path.resolve(d.slice('TUVAL_DATA='.length)) !== path.resolve(opts.dataDir)) return false;
    }
    return true;
  } catch { return false; }
}

function readPidFile(dataDir = common.dataDir()) {
  try {
    const n = Number.parseInt(fs.readFileSync(pidFilePath(dataDir), 'utf8').trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}

// --- Systemd user servisi ---

function systemdUnitPath(env = process.env, home = os.homedir()) {
  const cfgHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(cfgHome, 'systemd', 'user', SERVICE_UNIT);
}

function systemdEnv(env = process.env) {
  const out = Object.assign({}, env);
  if (!out.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    const candidate = `/run/user/${process.getuid()}`;
    try { if (fs.statSync(candidate).isDirectory()) out.XDG_RUNTIME_DIR = candidate; } catch { /* yok */ }
  }
  return out;
}

// GUVENLIK: Unit dosyasina token veya bootstrap anahtari ASLA yazilmaz.
function buildSystemdUnit(opts = {}) {
  const nodeExe = opts.nodeExe || process.execPath;
  const serverScript = opts.serverScript || SERVER_SCRIPT;
  const port = Number(opts.port) || 7788;
  const dataDir = opts.dataDir || common.DEFAULT_DATA;
  const tailscale = Boolean(opts.tailscale);
  const sikiBash = Boolean(opts.sikiBash);
  // systemd unit degerleri: kontrol karakteri (satir sonu vb.) reddedilir; \ " ve % (belirtec genisletme) kacislanir.
  const esc = (s) => {
    const v = String(s);
    if (/[\x00-\x1f\x7f]/.test(v)) throw Object.assign(new Error('systemd unit degeri kontrol karakteri iceremez: ' + JSON.stringify(v)), { code: 'BAD_UNIT_VALUE' });
    return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  };

  const lines = [
    '[Unit]',
    'Description=Tuval Pre-Code Visual Decision Gate',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    // ExecStart argumanlarinda systemd $VAR/${VAR} genisletir: $ -> $$.
    `ExecStart="${esc(nodeExe).replace(/\$/g, '$$$$')}" ${NODE_FLAGS.map(f => f + ' ').join('')}"${esc(serverScript).replace(/\$/g, '$$$$')}"`,
    'Environment="TUVAL_DAEMON=1"',
    `Environment="TUVAL_PORT=${port}"`,
    `Environment="TUVAL_DATA=${esc(dataDir)}"`,
  ];
  if (tailscale) lines.push('Environment="TUVAL_TAILSCALE=1"');
  if (sikiBash) lines.push('Environment="TUVAL_SIKI_BASH=1"');
  if (opts.browserPath) lines.push(`Environment="TUVAL_BROWSER=${esc(opts.browserPath)}"`);
  lines.push(
    'Restart=on-failure',
    'RestartSec=2',
    // mixed: ana surece SIGTERM (onizleme tarayicilarini duzgun kapatir), suresi dolunca TUM gruba SIGKILL;
    // ana surec coktugunde geride Chromium kalmaz.
    'KillMode=mixed',
    'TimeoutStopSec=10',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  );
  return lines.join('\n');
}

function systemdUnitStatus(opts = {}) {
  const sd = checkSystemdUser(opts);
  const unitFile = systemdUnitPath(opts.env, opts.home);
  const installed = fs.existsSync(unitFile);
  if (!sd.available) {
    return { available: false, installed, active: false, enabled: false, linger: sd.linger, unitFile, reason: sd.reason };
  }
  const exec = opts.execFileSync || execFileSync;
  const runEnv = systemdEnv(opts.env);
  let active = false;
  let enabled = false;
  try {
    const a = String(exec('systemctl', ['--user', 'is-active', SERVICE_UNIT], { env: runEnv, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }) || '').trim();
    active = a === 'active';
  } catch { active = false; }
  try {
    const e = String(exec('systemctl', ['--user', 'is-enabled', SERVICE_UNIT], { env: runEnv, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }) || '').trim();
    enabled = e === 'enabled';
  } catch { enabled = false; }
  return { available: true, installed, active, enabled, linger: sd.linger, unitFile, state: sd.state };
}

async function waitControlReady(dataDir, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      return await requestControl(dataDir, 'status', { timeoutMs: 1000 });
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw lastErr || new Error('Tuval arka plan servisi zamaninda hazir olmadi.');
}

async function installSystemdService(opts = {}) {
  const sd = checkSystemdUser(opts);
  if (!sd.available) {
    throw Object.assign(new Error('systemd --user bu ortamda kullanilamiyor; `tuval --daemon` (detached daemon) yontemini kullanin.'), { code: 'NO_SYSTEMD' });
  }
  const unitFile = systemdUnitPath(opts.env, opts.home);
  const dataDir = opts.dataDir || common.dataDir();
  const content = buildSystemdUnit({ ...opts, dataDir });
  fs.mkdirSync(path.dirname(unitFile), { recursive: true });
  fs.writeFileSync(unitFile, content, { mode: 0o600 });

  const exec = opts.execFileSync || execFileSync;
  const runEnv = systemdEnv(opts.env);
  exec('systemctl', ['--user', 'daemon-reload'], { env: runEnv, stdio: 'pipe', timeout: 10000 });
  exec('systemctl', ['--user', 'enable', '--now', SERVICE_UNIT], { env: runEnv, stdio: 'pipe', timeout: 15000 });
  // Yeni unit ayarlari (port/tailscale) her yeniden kurulumda gecerli olsun diye restart uygula.
  exec('systemctl', ['--user', 'restart', SERVICE_UNIT], { env: runEnv, stdio: 'pipe', timeout: 15000 });

  const st = opts.skipWait ? null : await waitControlReady(dataDir, 8000);
  return { backend: 'systemd', unitFile, linger: sd.linger, status: st };
}

function uninstallSystemdService(opts = {}) {
  const sd = checkSystemdUser(opts);
  const unitFile = systemdUnitPath(opts.env, opts.home);
  const exec = opts.execFileSync || execFileSync;
  const runEnv = systemdEnv(opts.env);
  if (sd.available && fs.existsSync(unitFile)) {
    try { exec('systemctl', ['--user', 'disable', '--now', SERVICE_UNIT], { env: runEnv, stdio: 'pipe', timeout: 10000 }); } catch { /* yok */ }
  }
  const existed = fs.existsSync(unitFile);
  if (existed) fs.unlinkSync(unitFile);
  if (sd.available) {
    try { exec('systemctl', ['--user', 'daemon-reload'], { env: runEnv, stdio: 'pipe', timeout: 10000 }); } catch { /* yok */ }
  }
  return { removed: existed, unitFile };
}

// --- Detached daemon yontemi (systemd olmayan ya da --daemon istenen ortamlar icin) ---

// Calisan servisin (kontrol soketi status yaniti) istenen guvenlik yapilandirmasiyla ayni olup olmadigi.
function configMatches(status, want) {
  const ts = Boolean(status && status.tailscale && status.tailscale.enabled);
  const siki = Boolean(status && status.settings && status.settings.strictBash);
  return ts === Boolean(want.tailscale) && siki === Boolean(want.sikiBash);
}

async function startDaemon(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || common.dataDir());
  const port = Number(opts.port) || Number(process.env.TUVAL_PORT) || 7788;
  const tailscale = Boolean(opts.tailscale);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // Zaten calisan bir kontrol soketi varsa ve tailscale istegi uyumluyorsa mevcut sureci kullan.
  try {
    const existing = await requestControl(dataDir, 'status', { timeoutMs: 1000 });
    if (existing && existing.ok) {
      if (!configMatches(existing, { tailscale, sikiBash: opts.sikiBash })) {
        await stopDaemon({ dataDir });
      } else {
        return { backend: 'daemon', alreadyRunning: true, pid: existing.pid, port: existing.port, tailscale: existing.tailscale };
      }
    }
  } catch { /* calismiyor */ }

  const logFile = logFilePath(dataDir);
  const logFd = fs.openSync(logFile, 'a', 0o600);
  const childEnv = Object.assign({}, opts.env || process.env, {
    TUVAL_DAEMON: '1',
    TUVAL_READY_FD: '3',
    TUVAL_PORT: String(port),
    TUVAL_DATA: dataDir,
  });
  if (tailscale) childEnv.TUVAL_TAILSCALE = '1';
  else delete childEnv.TUVAL_TAILSCALE;
  if (opts.sikiBash) childEnv.TUVAL_SIKI_BASH = '1';
  else delete childEnv.TUVAL_SIKI_BASH;

  let child;
  try {
    child = spawn(opts.nodeExe || process.execPath, [...NODE_FLAGS, opts.serverScript || SERVER_SCRIPT], {
      env: childEnv,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd, 'pipe'],
    });
  } finally {
    try { fs.closeSync(logFd); } catch { /* yok */ }
  }

  const readyPipe = child.stdio[3];
  const ready = await new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { readyPipe && readyPipe.destroy(); } catch { /* yok */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('Arka plan servisi 8 sn icinde hazir sinyali vermedi.')), 8000);
    if (timer.unref) timer.unref();
    if (readyPipe) {
      readyPipe.setEncoding('utf8');
      readyPipe.on('data', (chunk) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          try {
            const parsed = JSON.parse(buf.slice(0, nl));
            if (parsed && parsed.ok) finish(null, parsed);
            else finish(Object.assign(new Error((parsed && parsed.error) || 'Servis baslatilamadi'), { code: parsed && parsed.code }));
          } catch {
            finish(new Error('Gecersiz hazirlik mesaji'));
          }
        }
      });
    }
    child.once('error', (err) => finish(err));
    child.once('exit', (code) => finish(new Error(`Arka plan sureci erken kapandi (cikis kodu: ${code}). Log: ${logFile}`)));
  });

  fs.writeFileSync(pidFilePath(dataDir), String(child.pid) + '\n', { mode: 0o600 });
  child.unref();
  return {
    backend: 'daemon',
    alreadyRunning: false,
    pid: child.pid,
    port: ready.port,
    tailscale: ready.tailscale,
    logFile,
  };
}

async function stopDaemon(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || common.dataDir());
  let stopped = false;
  try {
    const r = await requestControl(dataDir, 'stop', { timeoutMs: 2000 });
    if (r && r.ok) stopped = true;
  } catch { /* kontrol soketi yanit vermedi */ }

  const pid = readPidFile(dataDir);
  if (pid && pidAlive(pid) && isTuvalServerPid(pid, { dataDir })) {
    if (!stopped) {
      try { process.kill(pid, 'SIGTERM'); stopped = true; } catch { /* yok */ }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && pidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 80));
    }
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); stopped = true; } catch { /* yok */ }
    }
  }
  try { fs.unlinkSync(pidFilePath(dataDir)); } catch { /* yok */ }
  return { stopped, pid };
}

async function serviceStatus(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || common.dataDir());
  const sd = systemdUnitStatus(opts);
  let control = null;
  try { control = await requestControl(dataDir, 'status', { timeoutMs: 1200 }); } catch { control = null; }
  const pidFromFile = readPidFile(dataDir);
  const daemonPidAlive = pidFromFile ? pidAlive(pidFromFile) : false;

  const running = Boolean((control && control.ok) || sd.active || daemonPidAlive);
  const backend = sd.active ? 'systemd' : ((control && control.ok) || daemonPidAlive ? 'daemon' : (sd.installed ? 'systemd-stopped' : 'none'));
  return {
    running,
    backend,
    pid: (control && control.pid) || (daemonPidAlive ? pidFromFile : null),
    port: (control && control.port) || null,
    tailscale: (control && control.tailscale) || { enabled: false },
    browser: (control && control.browser) || null,
    systemd: sd,
  };
}

// systemd kurulu ve kullanilabilirse systemd ile, degilse detached daemon ile baslatir.
// Baslatma/yeniden kullanim sonrasi calisan servisin GERCEK durumu istenenle dogrulanir (systemd drop-in'i, eski
// surec ya da baska porttaki servis "basarili" sayilmasin). Uyusmazlik hata olarak doner; sessiz basari yok.
async function ensureBackgroundService(opts = {}) {
  const res = await ensureBackgroundServiceInner(opts);
  const dataDir = path.resolve(opts.dataDir || common.dataDir());
  const st = await (opts.requestControl || requestControl)(dataDir, 'status', { timeoutMs: 2500 });
  const port = Number(opts.port) || Number(process.env.TUVAL_PORT) || 7788;
  if (!st || !st.ok || !configMatches(st, { tailscale: opts.tailscale, sikiBash: opts.sikiBash }) || st.port !== port) {
    throw Object.assign(new Error('Calisan Tuval servisi istenen yapilandirmayla eslesmiyor (port ' + (st && st.port) +
      ', Tailscale ' + Boolean(st && st.tailscale && st.tailscale.enabled) + ', siki Bash ' + Boolean(st && st.settings && st.settings.strictBash) +
      '). Servis yerel ayarlarla (ornegin systemd drop-in) degistirilmis olabilir: tuval service status / tuval stop'), { code: 'CONFIG_MISMATCH' });
  }
  return res;
}

async function ensureBackgroundServiceInner(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || common.dataDir());
  const sd = systemdUnitStatus(opts);
  if (sd.available && sd.installed) {
    const exec = opts.execFileSync || execFileSync;
    const runEnv = systemdEnv(opts.env);
    // Unit istenen yapilandirmayla (Tailscale ACIK/KAPALI, siki Bash) uyusmuyorsa guncelle: bayraksiz `tuval`
    // onceki bir --tailscale kurulumunu acik BIRAKMAZ, --siki-bash sessizce dusmez.
    {
      const currentUnit = fs.readFileSync(sd.unitFile, 'utf8');
      if (currentUnit.includes('TUVAL_TAILSCALE=1') !== Boolean(opts.tailscale) ||
          currentUnit.includes('TUVAL_SIKI_BASH=1') !== Boolean(opts.sikiBash)) {
        await installSystemdService({ ...opts, dataDir });
        const st = await requestControl(dataDir, 'status', { timeoutMs: 2000 });
        return { backend: 'systemd', alreadyRunning: false, pid: st.pid, port: st.port, tailscale: st.tailscale, linger: sd.linger };
      }
    }
    if (!sd.active) {
      exec('systemctl', ['--user', 'start', SERVICE_UNIT], { env: runEnv, stdio: 'pipe', timeout: 15000 });
    }
    const st = await waitControlReady(dataDir, 8000);
    return { backend: 'systemd', alreadyRunning: sd.active, pid: st.pid, port: st.port, tailscale: st.tailscale, linger: sd.linger };
  }
  return startDaemon({ ...opts, dataDir });
}

async function stopBackgroundService(opts = {}) {
  const sd = systemdUnitStatus(opts);
  const exec = opts.execFileSync || execFileSync;
  const runEnv = systemdEnv(opts.env);
  let systemdStopped = false;
  if (sd.available && sd.active) {
    exec('systemctl', ['--user', 'stop', SERVICE_UNIT], { env: runEnv, stdio: 'pipe', timeout: 10000 });
    systemdStopped = true;
  }
  const dm = await stopDaemon(opts);
  return { stopped: systemdStopped || dm.stopped, backend: systemdStopped ? 'systemd' : 'daemon' };
}

module.exports = {
  SERVICE_UNIT,
  pidFilePath,
  logFilePath,
  controlSocketPath,
  requestControl,
  readControlKey,
  controlKeyPath,
  createControlServer,
  configMatches,
  isTuvalServerPid,
  buildSystemdUnit,
  systemdUnitPath,
  systemdUnitStatus,
  installSystemdService,
  uninstallSystemdService,
  startDaemon,
  stopDaemon,
  serviceStatus,
  ensureBackgroundService,
  stopBackgroundService,
};
