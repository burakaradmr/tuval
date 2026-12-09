'use strict';
// Tarayici kesfi, eksik sistem kutuphanesi tespiti (ldd) ve sudo gerektirmeyen
// dogrulanmis (HTTPS Google kaynagi + sabitlenmis SHA-256) Chromium (Chrome for Testing) kurulumu.
// GUVENLIK: Chromium sandbox'i ASLA otomatik kapatilmaz.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkLinuxSandbox, hasAppArmorUsernsProfile } = require('./ortam');

// Resmi Google Chrome for Testing surumu ve kriptografik SHA-256 ozetleri.
const PINNED_CFT = Object.freeze({
  version: '158.0.8127.107',
  allowedHost: 'storage.googleapis.com',
  allowedPathPrefix: '/chrome-for-testing-public/',
  maxBytes: 300 * 1024 * 1024,
  artifacts: Object.freeze({
    'linux-x64': Object.freeze({
      platformDir: 'chrome-linux64',
      relExe: 'chrome-linux64/chrome',
      url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux64/chrome-linux64.zip',
      sha256: '6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7',
      size: 208053173,
    }),
    'linux-arm64': Object.freeze({
      platformDir: 'chrome-linux-arm64',
      relExe: 'chrome-linux-arm64/chrome',
      url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux-arm64/chrome-linux-arm64.zip',
      sha256: '18368baabebfa6cef247752a0c2778f431ed03c3940f64befea8b8fe2cee6d10',
      size: 205800827,
    }),
    'darwin-arm64': Object.freeze({
      platformDir: 'chrome-mac-arm64',
      relExe: 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/mac-arm64/chrome-mac-arm64.zip',
      sha256: 'e4d6b2ed13ff288fc7500bb6e7398a20c173e74457f8514c0fb930811952f300',
      size: 200359156,
    }),
    'darwin-x64': Object.freeze({
      platformDir: 'chrome-mac-x64',
      relExe: 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/mac-x64/chrome-mac-x64.zip',
      sha256: '49db2fdd120d18f9ca856ddffd1c99e4308ae839e52898c44e1652b0b65a686e',
      size: 213038890,
    }),
    'win32-x64': Object.freeze({
      platformDir: 'chrome-win64',
      relExe: 'chrome-win64/chrome.exe',
      url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/win64/chrome-win64.zip',
      sha256: 'd0a7815ae8a34213d3ebf1a212f012b19465d85d2d1518158e3fe27126214337',
      size: 215816316,
    }),
  }),
});

// Eksik .so kutuphaneleri icin Ubuntu 24.04 / Debian paket eslemesi (bilgilendirme amacli, sudo calistirmaz).
const LIB_PACKAGES = Object.freeze({
  'libnss3.so': 'libnss3',
  'libnssutil3.so': 'libnss3',
  'libsmime3.so': 'libnss3',
  'libnspr4.so': 'libnspr4',
  'libatk-1.0.so.0': 'libatk1.0-0t64',
  'libatk-bridge-2.0.so.0': 'libatk-bridge2.0-0t64',
  'libcups.so.2': 'libcups2t64',
  'libdrm.so.2': 'libdrm2',
  'libxkbcommon.so.0': 'libxkbcommon0',
  'libXcomposite.so.1': 'libxcomposite1',
  'libXdamage.so.1': 'libxdamage1',
  'libXfixes.so.3': 'libxfixes3',
  'libXrandr.so.2': 'libxrandr2',
  'libX11.so.6': 'libx11-6',
  'libXext.so.6': 'libxext6',
  'libxcb.so.1': 'libxcb1',
  'libgbm.so.1': 'libgbm1',
  'libasound.so.2': 'libasound2t64',
  'libpango-1.0.so.0': 'libpango-1.0-0',
  'libcairo.so.2': 'libcairo2',
  'libatspi.so.0': 'libatspi2.0-0t64',
  'libgtk-3.so.0': 'libgtk-3-0t64',
});

function defaultBrowsersDir(env = process.env, home = os.homedir()) {
  // TUVAL_DATA'nin ust klasorunden TURETILMEZ (S10 denetimi): TUVAL_DATA=/tmp/x herkesin yazabildigi /tmp/browsers'a
  // dusuyordu; baska bir yerel kullanici oraya calistirilabilir dosya koyabilirdi.
  if (env.TUVAL_BROWSERS_DIR) return path.resolve(env.TUVAL_BROWSERS_DIR);
  return path.join(home, '.tuval', 'browsers');
}

