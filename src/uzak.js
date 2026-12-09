'use strict';
// Guvenli SSH port yonlendirme ve Tailscale uzak erisim yardimcilari.
// GUVENLIK KURALLARI:
// - Tailscale aktifse otomatik algilanir; --no-tailscale veya TUVAL_TAILSCALE=0 ile kapatilabilir.
// - Tailscale yapilandirmasina (tailscale serve/funnel/up/set) ASLA mudahale edilmez; yalniz salt-okunur status okunur.
// - Servis 0.0.0.0'a ASLA acilmaz; Tailscale acildiginda yalniz dogrulanmis 100.64.0.0/10 Tailscale arayuz IP'si dinlenir.
// - Bootstrap anahtarlari disk veya log dosyalarina ASLA yazilmaz ve ajanlara ASLA verilmez.
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { detectEnvironment } = require('./ortam');

// Tailscale IPv4 CGNAT araligi: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
function isTailscaleIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const m = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isValidDnsName(name) {
  if (typeof name !== 'string' || !name || name.length > 253) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name);
}

function localIpv4Set(networkInterfaces = os.networkInterfaces) {
  const ips = new Set();
  let ifaces;
  try { ifaces = networkInterfaces() || {}; } catch { return ips; }
  for (const entries of Object.values(ifaces)) {
    for (const info of Array.isArray(entries) ? entries : []) {
      if (info && (info.family === 'IPv4' || info.family === 4) && info.address) {
        ips.add(info.address);
      }
    }
  }
  return ips;
}

