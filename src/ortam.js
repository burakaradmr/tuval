'use strict';
// Platform, headless/SSH ortami, systemd user ve Linux Chromium sandbox teshisi.
// Salt-okunur yardimcilar: sistem ayarlarina dokunmaz, Chromium sandbox'ini ASLA kapatmaz.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function readTrim(file, fsImpl = fs) {
  try { return fsImpl.readFileSync(file, 'utf8').trim(); } catch { return null; }
}

function parseSshConnection(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 4) return null;
  const [clientIp, clientPort, serverIp, serverPort] = parts;
  if (!serverIp || !/^\d{1,5}$/.test(serverPort)) return null;
  return {
    clientIp,
    clientPort: /^\d{1,5}$/.test(clientPort) ? Number(clientPort) : null,
    serverIp,
    serverPort: Number(serverPort),
  };
}

function parseOsPrettyName(platform, fsImpl = fs) {
  if (platform === 'linux') {
    const raw = readTrim('/etc/os-release', fsImpl);
    if (raw) {
      const m = raw.match(/^PRETTY_NAME=(?:"([^"]+)"|'([^']+)'|([^\r\n]+))/m);
      const val = m && (m[1] || m[2] || m[3]);
      if (val) return val.trim();
    }
  }
  return `${os.type()} ${os.release()}`;
}

function detectEnvironment(opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const env = opts.env || process.env;
  const fsImpl = opts.fs || fs;
  const isTTY = opts.isTTY !== undefined ? Boolean(opts.isTTY) : Boolean(process.stdout && process.stdout.isTTY);

  const sshInfo = parseSshConnection(env.SSH_CONNECTION);
  const isSsh = Boolean(sshInfo || (env.SSH_CLIENT && String(env.SSH_CLIENT).trim()) || (env.SSH_TTY && String(env.SSH_TTY).trim()));

  const display = typeof env.DISPLAY === 'string' ? env.DISPLAY.trim() : '';
  const wayland = typeof env.WAYLAND_DISPLAY === 'string' ? env.WAYLAND_DISPLAY.trim() : '';
  const hasDisplay = platform === 'win32' || platform === 'darwin'
    ? (!isSsh && env.CI !== 'true')
    : Boolean(display || wayland);

  let headless;
  if (env.TUVAL_HEADLESS === '1') headless = true;
  else if (env.TUVAL_HEADLESS === '0') headless = false;
  else headless = !hasDisplay || env.CI === 'true';

  let isWsl = false;
  let isContainer = false;
  if (platform === 'linux') {
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) isWsl = true;
    else {
      const procVer = readTrim('/proc/version', fsImpl);
      if (procVer && /microsoft|wsl/i.test(procVer)) isWsl = true;
    }
    try {
      isContainer = Boolean(env.container) || fsImpl.existsSync('/.dockerenv') || fsImpl.existsSync('/run/.containerenv');
    } catch { isContainer = false; }
  }

  return {
    platform,
    arch,
    isSsh,
    sshInfo,
    hasDisplay,
    headless,
    isWsl,
    isContainer,
    isTTY,
    osPrettyName: parseOsPrettyName(platform, fsImpl),
  };
}

function checkSystemdUser(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'linux') return { available: false, state: null, linger: null, reason: 'not-linux' };
  const exec = opts.execFileSync || execFileSync;
  const env = opts.env || process.env;
  const uid = opts.uid !== undefined ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const runEnv = Object.assign({}, env);
  if (!runEnv.XDG_RUNTIME_DIR && uid != null && uid >= 0) {
    const candidate = `/run/user/${uid}`;
    try { if (fs.statSync(candidate).isDirectory()) runEnv.XDG_RUNTIME_DIR = candidate; } catch { /* yok */ }
  }

  let available = false;
  let state = null;
  let reason = null;
  try {
    const ver = String(exec('systemctl', ['--user', 'show', '--property=SystemState', '--value'], {
      env: runEnv, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
    }) || '').trim();
    state = ver || 'running';
    available = state !== 'offline';
  } catch (e) {
    reason = (e && e.code === 'ENOENT') ? 'no-systemctl' : 'bus-unavailable';
  }

  let linger = null;
  if (available) {
    let user = env.USER || '';
    if (!user) { try { user = os.userInfo().username; } catch { user = ''; } }
    if (user) {
      try {
        const out = String(exec('loginctl', ['show-user', user, '-p', 'Linger', '--value'], {
          env: runEnv, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
        }) || '').trim().toLowerCase();
        if (out === 'yes' || out === 'no') linger = out === 'yes';
      } catch { /* loginctl erisilemez olabilir */ }
    }
  }

  return { available, state, linger, reason };
}

// Ubuntu 23.10+ / 24.04 AppArmor unprivileged userns kisitlamasinda /etc/apparmor.d altinda
// ikili yol icin `userns` profili tanimli mi (salt-okunur kontrol)?
function hasAppArmorUsernsProfile(exePath, opts = {}) {
  const fsImpl = opts.fs || fs;
  const dir = opts.apparmorDir || '/etc/apparmor.d';
  if (!exePath || typeof exePath !== 'string') return false;
  let real = exePath;
  try { real = fsImpl.realpathSync(exePath); } catch { /* ayni kalsin */ }
  let entries;
  try { entries = fsImpl.readdirSync(dir); } catch { return false; }
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const st = fsImpl.statSync(full);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const content = fsImpl.readFileSync(full, 'utf8');
      if (!/\buserns\b/.test(content)) continue;
      if (content.includes(real) || content.includes(exePath)) return true;
    } catch { /* okunamayan profil atlanir */ }
  }
  return false;
}

function checkLinuxSandbox(opts = {}) {
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fs || fs;
  const uid = opts.uid !== undefined ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (platform !== 'linux') {
    return { supported: true, usernsClone: null, apparmorRestricted: false, uid };
  }
  const cloneRaw = readTrim('/proc/sys/kernel/unprivileged_userns_clone', fsImpl);
  const aaRaw = readTrim('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', fsImpl);
  const usernsClone = cloneRaw === null ? null : cloneRaw !== '0';
  const apparmorRestricted = aaRaw === '1';
  return {
    supported: usernsClone !== false,
    usernsClone,
    apparmorRestricted,
    uid,
  };
}

module.exports = {
  detectEnvironment,
  parseSshConnection,
  checkSystemdUser,
  checkLinuxSandbox,
  hasAppArmorUsernsProfile,
};