// Yonetilen (Tuval'in indirdigi) tarayici yolu guvenli mi? POSIX'te kok klasorden calistirilabilir dosyaya kadar her
// parca: symlink degil, sahibi bu kullanici (ya da root), grup/digerleri yazamaz. Aksi halde aday KULLANILMAZ.
function managedPathSafe(baseDir, exePath, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return true;
  const fsImpl = opts.fs || fs;
  const uid = typeof opts.uid === 'number' ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  const base = path.resolve(baseDir);
  const rel = path.relative(base, path.resolve(exePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cur = base;
  const parts = ['', ...rel.split(path.sep)];
  for (const part of parts) {
    if (part) cur = path.join(cur, part);
    let st;
    try { st = fsImpl.lstatSync(cur); } catch { return false; }
    if (st.isSymbolicLink()) return false;
    if (uid >= 0 && st.uid !== uid && st.uid !== 0) return false;
    if ((st.mode & 0o022) !== 0) return false;
  }
  return true;
}

function isFile(p, fsImpl = fs) {
  if (!p || typeof p !== 'string') return false;
  try { return fsImpl.statSync(p).isFile(); } catch { return false; }
}

function findInPath(names, env = process.env, fsImpl = fs) {
  const out = [];
  const rawPath = String(env.PATH || env.Path || '');
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const d of dirs) {
      const full = path.join(d, name);
      if (isFile(full, fsImpl)) { out.push(full); break; }
    }
  }
  return out;
}

function scanCacheDirs(baseDir, subPatterns, fsImpl = fs) {
  const out = [];
  let entries;
  try { entries = fsImpl.readdirSync(baseDir); } catch { return out; }
  // En yeni surum once gelsin diye ters alfabetik sirala.
  entries.sort().reverse();
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    for (const rel of subPatterns) {
      const candidate = path.join(baseDir, entry, rel);
      if (isFile(candidate, fsImpl)) out.push(candidate);
    }
  }
  return out;
}