function detectTailscale(opts = {}) {
  const exec = opts.execFileSync || execFileSync;
  const verifyInterface = opts.verifyInterface !== false;
  const ownedIps = verifyInterface ? localIpv4Set(opts.networkInterfaces) : null;

  let raw;
  try {
    raw = String(exec('tailscale', ['status', '--json'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '');
  } catch (e) {
    return {
      available: false,
      backendState: null,
      ip: null,
      magicDns: null,
      reason: (e && e.code === 'ENOENT') ? 'not-installed' : 'unavailable',
    };
  }

  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return { available: false, backendState: null, ip: null, magicDns: null, reason: 'invalid-json' };
  }
  const backendState = parsed && typeof parsed.BackendState === 'string' ? parsed.BackendState : null;
  if (backendState !== 'Running') {
    return { available: false, backendState, ip: null, magicDns: null, reason: 'not-running' };
  }

  const tsIps = Array.isArray(parsed.Self && parsed.Self.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
  const ip = tsIps.find((x) => isTailscaleIpv4(x) && (!ownedIps || ownedIps.has(x))) || null;
  if (!ip) {
    return { available: false, backendState, ip: null, magicDns: null, reason: 'no-tailscale-ipv4' };
  }

  const rawDns = String((parsed.Self && parsed.Self.DNSName) || '').trim().replace(/\.$/, '').toLowerCase();
  const magicDns = isValidDnsName(rawDns) ? rawDns : null;

  return { available: true, backendState, ip, magicDns, reason: null };
}

function firstNonLoopbackIpv4(networkInterfaces = os.networkInterfaces) {
  let ifaces;
  try { ifaces = networkInterfaces() || {}; } catch { return null; }
  for (const [name, entries] of Object.entries(ifaces)) {
    if (/^(lo|docker|br-|veth|virbr)/i.test(name)) continue;
    for (const info of Array.isArray(entries) ? entries : []) {
      if (!info || info.internal || (info.family !== 'IPv4' && info.family !== 4)) continue;
      if (!isTailscaleIpv4(info.address)) return info.address;
    }
  }
  return null;
}

function resolveSshTarget(opts = {}) {
  const env = opts.env || process.env;
  const envInfo = opts.envInfo || detectEnvironment({ env, platform: opts.platform });
  const ts = opts.tailscaleInfo || null;

  let user = env.TUVAL_SSH_USER || env.USER || env.LOGNAME || '';
  if (!user) {
    try { user = os.userInfo().username; } catch { user = 'kullanici'; }
  }
  const safeUser = String(user).replace(/[^A-Za-z0-9._-]/g, '') || 'kullanici';

  let host = '';
  if (typeof env.TUVAL_SSH_HOST === 'string' && env.TUVAL_SSH_HOST.trim()) {
    host = env.TUVAL_SSH_HOST.trim();
  } else if (envInfo.sshInfo && envInfo.sshInfo.serverIp) {
    host = envInfo.sshInfo.serverIp;
  } else if (ts && ts.available && (ts.magicDns || ts.ip)) {
    host = ts.magicDns || ts.ip;
  } else {
    host = firstNonLoopbackIpv4(opts.networkInterfaces) || os.hostname() || '<sunucu-ip>';
  }
  const safeHost = String(host).replace(/[^A-Za-z0-9.:_-]/g, '') || '<sunucu-ip>';

  const rawPort = env.TUVAL_SSH_PORT
    ? Number(env.TUVAL_SSH_PORT)
    : (envInfo.sshInfo && envInfo.sshInfo.serverPort ? envInfo.sshInfo.serverPort : 22);
  const sshPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 22;

  return { user: safeUser, host: safeHost, sshPort };
}

function buildSshTunnelCommand({ port, user, host, sshPort = 22 }) {
  const p = Number(port) || 7788;
  const portFlag = sshPort && Number(sshPort) !== 22 ? `-p ${Number(sshPort)} ` : '';
  return `ssh ${portFlag}-N -L ${p}:127.0.0.1:${p} ${user}@${host}`;
}

// setupUrl bellekte islenir; anahtar diske ya da loglara YAZILMAZ.
function buildRemoteAccessLinks(opts = {}) {
  const port = Number(opts.port) || 7788;
  const setupUrl = opts.setupUrl || null;
  const env = opts.env || process.env;
  const envInfo = opts.envInfo || detectEnvironment({ env, platform: opts.platform });
  const tailscaleEnabled = Boolean(opts.tailscaleEnabled);
  const ts = opts.tailscaleInfo || null;

  let key = null;
  if (setupUrl) {
    try { key = new URL(setupUrl).searchParams.get('key'); } catch { key = null; }
  }

  const sshTarget = resolveSshTarget({ env, envInfo, tailscaleInfo: ts, platform: opts.platform, networkInterfaces: opts.networkInterfaces });
  const sshCommand = buildSshTunnelCommand({ port, ...sshTarget });
  const localUrl = setupUrl || `http://127.0.0.1:${port}/`;

  let tailscaleDnsUrl = null;
  let tailscaleIpUrl = null;
  if (tailscaleEnabled && ts && ts.available) {
    const suffix = key ? `/bootstrap?key=${key}` : '/';
    tailscaleIpUrl = `http://${ts.ip}:${port}${suffix}`;
    if (ts.magicDns) tailscaleDnsUrl = `http://${ts.magicDns}:${port}${suffix}`;
  }

  return {
    port,
    headless: envInfo.headless,
    isSsh: envInfo.isSsh,
    sshCommand,
    sshTarget,
    localUrl,
    tailscaleEnabled,
    tailscaleAvailable: Boolean(ts && ts.available),
    tailscaleIp: ts && ts.available ? ts.ip : null,
    tailscaleMagicDns: ts && ts.available ? ts.magicDns : null,
    tailscaleDnsUrl,
    tailscaleIpUrl,
  };
}

function formatAccessInstructions(links, opts = {}) {
  const lines = [];
  if (links.headless || links.isSsh || opts.forceRemote) {
    lines.push('Guvenli uzak erisim (SSH port yonlendirme — varsayilan):');
    lines.push(`  1) Kendi bilgisayarinizda calistirin: ${links.sshCommand}`);
    lines.push(`  2) Tarayicida acin (tek kullanim, 5 dk): ${links.localUrl}`);
  } else {
    lines.push(`Tarayici baglantisi (tek kullanim, 5 dk): ${links.localUrl}`);
  }
  if (links.tailscaleEnabled) {
    if (links.tailscaleDnsUrl || links.tailscaleIpUrl) {
      lines.push('Tailscale dogrudan baglanti (yalniz kendi Tailnet aginizdan, tek kullanim, 5 dk):');
      if (links.tailscaleDnsUrl) lines.push(`  MagicDNS: ${links.tailscaleDnsUrl}`);
      if (links.tailscaleIpUrl) lines.push(`  Tailnet IP: ${links.tailscaleIpUrl}`);
    } else {
      lines.push('Tailscale uyarisi: --tailscale istendi ancak calisan bir Tailscale arayuzu bulunamadi; yalniz 127.0.0.1 dinleniyor.');
    }
  }
  return lines.join('\n');
}

function resolveTailscaleMode(opts = {}) {
  const flags = opts.flags;
  const env = opts.env || process.env;
  const hasFlag = (f) => Boolean(flags && (typeof flags.has === 'function' ? flags.has(f) : Array.isArray(flags) && flags.includes(f)));
  // Acik CLI bayraklari ortam degiskenine onceliklidir; iki bayrak cakisirsa --no-tailscale kazanir (fail-safe).
  if (hasFlag('--no-tailscale')) return 'off';
  if (hasFlag('--tailscale')) return 'on';
  const rawEnv = typeof env.TUVAL_TAILSCALE === 'string' ? env.TUVAL_TAILSCALE.trim().toLowerCase() : '';
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'off' || rawEnv === 'no') {
    return 'off';
  }
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'on' || rawEnv === 'yes') {
    return 'on';
  }
  return 'auto';
}