function discoverBrowsers(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const home = opts.home || os.homedir();
  const fsImpl = opts.fs || fs;
  const browsersDir = opts.browsersDir || defaultBrowsersDir(env, home);

  // TUVAL_BROWSER acikca verilmisse YALNIZ ona bakilir (deterministik davranis).
  if (typeof env.TUVAL_BROWSER === 'string' && env.TUVAL_BROWSER.trim()) {
    const custom = env.TUVAL_BROWSER.trim();
    return isFile(custom, fsImpl)
      ? [{ path: custom, source: 'env', label: path.basename(custom) }]
      : [];
  }

  const seen = new Set();
  const seenReal = new Set();
  const list = [];
  const add = (p, source) => {
    if (!isFile(p, fsImpl)) return;
    const norm = platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    if (seen.has(norm)) return;
    let real = norm;
    try {
      const rp = fsImpl.realpathSync(p);
      real = platform === 'win32' ? rp.toLowerCase() : rp;
    } catch { /* ayni kalsin */ }
    if (seenReal.has(real)) return;
    seen.add(norm);
    seenReal.add(real);
    list.push({ path: p, source, label: path.basename(p) });
  };

  if (platform === 'win32') {
    const pf86 = env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
    const pf = env.ProgramFiles || 'C:/Program Files';
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    for (const base of [pf86, pf, local]) {
      add(path.join(base, 'Microsoft/Edge/Application/msedge.exe'), 'system');
      add(path.join(base, 'Google/Chrome/Application/chrome.exe'), 'system');
      add(path.join(base, 'BraveSoftware/Brave-Browser/Application/brave.exe'), 'system');
      add(path.join(base, 'Chromium/Application/chrome.exe'), 'system');
    }
    for (const p of findInPath(['msedge.exe', 'chrome.exe', 'brave.exe'], env, fsImpl)) add(p, 'path');
  } else if (platform === 'darwin') {
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      add(path.join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome'), 'system');
      add(path.join(base, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'), 'system');
      add(path.join(base, 'Brave Browser.app/Contents/MacOS/Brave Browser'), 'system');
      add(path.join(base, 'Chromium.app/Contents/MacOS/Chromium'), 'system');
    }
  } else {
    // Linux / diger POSIX: once sistem tarayicilari (AppArmor userns profilleri sistem paketlerindedir).
    const sysPaths = [
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/brave-browser',
      '/usr/bin/brave-browser-stable',
      '/opt/brave.com/brave/brave',
      '/usr/bin/vivaldi',
      '/usr/bin/vivaldi-stable',
    ];
    for (const p of sysPaths) add(p, 'system');
    for (const p of findInPath([
      'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable',
      'chromium', 'chromium-browser', 'brave-browser', 'brave-browser-stable', 'vivaldi',
    ], env, fsImpl)) {
      add(p, 'path');
    }
  }

  // Tuval'in kullanici alanina kurdugu tarayici (~/.tuval/browsers)
  const tuvalPatterns = [
    'chrome-linux64/chrome',
    'chrome-linux-arm64/chrome',
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-win64/chrome.exe',
    'chrome-win32/chrome.exe',
  ];
  for (const p of scanCacheDirs(browsersDir, tuvalPatterns, fsImpl)) if (managedPathSafe(browsersDir, p, { fs: fsImpl, platform: opts.platform })) add(p, 'tuval');

  // Mevcut Playwright / Puppeteer kullanici onbellekleri (ek indirme yapmadan yeniden kullanim)
  const cacheRoot = env.XDG_CACHE_HOME || (platform === 'darwin'
    ? path.join(home, 'Library', 'Caches')
    : platform === 'win32'
      ? (env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
      : path.join(home, '.cache'));

  const pwDirs = platform === 'win32'
    ? [path.join(cacheRoot, 'ms-playwright')]
    : [path.join(cacheRoot, 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')];
  for (const pw of pwDirs) {
    for (const p of scanCacheDirs(pw, [
      'chrome-linux64/chrome',
      'chrome-linux/chrome',
      'chrome-linux-arm64/chrome',
      'chrome-headless-shell-linux64/chrome-headless-shell',
      'chrome-headless-shell-linux-arm64/chrome-headless-shell',
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      'chrome-win/chrome.exe',
      'chrome-win64/chrome.exe',
    ], fsImpl)) add(p, 'playwright');
  }

  const pupDirs = [path.join(cacheRoot, 'puppeteer', 'chrome'), path.join(home, '.cache', 'puppeteer', 'chrome')];
  for (const pd of pupDirs) {
    for (const p of scanCacheDirs(pd, [
      'chrome-linux64/chrome',
      'chrome-linux-arm64/chrome',
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-win64/chrome.exe',
    ], fsImpl)) add(p, 'puppeteer');
  }

  return list;
}

function isElfFile(file, fsImpl = fs) {
  let fd;
  try {
    fd = fsImpl.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    const n = fsImpl.readSync(fd, buf, 0, 4, 0);
    return n === 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch { /* yok */ } }
  }
}

// Linux sarmalayici betiklerinin (/usr/bin/brave-browser, /usr/bin/google-chrome vb.) altindaki gercek ELF ikilisini bulur.
function resolveLinuxBinary(exePath, fsImpl = fs) {
  if (!exePath || typeof exePath !== 'string') return null;
  let real = exePath;
  try { real = fsImpl.realpathSync(exePath); } catch { /* ayni kalsin */ }
  if (isElfFile(real, fsImpl)) return real;
  const dir = path.dirname(real);
  for (const name of ['chrome', 'brave', 'msedge', 'chromium', 'vivaldi-bin', 'chrome-headless-shell']) {
    const sibling = path.join(dir, name);
    if (isElfFile(sibling, fsImpl)) return sibling;
  }
  return null;
}

function parseLddMissing(lddOutput) {
  const missing = [];
  const seen = new Set();
  for (const line of String(lddOutput || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([^\s=>]+)\s*=>\s*not found\b/);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      missing.push(m[1]);
    }
  }
  return missing;
}

function checkMissingLibraries(exePath, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'linux' || !exePath) return { checked: false, elfPath: null, missing: [], packages: [] };
  const fsImpl = opts.fs || fs;
  const exec = opts.execFileSync || execFileSync;
  const elfPath = opts.elfPath !== undefined ? opts.elfPath : resolveLinuxBinary(exePath, fsImpl);
  if (!elfPath) return { checked: false, elfPath: null, missing: [], packages: [] };

  try {
    const out = String(exec('ldd', [elfPath], {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '');
    const missing = parseLddMissing(out);
    const packages = [...new Set(missing.map((lib) => LIB_PACKAGES[lib]).filter(Boolean))];
    return { checked: true, elfPath, missing, packages };
  } catch {
    return { checked: false, elfPath, missing: [], packages: [] };
  }
}

// Tek bir adayin kullanilabilirligini (eksik kutuphane + Linux userns/AppArmor sandbox kisiti) degerlendirir.
// GUVENLIK: Sandbox'i ASLA kapatmaz; yalniz kullanilabilir aday secer veya acik teshis doner.
function inspectCandidate(candidate, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsImpl = opts.fs || fs;
  const uid = opts.uid !== undefined ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  const libs = checkMissingLibraries(candidate.path, { platform, fs: fsImpl, execFileSync: opts.execFileSync });
  if (libs.missing.length > 0) {
    return { ...candidate, usable: false, reasonCode: 'missing_libs', libs, sandboxBlocked: false };
  }
  if (platform === 'linux' && env.TUVAL_BROWSER_NO_SANDBOX !== '1' && uid !== 0) {
    const sb = opts.sandboxInfo || checkLinuxSandbox({ platform, fs: fsImpl, uid });
    if (sb.usernsClone === false) {
      return { ...candidate, usable: false, reasonCode: 'sandbox_unavailable', libs, sandboxBlocked: true };
    }
    if (sb.apparmorRestricted) {
      const targetBin = libs.elfPath || candidate.path;
      // TUVAL_BROWSER acikca verilmisse kullanicinin verdigi ikiliyi engelleme (sarmalayici testleri icin).
      if (candidate.source !== 'env' && !hasAppArmorUsernsProfile(targetBin, { fs: fsImpl, apparmorDir: opts.apparmorDir })) {
        return { ...candidate, usable: false, reasonCode: 'sandbox_unavailable', libs, sandboxBlocked: true };
      }
    }
  }
  return { ...candidate, usable: true, reasonCode: null, libs, sandboxBlocked: false };
}

function browserStatus(opts = {}) {
  const candidates = discoverBrowsers(opts);
  if (!candidates.length) {
    return {
      available: false,
      mode: 'draft',
      path: null,
      source: null,
      reasonCode: 'no_browser',
      missingLibs: [],
      suggestedPackages: [],
      candidates: [],
    };
  }
  const sandboxInfo = (opts.platform || process.platform) === 'linux'
    ? checkLinuxSandbox({ platform: opts.platform, fs: opts.fs, uid: opts.uid })
    : null;
  const inspected = candidates.map((c) => inspectCandidate(c, { ...opts, sandboxInfo }));
  const chosen = inspected.find((c) => c.usable);
  if (chosen) {
    return {
      available: true,
      mode: 'visual',
      path: chosen.path,
      source: chosen.source,
      reasonCode: null,
      missingLibs: [],
      suggestedPackages: [],
      candidates: inspected,
    };
  }
  const first = inspected[0];
  return {
    available: false,
    mode: 'draft',
    path: null,
    rejectedPath: first.path,
    reasonCode: first.reasonCode || 'no_browser',
    missingLibs: first.libs ? first.libs.missing : [],
    suggestedPackages: first.libs ? first.libs.packages : [],
    candidates: inspected,
  };
}

function browserPath(opts = {}) {
  return browserStatus(opts).path;
}

// --- Sudo gerektirmeyen, kaynak ve SHA-256 butunluk dogrulamali Chromium kurulumu ---

function resolveArtifactKey(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  return null;
}

function verifyDownloadSource(rawUrl, policy = PINNED_CFT) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw Object.assign(new Error('Tarayici indirme adresi bos.'), { code: 'INVALID_SOURCE' });
  }
  let u;
  try { u = new URL(rawUrl); } catch {
    throw Object.assign(new Error('Gecersiz indirme URL\'si: ' + rawUrl), { code: 'INVALID_SOURCE' });
  }
  if (u.protocol !== 'https:') {
    throw Object.assign(new Error('Tarayici indirmesi YALNIZ HTTPS uzerinden yapilabilir: ' + u.protocol), { code: 'UNTRUSTED_SOURCE' });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error('Indirme URL\'si kimlik bilgisi iceremez.'), { code: 'UNTRUSTED_SOURCE' });
  }
  if (u.hostname !== policy.allowedHost) {
    throw Object.assign(new Error(`Guvenilmeyen indirme sunucusu reddedildi: ${u.hostname} (izinli: ${policy.allowedHost})`), { code: 'UNTRUSTED_SOURCE' });
  }
  if (!u.pathname.startsWith(policy.allowedPathPrefix) || /%(?:2e|2f|5c)/i.test(u.pathname) || u.pathname.split('/').includes('..') || !u.pathname.endsWith('.zip')) {
    throw Object.assign(new Error('Guvenilmeyen indirme yolu reddedildi: ' + u.pathname), { code: 'UNTRUSTED_SOURCE' });
  }
  return u.toString();
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(na) || !/^[0-9a-f]{64}$/.test(nb)) return false;
  return crypto.timingSafeEqual(Buffer.from(na, 'utf8'), Buffer.from(nb, 'utf8'));
}

// Zip icindeki girdi adlarini cikarmadan once denetler (Zip-Slip / mutlak yol / ust dizin korumasi).
function validateZipEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw Object.assign(new Error('Arsiv bos veya okunamadi.'), { code: 'BAD_ARCHIVE' });
  }
  for (const raw of entries) {
    const name = String(raw || '');
    if (!name || /[\0]/.test(name)) {
      throw Object.assign(new Error('Arsivde gecersiz dosya adi.'), { code: 'UNSAFE_ARCHIVE_PATH' });
    }
    if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
      throw Object.assign(new Error('Arsivde mutlak yol reddedildi: ' + name.slice(0, 120)), { code: 'UNSAFE_ARCHIVE_PATH' });
    }
    const segs = name.replace(/\\/g, '/').split('/');
    if (segs.includes('..')) {
      throw Object.assign(new Error('Arsivde ust dizin (..) yolu reddedildi: ' + name.slice(0, 120)), { code: 'UNSAFE_ARCHIVE_PATH' });
    }
  }
}

function extractZipArchive(zipFile, destDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const exec = opts.execFileSync || execFileSync;

  if (platform !== 'win32') {
    // 1) unzip mevcutsa once -Z1 ile girdi adlarini dogrula, sonra cikar.
    let hasUnzip = false;
    try {
      const listing = String(exec('unzip', ['-Z1', zipFile], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000 }) || '');
      hasUnzip = true;
      validateZipEntries(listing.split(/\r?\n/).filter(Boolean));
      exec('unzip', ['-q', zipFile, '-d', destDir], { stdio: 'ignore', timeout: 180000 });
      return;
    } catch (e) {
      if (hasUnzip || (e && e.code && e.code !== 'ENOENT')) throw e;
    }
  }

  // 2) Python 3 guvenli cikarma (sudo'suz minimal Linux sistemlerde unzip olmayabilir; symlink ve Zip-Slip denetimli).
  const pyScript = [
    'import os, stat, sys, zipfile',
    'zf_path, dest = sys.argv[1], os.path.realpath(sys.argv[2])',
    'with zipfile.ZipFile(zf_path, "r") as zf:',
    '    infos = zf.infolist()',
    '    if not infos: raise RuntimeError("empty archive")',
    '    for info in infos:',
    '        n = info.filename.replace("\\\\", "/")',
    '        if n.startswith("/") or ":" in n or ".." in n.split("/"):',
    '            raise RuntimeError("unsafe path: " + n)',
    '        mode = (info.external_attr >> 16) & 0o170000',
    '        if mode == stat.S_IFLNK:',
    '            raise RuntimeError("symlink entry refused: " + n)',
    '        target = os.path.realpath(os.path.join(dest, n))',
    '        if target != dest and not target.startswith(dest + os.sep):',
    '            raise RuntimeError("path escape: " + n)',
    '    for info in infos:',
    '        out_path = zf.extract(info, dest)',
    '        perm = (info.external_attr >> 16) & 0o777',
    '        if perm and os.path.isfile(out_path):',
    '            os.chmod(out_path, perm)',
  ].join('\n');

  const pyCandidates = platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']];
  for (const [cmd, ...prefix] of pyCandidates) {
    try {
      exec(cmd, [...prefix, '-I', '-c', pyScript, zipFile, destDir], { stdio: 'pipe', timeout: 180000 });
      return;
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      const stderr = e && e.stderr ? String(e.stderr).trim() : (e && e.message) || 'arsiv hatasi';
      if (/unsafe path|path escape|symlink entry/i.test(stderr)) {
        throw Object.assign(new Error('Guvenli olmayan arsiv icerigi reddedildi: ' + stderr), { code: 'UNSAFE_ARCHIVE_PATH' });
      }
      throw e;
    }
  }

  if (platform === 'win32') {
    const ps = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$z = [System.IO.Compression.ZipFile]::OpenRead($args[0])',
      'try {',
      '  foreach ($e in $z.Entries) {',
      '    $n = $e.FullName -replace "\\\\", "/"',
      '    if ($n.StartsWith("/") -or $n.Contains(":") -or ($n -split "/" -contains "..")) { throw "Unsafe archive path: $n" }',
      '  }',
      '} finally { $z.Dispose() }',
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($args[0], $args[1])',
    ].join('; ');
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps, zipFile, destDir], { stdio: 'pipe', windowsHide: true, timeout: 180000 });
    return;
  }

  throw Object.assign(new Error('Zip arsivini acmak icin `unzip` veya `python3` bulunamadi.'), { code: 'NO_EXTRACTOR' });
}