function resolveTailscalePreference(opts = {}) {
  const mode = resolveTailscaleMode(opts);
  if (mode === 'off') {
    return { enabled: false, mode, info: null };
  }
  const detect = opts.detectTailscale || detectTailscale;
  const info = detect(opts.detectOpts);
  if (mode === 'on') {
    return { enabled: true, mode, info };
  }
  return { enabled: Boolean(info && info.available), mode, info };
}

// Uzak Tailscale es dogrulamasi: yalniz ayni Tailnet kullanicisina ait, paylasilmamis (ShareeNode=false)
// ve bu sunucunun KENDISI OLMAYAN (remoteIp !== selfIp) bir 100.64.0.0/10 Tailscale cihazini kabul eder.
// GUVENLIK: X-Forwarded-For / Host basliklarina ASLA guvenilmez; yalniz cekirdek TCP socket remoteAddress kullanilir.
// Bu sayede ayni sunucudaki yapay zeka ajani (127.0.0.1 veya selfIp) /open baglantisini ASLA tuketemez.
function normalizeRemoteIp(addr) {
  if (typeof addr !== 'string') return '';
  const s = addr.trim();
  if (s.startsWith('::ffff:')) return s.slice(7);
  return s;
}

let peerCache = { at: 0, data: null, hasValue: false };
function readTailscaleStatus(opts = {}) {
  const exec = opts.execFileSync || execFileSync;
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  const useCache = !opts.execFileSync && opts.cacheMs !== 0;
  const ttl = Number.isFinite(opts.cacheMs) ? opts.cacheMs : 10000;
  const errTtl = 3000;
  if (useCache && peerCache.hasValue && (now - peerCache.at) < (peerCache.data ? ttl : errTtl)) {
    return peerCache.data;
  }
  let raw;
  try {
    raw = String(exec('tailscale', ['status', '--json'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '');
  } catch {
    if (useCache) peerCache = { at: now, data: null, hasValue: true };
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    if (useCache) peerCache = { at: now, data: null, hasValue: true };
    return null;
  }
  if (useCache) peerCache = { at: now, data: parsed, hasValue: true };
  return parsed;
}

function verifyRemoteTailscalePeer(remoteAddress, opts = {}) {
  const ip = normalizeRemoteIp(remoteAddress);
  if (!isTailscaleIpv4(ip)) {
    return { ok: false, reason: 'not-tailscale-ip', ip };
  }
  const selfIp = normalizeRemoteIp(opts.selfIp || '');
  if (selfIp && ip === selfIp) {
    return { ok: false, reason: 'self-ip-forbidden', ip };
  }
  const status = opts.status || readTailscaleStatus(opts);
  if (!status || status.BackendState !== 'Running') {
    return { ok: false, reason: 'tailscale-not-running', ip };
  }
  const self = status.Self || {};
  const selfIps = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.map(normalizeRemoteIp) : [];
  if (selfIps.includes(ip)) {
    return { ok: false, reason: 'self-ip-forbidden', ip };
  }
  // Etiketli (tag:) cihazlar Tailscale'de ortak sahte kullaniciya aittir; otomatik es onayina kabul edilmez.
  if (Array.isArray(self.Tags) && self.Tags.length > 0) {
    return { ok: false, reason: 'tagged-node-forbidden', ip };
  }
  const selfUserId = self.UserID;
  if (selfUserId === undefined || selfUserId === null || selfUserId === '') {
    return { ok: false, reason: 'missing-self-user', ip };
  }
  const peers = status.Peer && typeof status.Peer === 'object' ? Object.values(status.Peer) : [];
  const matched = peers.find((p) => p && Array.isArray(p.TailscaleIPs) && p.TailscaleIPs.map(normalizeRemoteIp).includes(ip));
  if (!matched) {
    return { ok: false, reason: 'unknown-peer', ip };
  }
  if (matched.ShareeNode) {
    return { ok: false, reason: 'sharee-node-forbidden', ip };
  }
  if (Array.isArray(matched.Tags) && matched.Tags.length > 0) {
    return { ok: false, reason: 'tagged-node-forbidden', ip };
  }
  if (matched.UserID !== selfUserId) {
    return { ok: false, reason: 'different-user-forbidden', ip };
  }
  return {
    ok: true,
    ip,
    hostName: typeof matched.HostName === 'string' ? matched.HostName : null,
    os: typeof matched.OS === 'string' ? matched.OS : null,
  };
}

// Ajanlara ve sohbet ekranina guvenle verilebilen erisim adresleri.
// Not: remoteOpenToken yalniz ayni Tailnet kullanicisina ait UZAK cihazdan (remoteIp !== selfIp) kullanilabilir;
// sunucunun kendisindeki ajan bu baglantiyla asla oturum acamaz (403).
function buildPublicAccessInfo(opts = {}) {
  const port = Number(opts.port) || 7788;
  const ts = opts.tailscale && typeof opts.tailscale === 'object' ? opts.tailscale : null;
  const tailscaleEnabled = Boolean(ts && ts.enabled && isTailscaleIpv4(ts.ip));
  const tailscaleIp = tailscaleEnabled ? ts.ip : null;
  const tailscaleMagicDns = tailscaleEnabled && ts.magicDns && isValidDnsName(ts.magicDns) ? ts.magicDns.toLowerCase() : null;
  const openToken = tailscaleEnabled && typeof opts.remoteOpenToken === 'string' && /^[0-9a-f]{64}$/.test(opts.remoteOpenToken)
    ? opts.remoteOpenToken : null;
  const localUrl = `http://127.0.0.1:${port}/`;
  const tailscaleIpUrl = tailscaleIp ? `http://${tailscaleIp}:${port}/` : null;
  const tailscaleDnsUrl = tailscaleMagicDns ? `http://${tailscaleMagicDns}:${port}/` : null;
  const tailscaleOpenUrl = tailscaleIp && openToken ? `http://${tailscaleIp}:${port}/open?t=${openToken}` : null;
  const tailscaleDnsOpenUrl = tailscaleMagicDns && openToken ? `http://${tailscaleMagicDns}:${port}/open?t=${openToken}` : null;
  const preferredUrl = tailscaleOpenUrl || tailscaleDnsOpenUrl || tailscaleIpUrl || tailscaleDnsUrl || localUrl;
  return {
    port,
    localUrl,
    tailscaleEnabled,
    tailscaleIp,
    tailscaleMagicDns,
    tailscaleIpUrl,
    tailscaleDnsUrl,
    tailscaleOpenUrl,
    tailscaleDnsOpenUrl,
    preferredUrl,
  };
}

function formatAgentAccessLines(access) {
  if (!access || typeof access !== 'object') return [];
  if (access.tailscaleEnabled && (access.tailscaleOpenUrl || access.tailscaleDnsOpenUrl)) {
    const lines = ['Tuval onay baglantisi (dogrudan acilir, telefon/bilgisayar Tailscale cihazi icin, tek kullanim, 15 dk):'];
    if (access.tailscaleOpenUrl) lines.push(`  - Tailscale (onerilen): ${access.tailscaleOpenUrl}`);
    if (access.tailscaleDnsOpenUrl) lines.push(`  - Tailscale MagicDNS: ${access.tailscaleDnsOpenUrl}`);
    if (access.localUrl) lines.push(`  - Yerel (sunucu): ${access.localUrl}`);
    return lines;
  }
  const lines = ['Tuval onay baglantisi:'];
  if (access.tailscaleEnabled && (access.tailscaleIpUrl || access.tailscaleDnsUrl)) {
    if (access.tailscaleIpUrl) lines.push(`  - Tailscale (telefon / uzak cihaz): ${access.tailscaleIpUrl}`);
    if (access.tailscaleDnsUrl) lines.push(`  - Tailscale MagicDNS: ${access.tailscaleDnsUrl}`);
    if (access.localUrl) lines.push(`  - Yerel: ${access.localUrl}`);
  } else if (access.localUrl) {
    lines.push(`  - Yerel: ${access.localUrl}`);
  }
  lines.push('  (Kullanici notu — ajan `tuval url` komutunu ASLA calistirmaz: yerel sunucuda ilk kez aciyorsaniz kendi terminalinizde `tuval url` calistirin; onay anahtari ajana verilmez.)');
  return lines;
}

module.exports = {
  isTailscaleIpv4,
  isValidDnsName,
  normalizeRemoteIp,
  detectTailscale,
  verifyRemoteTailscalePeer,
  resolveTailscaleMode,
  resolveTailscalePreference,
  buildPublicAccessInfo,
  formatAgentAccessLines,
  resolveSshTarget,
  buildSshTunnelCommand,
  buildRemoteAccessLinks,
  formatAccessInstructions,
};