async function downloadAndVerify(url, expectedSha256, destFile, opts = {}) {
  const policy = opts.policy || PINNED_CFT;
  const fetchImpl = opts.fetch || fetch;
  const expectedSize = opts.expectedSize;
  let currentUrl = verifyDownloadSource(url, policy);

  let res = null;
  for (let redirects = 0; redirects <= 5; redirects++) {
    res = await fetchImpl(currentUrl, { redirect: 'manual', signal: opts.signal || AbortSignal.timeout(300000) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers && res.headers.get ? res.headers.get('location') : null;
      if (!loc) throw Object.assign(new Error('Yonlendirme Location basligi eksik.'), { code: 'UNTRUSTED_SOURCE' });
      currentUrl = verifyDownloadSource(new URL(loc, currentUrl).toString(), policy);
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) {
    throw Object.assign(new Error('Tarayici indirilemedi: HTTP ' + (res ? res.status : 'yanit yok')), { code: 'DOWNLOAD_FAILED' });
  }

  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const fd = fs.openSync(destFile, 'wx', 0o600);
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > policy.maxBytes) {
        throw Object.assign(new Error('Indirilen arsiv izin verilen maksimum boyutu asti.'), { code: 'ARCHIVE_TOO_LARGE' });
      }
      hash.update(buf);
      fs.writeSync(fd, buf);
    }
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* yok */ }
    fs.rmSync(destFile, { force: true });
    throw e;
  }
  fs.closeSync(fd);

  if (expectedSize && bytes !== expectedSize) {
    fs.rmSync(destFile, { force: true });
    throw Object.assign(new Error(`Arsiv boyutu beklenenden farkli (beklenen: ${expectedSize}, alinan: ${bytes}).`), { code: 'INTEGRITY_MISMATCH' });
  }
  const actualSha256 = hash.digest('hex');
  if (!timingSafeHexEqual(actualSha256, expectedSha256)) {
    fs.rmSync(destFile, { force: true });
    throw Object.assign(
      new Error(`SHA-256 butunluk dogrulamasi BASARISIZ (beklenen: ${expectedSha256}, alinan: ${actualSha256}). Arsiv silindi.`),
      { code: 'INTEGRITY_MISMATCH' }
    );
  }
  return { bytes, sha256: actualSha256 };
}

async function installBrowser(opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const env = opts.env || process.env;
  const home = opts.home || os.homedir();
  const policy = opts.policy || PINNED_CFT;
  const key = opts.artifactKey || resolveArtifactKey(platform, arch);
  if (!key || !policy.artifacts[key]) {
    throw Object.assign(new Error(`Bu platform/mimari icin sabitlenmis Chromium paketi tanimli degil: ${platform}-${arch}`), { code: 'UNSUPPORTED_PLATFORM' });
  }

  const art = policy.artifacts[key];
  const browsersDir = opts.browsersDir || defaultBrowsersDir(env, home);
  const versionTag = `cft-${policy.version}-${key}`;
  const targetDir = path.join(browsersDir, versionTag);
  const targetExe = path.join(targetDir, art.relExe);

  if (!opts.force && isFile(targetExe) && managedPathSafe(browsersDir, targetExe, { platform })) {
    const libs = checkMissingLibraries(targetExe, { platform, execFileSync: opts.execFileSync });
    const sb = platform === 'linux' ? checkLinuxSandbox({ platform }) : null;
    return {
      alreadyInstalled: true,
      version: policy.version,
      executablePath: targetExe,
      sha256: art.sha256,
      missingLibs: libs.missing,
      suggestedPackages: libs.packages,
      apparmorRestricted: Boolean(sb && sb.apparmorRestricted && !hasAppArmorUsernsProfile(targetExe)),
    };
  }

  fs.mkdirSync(browsersDir, { recursive: true, mode: 0o700 });
  const stageDir = fs.mkdtempSync(path.join(browsersDir, '.install-'));
  const zipFile = path.join(stageDir, 'chrome.zip');
  const unpackDir = path.join(stageDir, 'unpacked');
  fs.mkdirSync(unpackDir, { recursive: true, mode: 0o700 });

  try {
    const dl = await downloadAndVerify(art.url, art.sha256, zipFile, {
      policy,
      fetch: opts.fetch,
      expectedSize: art.size,
      signal: opts.signal,
    });
    (opts.extract || extractZipArchive)(zipFile, unpackDir, { platform, execFileSync: opts.execFileSync });
    fs.rmSync(zipFile, { force: true });

    const stagedExe = path.join(unpackDir, art.relExe);
    // Ikili symlink olmamali ve gercek yolu cikarma klasorunun icinde kalmali (arsivdeki symlink girdisi chmod'u
    // disariya yonlendiremesin).
    let exeSt = null;
    try { exeSt = fs.lstatSync(stagedExe); } catch { /* yok */ }
    const exeReal = exeSt ? fs.realpathSync(stagedExe) : '';
    const icRel = exeReal ? path.relative(fs.realpathSync(unpackDir), exeReal) : '..';
    if (!exeSt || !exeSt.isFile() || icRel.startsWith('..') || path.isAbsolute(icRel)) {
      throw Object.assign(new Error('Cikarilan tarayici ikilisi duzenli dosya degil ya da arsiv disina isaret ediyor: ' + art.relExe), { code: 'BAD_ARCHIVE' });
    }
    if (!isFile(stagedExe)) {
      throw Object.assign(new Error('Cikarilan arsivde beklenen tarayici ikilisi bulunamadi: ' + art.relExe), { code: 'BAD_ARCHIVE' });
    }
    if (platform !== 'win32') {
      fs.chmodSync(stagedExe, 0o755);
    }

    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(unpackDir, targetDir);

    const libs = checkMissingLibraries(targetExe, { platform, execFileSync: opts.execFileSync });
    const sb = platform === 'linux' ? checkLinuxSandbox({ platform }) : null;
    return {
      alreadyInstalled: false,
      version: policy.version,
      executablePath: targetExe,
      bytes: dl.bytes,
      sha256: dl.sha256,
      missingLibs: libs.missing,
      suggestedPackages: libs.packages,
      apparmorRestricted: Boolean(sb && sb.apparmorRestricted && !hasAppArmorUsernsProfile(targetExe)),
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function removeInstalledBrowsers(opts = {}) {
  const browsersDir = opts.browsersDir || defaultBrowsersDir(opts.env, opts.home);
  if (!fs.existsSync(browsersDir)) return { removed: false, browsersDir };
  fs.rmSync(browsersDir, { recursive: true, force: true });
  return { removed: true, browsersDir };
}

module.exports = {
  PINNED_CFT,
  LIB_PACKAGES,
  defaultBrowsersDir,
  managedPathSafe,
  discoverBrowsers,
  resolveLinuxBinary,
  parseLddMissing,
  checkMissingLibraries,
  inspectCandidate,
  browserStatus,
  browserPath,
  resolveArtifactKey,
  verifyDownloadSource,
  timingSafeHexEqual,
  validateZipEntries,
  extractZipArchive,
  downloadAndVerify,
  installBrowser,
  removeInstalledBrowsers,
};
