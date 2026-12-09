'use strict';
// Canli onizleme: kullanicinin calisan uygulamasinin O ANKI goruntusunu Tuval'in kendisi alir.
// Model token'i harcanmaz (ekran goruntusunu ajan degil, Tuval servisi headless Edge ile ceker).
// Plan ogelerinin "selector" alanlari icin ekrandaki kutular (x, y, w, h) olculur; tuval bu kutulari
// tiklanabilir parca olarak cizer. Guvenlik: YALNIZ yerel adres (localhost/127.0.0.1/[::1]) ve Tuval'in
// kendi portu HARIC; tarayici gecici profille calisir, cerez/oturum tasimaz.
//
// Gercek canli onizleme (Sprint 2): tarayici sayfaya GERCEKTEN gider; boylece harici CSS/JS, ES
// modulleri, gorseller, fontlar, CSS url() ve kokten yollar yuklenir. Her HTTP(S) istegi CDP Fetch ile
// durdurulur ve Node karar verir (requestPolicy): yalniz yerel kokenler; Tuval portu ve blockPorts yasak;
// statik modda (auth) YALNIZ statik koken ve istege sayfanin goremedigi anahtar basligi eklenir.
// Fetch'in kapsamadigi kanallar (WebSocket, servis calisani) icin ek katmanlar: loopback disi DNS
// kapali (--host-resolver-rules), servis calisani atlanir (Network.setBypassServiceWorker).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const tarayici = require('./tarayici');

const BROWSER_START_MS = Number(process.env.TUVAL_BROWSER_START_MS) || 20000;

function browserPath(opts) { return tarayici.browserPath(opts); }

// Donus: normalize edilmis adres ya da null. Yalniz http, yalniz yerel host, Tuval'in kendi portu degil.
function allowedUrl(raw, ownPort) {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  let u; try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  if (u.username || u.password) return null;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (ownPort && String(ownPort) === port) return null; // Tuval'in kendi arayuzu/onay ucu yakalanmaz
  return u.toString();
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Sandbox yalniz gercekten gereken yerde kapatilir: Linux'ta root olarak (konteyner/CI) ya da acikca
// TUVAL_BROWSER_NO_SANDBOX=1 ile. Windows ve macOS'ta Chromium sandbox'i normal kullanicida calisir.
function needsNoSandbox(platform = process.platform, env = process.env, uid = typeof process.getuid === 'function' ? process.getuid() : -1) {
  if (env.TUVAL_BROWSER_NO_SANDBOX === '1') return true;
  return platform === 'linux' && uid === 0;
}

const CDP_PIPE = process.platform === 'linux' && process.env.TUVAL_CDP_PORT !== '1';

// --remote-debugging-pipe baglantisi: fd 3 tarayiciya, fd 4 tarayicidan; iletiler NUL ile ayrilir.
function pipeConn(proc) {
  const out = proc.stdio[3]; const inp = proc.stdio[4];
  const listeners = new Set(); const waiting = new Map();
  let chunks = []; let totalLen = 0; let seq = 1e6; let closed = false;
  const fail = () => { closed = true; chunks = []; totalLen = 0; for (const [, w] of waiting) w.no(new Error('CDP borusu kapandi')); waiting.clear(); };
  inp.on('data', (chunk) => {
    totalLen += chunk.length;
    if (totalLen > 64 * 1024 * 1024) { chunks = []; totalLen = 0; return; }
    chunks.push(chunk);
    if (chunk.indexOf(0) < 0) return;
    let buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLen);
    chunks = []; totalLen = 0;
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const raw = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 1);
      let m; try { m = JSON.parse(raw); } catch { continue; }
      if (!m.sessionId && m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); continue; }
      for (const l of listeners) l(m);
    }
    if (buf.length) { chunks.push(buf); totalLen = buf.length; }
  });
  inp.on('close', fail); out.on('error', fail); inp.on('error', fail);
  const raw = (obj) => { if (!closed) out.write(JSON.stringify(obj) + '\0'); };
  const call = (method, params = {}, timeoutMs = 4000) => new Promise((ok, no) => {
    if (closed) return no(new Error('CDP borusu kapandi'));
    const id = ++seq; const t = setTimeout(() => { waiting.delete(id); no(new Error('CDP zaman asimi: ' + method)); }, timeoutMs);
    waiting.set(id, { ok: (r) => { clearTimeout(t); ok(r); }, no: (e) => { clearTimeout(t); no(e); } });
    raw({ id, method, params });
  });
  return { listeners, raw, call, isClosed: () => closed };
}

// Sayfa oturumunu WebSocket arayuzune benzetir (send/close/addEventListener/readyState).
function pipePageSocket(conn, sessionId) {
  const sock = {
    get readyState() { return conn.isClosed() || sock.closed ? 3 : 1; },
    closed: false,
    send(str) { const o = JSON.parse(str); if (!/^Browser\./.test(String(o.method))) o.sessionId = sessionId; conn.raw(o); },
    close() { sock.closed = true; },
    addEventListener(type, fn) { if (type === 'message') conn.listeners.add((m) => { if (m.sessionId === sessionId) fn({ data: JSON.stringify(m) }); }); },
  };
  return sock;
}

// Servis (createApp) kendi veri klasorunu bildirir; dogrudan kullanimda (testler) gecici klasor kullanilir.
let profileBase = null;
function setProfileBase(dataDir) { profileBase = dataDir ? path.resolve(dataDir) : null; }
function profileRoot() {
  if (!profileBase) return os.tmpdir();
  const d = path.join(profileBase, 'onizleme-profil');
  try {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(d);
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (st.isDirectory() && !st.isSymbolicLink() && (uid < 0 || st.uid === uid)) {
      if (process.platform !== 'win32') fs.chmodSync(d, 0o700);
      return d;
    }
  } catch { /* asagida geri dus */ }
  return os.tmpdir();
}

function browserArgs(scratch, opts = {}) {
  const args = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-pings',
    '--disable-extensions', '--mute-audio',
    // Popup/yeni pencere Fetch politikasinin disinda yeni hedef acardi (Codex denetimi): kapali.
    '--block-new-web-contents',
    // WebRTC UDP, DNS'i ve Fetch'i atlayabilir: proxy'siz UDP kapali (olculmedi; rapor).
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Loopback disi ad cozumlemesi kapali: Fetch'in gormedigi WebSocket/servis calisani istekleri de dis aga cikamaz.
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE [::1]',
    // Linux: gecici profilin cerez sifreleme anahtari icin isletim sistemi anahtarligina (Secret Service/D-Bus)
    // gidilmez. Ekransiz oturumda varsayilan anahtarlik yoksa gnome-keyring "olustur" istemi acamaz ve ag
    // katmani ilk HTTP istegini ~25 sn (D-Bus zaman asimi) bekletir: Page.navigate zaman asimina duser
    // (olculdu, Chrome 159). Profil tek kullanimlik ve silinir; Windows/macOS bu bayragi yok sayar.
    '--password-store=basic',
    // Linux: CDP TCP portu yerine boru (fd 3/4). Port aciksa ayni makinedeki her surec (kafesteki ajan dahil)
    // kafes disindaki bu tarayiciya baglanip file:// ile dosya okuyabilir ya da indirme ile yazabilirdi.
    CDP_PIPE && opts.cdp !== 'port' ? '--remote-debugging-pipe' : '--remote-debugging-port=0', '--user-data-dir=' + scratch, 'about:blank'];
  if (needsNoSandbox()) args.splice(1, 0, '--no-sandbox');
  return args;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// Chromium'un kisitli portlari (net/base/port_util.cc). Bu portlara tarayici hic baglanmaz
// (ERR_UNSAFE_PORT). Windows'ta dinamik port araligi 1024'ten baslayabildigi icin rastgele port bu
// listeye dusebilir: statik sunucu ve testler boyle bir portu atlar.
const BROWSER_UNSAFE_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
  514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const isBrowserUnsafePort = (port) => BROWSER_UNSAFE_PORTS.has(Number(port));

// http.Server'i tarayicinin baglanabilecegi rastgele bir loopback portunda dinletir.
function listenBrowserSafe(server, host = '127.0.0.1') {
  return new Promise((ok, no) => {
    let tries = 0;
    const attempt = () => {
      server.once('error', no);
      server.listen(0, host, () => {
        server.removeListener('error', no);
        if (!isBrowserUnsafePort(server.address().port) || ++tries > 20) return ok(server.address().port);
        server.close(() => attempt());
      });
    };
    attempt();
  });
}
const defaultPort = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');

// Tek bir tarayici istegi icin karar: { allow, auth } ya da { block }. Saf; test edilir.
// policy: { authOrigin?, blockPorts: Set<string> }. policy yoksa (yakalamalar arasi) her sey engellenir.
function requestPolicy(policy, rawUrl) {
  let u; try { u = new URL(rawUrl); } catch { return { block: true, why: 'gecersiz' }; }
  if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return { allow: true };
  if (!policy) return { block: true, why: 'politika-yok' };
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { block: true, why: 'protokol' };
  if (u.username || u.password) return { block: true, why: 'kimlik' };
  if (policy.authOrigin) return u.origin === policy.authOrigin ? { allow: true, auth: true } : { block: true, why: 'statik-disi' };
  if (!LOOPBACK.has(u.hostname)) return { block: true, why: 'yerel-degil' };
  if (policy.blockPorts && policy.blockPorts.has(defaultPort(u))) return { block: true, why: 'engelli-port' };
  return { allow: true };
}

const WS_GUARD = "(() => { const no = function () { throw new DOMException('Tuval statik onizlemede WebSocket kapali', 'SecurityError'); }; " +
  "try { Object.defineProperty(window, 'WebSocket', { value: no, writable: false, configurable: false }); } catch (e) {} " +
  "try { Object.defineProperty(window, 'WebTransport', { value: no, writable: false, configurable: false }); } catch (e) {} })();";

function wsBlockList(policy) {
  if (!policy || policy.authOrigin) return ['ws://*', 'wss://*'];
  const out = [];
  for (const port of policy.blockPorts || []) for (const h of ['localhost', '127.0.0.1', '[::1]']) out.push('ws://' + h + ':' + port + '/*', 'wss://' + h + ':' + port + '/*');
  return out;
}

function onPaused(w, p) {
  const policy = w.policy;
  const d = requestPolicy(policy, p.request && p.request.url);
  if (d.block) {
    if (policy) policy.blocked.push({ url: String(p.request && p.request.url).slice(0, 200), why: d.why });
    w.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    return;
  }
  if (d.auth) {
    const name = policy.header.toLowerCase();
    const headers = Object.entries(p.request.headers || {}).filter(([k]) => k.toLowerCase() !== name).map(([k, v]) => ({ name: k, value: String(v) }));
    headers.push({ name: policy.header, value: policy.key });
    w.send('Fetch.continueRequest', { requestId: p.requestId, headers }).catch(() => {});
    return;
  }
  w.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
}

// selectors: { kararHedefId: 'css secici' }. Donus: { png: Buffer, boxes: {id: {x,y,w,h,visible}}, width, height, url, title }
// Tarayici baslatma/CDP takilmasi (yogun yukte gorulen tek seferlik zaman asimi) bir kez yeniden denenir;
// sayfa acilamadi (NAV) ve tarayici yok hatalari denenmez.
// Tek sicak tarayici, tek sekme ve tek istek politikasi (w.policy) var: es zamanli iki yakalama ayni sekmede
// birbirinin gezinmesini keser (net::ERR_ABORTED, Page.navigate zaman asimi) ve biri digerinin politikasiyla
// istek kararlari alir. Butun yakalamalar sirayla calisir (canli onizleme + tasarim/sadakat yakalamalari, Sprint 8).
let captureChain = Promise.resolve();
function capture(opts) {
  const run = captureChain.then(() => captureWithRetry(opts));
  captureChain = run.catch(() => {});
  return run;
}
async function captureWithRetry(opts) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await captureOnce(opts); } catch (e) {
      if (e && (e.code === 'NAV' || e.code === 'NO_BROWSER')) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

let warm = null; // { proc, ws, scratch, send, events, idleTimer }

// Tarayici yolu bir sarmalayici betik olabilir (or. /usr/bin/microsoft-edge): asil tarayici onun ALT sureci olur.
// Yalniz sarmalayiciya sinyal gondermek asil tarayiciyi oksuz birakir; oksuz, devraldigi stderr borusunu acik
// tutarak Node surecini sonsuza dek canli tutabiliyordu (CI'da 15 dk asimi, PR #16 sonrasi). POSIX'te tarayici
// kendi surec grubunda baslar ve grup birlikte oldurulur.
// sync: surec cikarken (exit/sinyal) async spawn calismaz; Windows'ta taskkill'i bekle.
function killTree(proc, sync) {
  if (!proc || !proc.pid) return;
  live.delete(proc);
  if (process.platform === 'win32') {
    const args = ['/F', '/T', '/PID', String(proc.pid)];
    if (sync) { try { execFileSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* zaten yok */ } }
    else spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch { /* zaten yok */ } }
}
// Baslatilan ve henuz bilerek kapatilmamis tum tarayicilar (sicak, soguk baslatmada beklenen, park edilen).
// Surec cikisinda kapanmasi gerekenlerin tek listesi; sarmalayici olse bile grup yasayabilir, bu yuzden
// 'exit' olayinda listeden cikarilmaz.
const live = new Set();
function killAll() { for (const p of [...live]) { try { killTree(p, true); } catch { /* yok */ } } }
// Tuval sureci beklenmedik bicimde biterse de tarayici grubu geride kalmasin.
process.once('exit', killAll);
// Tarayici ayri surec grubunda: terminalin Ctrl+C'si ona ulasmaz ve Node varsayilan sinyal davranisiyla olurse
// 'exit' de calismaz (PR #17 incelemesi). Ilk tarayici acilinca sinyallerde grubu kapat, sonra baska dinleyici
// yoksa sinyali yeniden gondererek varsayilan davranisi (cikis nedeni/kodu) koru.
let signalsHooked = false;
function hookSignals() {
  if (signalsHooked) return;
  signalsHooked = true;
  const sigs = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM', 'SIGBREAK']
    : (process.env.TUVAL_DAEMON === '1' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']);
  for (const sig of sigs) {
    const onSignal = () => {
      killAll();
      process.removeListener(sig, onSignal);
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    };
    process.on(sig, onSignal);
  }
}
// Hala acilmakta olan tarayici (soguk baslatma butceyi asti ama surec yasiyor). Yeniden denemede OLDURULUP
// yeniden baslatilmaz, ayni surec beklenmeye devam edilir: CI'da ilk (soguk) baslatma 10-25 sn surdu (olculdu);
// her denemede yeniden baslatmak ilerlemeyi atip soguk baslatmayi yeniden oduyor, test 40 sn'yi asiyordu.
let starting = null; // { proc, scratch, tail: () => string }

function closeWarm() {
  const w = warm; warm = null;
  if (!w) return;
  clearTimeout(w.idleTimer);
  // Windows: Browser.close ana sureci taskkill agaci gezmeden kapatirsa yardimcilar atlanabilir; once agaci oldur.
  if (process.platform === 'win32') { try { killTree(w.proc); } catch { /* yok */ } }
  try { if (w.ws && w.ws.readyState === 1) w.ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); } catch { /* yok */ }
  try { w.ws && w.ws.close(); } catch { /* yok */ }
  try { killTree(w.proc); } catch { /* yok */ }
  setTimeout(() => { try { fs.rmSync(w.scratch, { recursive: true, force: true }); } catch { /* kilitli olabilir */ } }, 1500).unref();
}

async function ensureWarm(exe, deadline) {
  if (warm && warm.exe === exe && warm.ws && warm.ws.readyState === 1 && warm.proc && warm.proc.exitCode === null) {
    clearTimeout(warm.idleTimer);
    return warm;
  }
  closeWarm();
  let st = starting; starting = null;
  if (st) { clearTimeout(st.parkTimer); try { st.proc.ref(); for (const x of st.proc.stdio || []) x && x.ref && x.ref(); } catch { /* yok */ } }
  if (st && (st.proc.exitCode !== null || st.proc.signalCode !== null)) { warm = { proc: st.proc, ws: null, scratch: st.scratch }; closeWarm(); st = null; }
  if (!st) {
    // Gecici profil, kafesteki ajanin yazabildigi /tmp'de DEGIL, Tuval veri klasorunde (0700): kafes disinda calisan
    // tarayicinin profili (Preferences, Local State) ajan tarafindan degistirilemesin.
    const scr = fs.mkdtempSync(path.join(profileRoot(), 'p-'));
    const pr = spawn(exe, browserArgs(scr), { stdio: CDP_PIPE ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    live.add(pr);
    hookSignals();
    let buf = '';
    if (pr.stderr) pr.stderr.on('data', (d) => { buf = (buf + d).slice(-600); });
    st = { proc: pr, scratch: scr, tail: () => buf, conn: CDP_PIPE ? pipeConn(pr) : null };
  }
  const { proc, scratch } = st;
  let port;
  while (!port && Date.now() < deadline && proc.exitCode === null && proc.signalCode === null) {
    if (st.conn) {
      try { await st.conn.call('Target.getTargets', {}, Math.max(200, Math.min(1000, deadline - Date.now()))); port = 'boru'; } catch { await wait(80); }
      continue;
    }
    try { port = fs.readFileSync(path.join(scratch, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch { await wait(80); }
  }
  const stderrTail = st.tail();
  if (!port) {
    const exited = proc.exitCode !== null || proc.signalCode !== null;
    // Surec yasiyorsa (yavas soguk baslatma) birak: sonraki deneme ayni sureci beklemeye devam eder.
    if (exited) { warm = { proc, ws: null, scratch }; closeWarm(); } else {
      // Beklerken Node surecini canli tutmasin (yoksa kimse kullanmazsa surec kapanamaz); 60 sn icinde kimse
      // almazsa grup oldurulur, Node cikarken de (exit).
      try { proc.unref(); for (const x of proc.stdio || []) x && x.unref && x.unref(); } catch { /* yok */ }
      st.parkTimer = setTimeout(() => { if (starting === st) { starting = null; warm = { proc, ws: null, scratch }; closeWarm(); } }, 60000);
      if (st.parkTimer.unref) st.parkTimer.unref();
      starting = st;
    }
    // Tarayici hemen kapandiysa beklemeden ve nedeniyle bildir (Linux'ta tipik neden: sandbox).
    const hint = exited && process.platform === 'linux' && !needsNoSandbox()
      ? ' Linux sandbox kullanilamiyor olabilir: ayricaliksiz user namespace acin ya da tek kullanimlik ortamda TUVAL_BROWSER_NO_SANDBOX=1 verin.' : '';
    const tail = stderrTail.replace(/\s+/g, ' ').trim().slice(-300);
    throw Object.assign(new Error('Tarayici hata ayiklama portu acilmadi' + (exited ? ' (tarayici kapandi, kod ' + proc.exitCode + ')' : '') + '.' + hint + (exited && tail ? ' Tarayici: ' + tail : '')), { code: exited ? 'NO_BROWSER' : 'BROWSER_START' });
  }
  let target = null;
  let ws;
  if (st.conn) {
    try {
      const infos = ((await st.conn.call('Target.getTargets', {}, 2000)) || {}).targetInfos || [];
      let t = infos.find((x) => x.type === 'page');
      const targetId = t ? t.targetId : (await st.conn.call('Target.createTarget', { url: 'about:blank' }, Math.max(1000, deadline - Date.now()))).targetId;
      const { sessionId } = await st.conn.call('Target.attachToTarget', { targetId, flatten: true }, Math.max(1000, deadline - Date.now()));
      if (!sessionId) throw new Error('oturum yok');
      ws = pipePageSocket(st.conn, sessionId);
    } catch (e) { warm = { proc, ws: null, scratch }; closeWarm(); throw Object.assign(new Error('Tarayici sekmesi acilamadi: ' + (e && e.message)), { code: 'BROWSER_START' }); }
  }
  for (let i = 0; !ws && i < 20 && Date.now() < deadline; i++) {
    try {
      // Zaman asimsiz fetch, yuk altinda yanit vermeyen tarayicida yakalamayi (ve test surecini) sonsuza
      // dek bekletiyordu: her CDP HTTP cagrisi sinirli.
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      target = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null;
      if (target) break;
    } catch {}
    await wait(80);
  }
  if (!ws) {
  try {
    if (!target) target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())) })).json();
    if (!target || typeof target.webSocketDebuggerUrl !== 'string') throw new Error('hata ayiklama adresi yok');
  } catch (e) { warm = { proc, ws: null, scratch }; closeWarm(); throw Object.assign(new Error('Tarayici sekmesi acilamadi: ' + (e && e.message)), { code: 'BROWSER_START' }); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('CDP baglantisi zaman asimi')), Math.max(1000, deadline - Date.now()));
      ws.addEventListener('open', () => { clearTimeout(t); ok(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); no(new Error('CDP baglantisi kurulamadi')); }, { once: true });
    });
  } catch (e) { warm = { proc, ws, scratch }; closeWarm(); throw Object.assign(e, { code: 'BROWSER_START' }); }
  }
  const pending = new Map(); let seq = 0;
  const events = [];
  const send = (method, params = {}, timeoutMs = 4000) => new Promise((ok, no) => {
    const id = ++seq; const t = setTimeout(() => { pending.delete(id); no(new Error('CDP zaman asimi: ' + method)); }, timeoutMs);
    pending.set(id, { ok: (r) => { clearTimeout(t); ok(r); }, no: (e) => { clearTimeout(t); no(e); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const w = { exe, proc, ws, scratch, send, events, idleTimer: null, policy: null, docStatus: new Map() };
  try {
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.no(new Error(m.error.message)) : p.ok(m.result); return; }
    if (!m.method) return;
    events.push(m.method);
    if (m.method === 'Fetch.requestPaused') onPaused(w, m.params);
    else if (m.method === 'Network.responseReceived' && m.params && m.params.type === 'Document' && m.params.loaderId) {
      w.docStatus.set(m.params.loaderId, m.params.response && m.params.response.status);
    }
  });
  await Promise.all([send('Runtime.enable'), send('Page.enable'), send('Network.enable')]);
  await send('Network.setBypassServiceWorker', { bypass: true });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  } catch (e) {
    // Hazirlik yarida kaldiysa tarayici ve gecici profil sizmasin (DeepSeek denetimi).
    warm = w; closeWarm();
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'BROWSER_START' });
  }
  warm = w;
  return warm;
}

// DOM olcumleriyle ayni Runtime.evaluate cagrisi icinde, tarayicida calisir.
function collectStyles() {
  const colors = new Map(), fonts = new Map(), hexCache = new Map();
  let ctx;
  function toHex(value) {
    if (hexCache.has(value)) return hexCache.get(value);
    const rgb = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(value);
    let channels;
    if (rgb) {
      if (rgb[4] === undefined || Number(rgb[4]) > 0) channels = rgb.slice(1, 4).map(Number);
    } else {
      // color(), oklch() vb. hesaplanan renkleri tarayici sRGB'ye donusturur.
      if (ctx === undefined) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (ctx) {
        ctx.globalCompositeOperation = 'copy';
        ctx.fillStyle = 'transparent';
        ctx.fillStyle = value;
        ctx.fillRect(0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        if (pixel[3]) channels = Array.from(pixel.subarray(0, 3));
      }
    }
    const hex = channels ? '#' + channels.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('') : null;
    hexCache.set(value, hex);
    return hex;
  }
  function recordColor(hex, role) {
    if (!hex) return;
    if (!colors.has(hex)) colors.set(hex, { count: 0, roles: new Set() });
    const entry = colors.get(hex);
    entry.count++;
    entry.roles.add(role);
  }
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
  for (let i = 0, e = walker.currentNode; e && i < 1000; i++, e = walker.nextNode()) {
    if (!e.getClientRects().length) continue;
    const st = getComputedStyle(e);
    if (st.visibility !== 'visible' || Number(st.opacity) === 0) continue;
    recordColor(toHex(st.color), 'text');
    recordColor(toHex(st.backgroundColor), 'bg');
    const borders = new Set();
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      if (parseFloat(st['border' + side + 'Width']) > 0) borders.add(toHex(st['border' + side + 'Color']));
    }
    for (const hex of borders) recordColor(hex, 'border');
    const primary = /^(?:"([^"]+)"|'([^']+)'|([^,]+))/.exec(st.fontFamily);
    if (!primary) continue;
    const family = (primary[1] || primary[2] || primary[3]).trim().slice(0, 60);
    if (!family) continue;
    if (!fonts.has(family)) fonts.set(family, { count: 0, sizes: new Set(), weights: new Set() });
    const font = fonts.get(family);
    font.count++;
    const size = parseFloat(st.fontSize);
    const weight = Number(st.fontWeight);
    if (Number.isFinite(size) && font.sizes.size < 6) font.sizes.add(size);
    if (Number.isFinite(weight) && font.weights.size < 4) font.weights.add(weight);
  }
  const mostUsed = (map, limit) => [...map].sort((a, b) => b[1].count - a[1].count).slice(0, limit);
  return {
    colors: mostUsed(colors, 10).map(([hex, { count, roles }]) => ({ hex, count, roles: [...roles] })),
    fonts: mostUsed(fonts, 6).map(([family, { sizes, weights }]) => ({ family, sizes: [...sizes], weights: [...weights] })),
  };
}

async function captureOnce({ url, selectors = {}, width = 1280, height = 800, dpr = 1, timeoutMs = 6000, settleMs = 120, auth = null, blockPorts = [], probe = null, checkLayerLocks = false }) {
  const st = tarayici.browserStatus();
  const exe = st.path;
  if (!exe) {
    const detail = st.reasonCode === 'missing_libs'
      ? ` Eksik kutuphaneler: ${st.missingLibs.slice(0, 6).join(', ')}. Teshis: tuval doctor.`
      : st.reasonCode === 'sandbox_unavailable'
        ? ' Bulunan tarayici Linux/AppArmor sandbox kisiti nedeniyle kullanilamiyor (sandbox otomatik kapatilmaz). Teshis: tuval doctor.'
        : ' `tuval browser install` ile kurun veya TUVAL_BROWSER ile yol verin.';
    throw Object.assign(new Error('Tarayici bulunamadi (Edge/Chrome).' + detail), { code: 'NO_BROWSER', reasonCode: st.reasonCode });
  }
  if (!allowedUrl(url)) throw Object.assign(new Error('Sayfa yerel olmayan bir adrese yonlendi; goruntu alinmadi.'), { code: 'NAV' });
  let deadline = Date.now() + timeoutMs;
  const left = () => Math.max(500, deadline - Date.now());
  const policy = {
    authOrigin: auth && auth.origin ? String(auth.origin) : null,
    header: auth && auth.header ? String(auth.header) : 'x-tuval-preview-key',
    key: auth && auth.key ? String(auth.key) : '',
    blockPorts: new Set((Array.isArray(blockPorts) ? blockPorts : []).map(String)),
    blocked: [],
  };
  if (policy.authOrigin && new URL(url).origin !== policy.authOrigin) throw Object.assign(new Error('Statik onizleme adresi kokenle eslesmiyor.'), { code: 'NAV' });
  let w;
  try {
    // Tarayici baslatmanin kendi butcesi var: soguk baslatma (yuk altindaki CI'da 6 sn'yi asabiliyor)
    // sayfa suresinden yenmesin. Soguk baslatmadan sonra sayfa suresi yeniden baslar.
    const wasWarm = Boolean(warm && warm.ws && warm.ws.readyState === 1 && warm.proc && warm.proc.exitCode === null);
    w = await ensureWarm(exe, Math.max(deadline, Date.now() + BROWSER_START_MS));
    if (!wasWarm) deadline = Math.max(deadline, Date.now() + timeoutMs);
    const { send, events } = w;
    events.length = 0;
    // Once eski belgeyi bosalt (politika kapaliyken): onceki sayfanin zamanlayicilari yeni yakalamanin
    // politikasiyla istek atamasin; ayni URL/hash gezinmesi de her seferinde yeni belge olsun (Codex denetimi).
    w.policy = null;
    // Bosaltma basarisizsa devam edilmez (DeepSeek denetimi): hata yeniden denemede temiz tarayici acar.
    await send('Page.navigate', { url: 'about:blank' }, left());
    w.policy = policy;
    // CDP Fetch WebSocket el sikismasini YAKALAMAZ (olculdu: onizleme-kanal.test.js). Ag katmaninda engelle:
    // statik modda tum ws/wss; dev modda yalniz engelli portlar (Vite HMR'i kesmek yeniden yukleme dongusu yaratir).
    // Not: Edge 158'de Network.setBlockedURLs WebSocket el sikismasini da durdurmadi (olculdu); yine de
    // destekleyen surumler icin istenir. Statik modda asil koruma: sayfa betiklerinden ONCE calisan ve
    // WebSocket'i kapatan betik (ana belge + iframe'ler; Worker icindeki WebSocket kapsam disi, raporda).
    const wsBlock = wsBlockList(policy);
    try { await send('Network.setBlockedURLs', { urlPatterns: wsBlock.map((urlPattern) => ({ urlPattern, block: true })) }, left()); }
    catch { await send('Network.setBlockedURLs', { urls: wsBlock }, left()).catch(() => {}); } // eski Chromium
    if (w.wsGuardId) { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: w.wsGuardId }, left()).catch(() => {}); w.wsGuardId = null; }
    if (policy.authOrigin) {
      const g = await send('Page.addScriptToEvaluateOnNewDocument', { source: WS_GUARD }, left());
      w.wsGuardId = g && g.identifier;
    }
    const scale = dpr === 2 ? 2 : 1;
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: width < 600 }, left());
    // Kaydirma cubugu goruntuye girmesin (kullanici urunu gorur, tarayici kabugunu degil). Eski surumde yoksa sorun degil.
    await send('Emulation.setScrollbarsHidden', { hidden: true }, left()).catch(() => {});
    const nav = await send('Page.navigate', { url }, left());
    if (nav && nav.errorText) {
      const blockedNav = /BLOCKED_BY_CLIENT/.test(nav.errorText) || (policy.blocked.length > 0 && /ABORTED|BLOCKED/.test(nav.errorText));
      const msg = blockedNav ? 'Sayfa yerel olmayan bir adrese yonlendi; goruntu alinmadi.'
        : /UNSAFE_PORT/.test(nav.errorText) ? 'Sayfa acilamadi: bu port tarayici tarafindan guvensiz sayiliyor (' + defaultPort(new URL(url)) + '); gelistirme sunucusunu baska bir porta al.'
          : 'Sayfa acilamadi: ' + nav.errorText + ' (uygulama calisiyor mu?)';
      throw Object.assign(new Error(msg), { code: 'NAV' });
    }
    if (!nav || !nav.frameId || !nav.loaderId) throw new Error('Tarayici gezinme kimligi donmedi.');
    // Bayat DOM korumasi: yalniz bu gezinmenin loaderId'sine ait, yuklenmesi bitmis belge kabul edilir.
    // Deadline dolmus olsa da en az bir dogrulama ve ~1 sn ek sure verilir.
    let navigated = false;
    const stopAt = Math.max(deadline, Date.now() + 1000);
    for (;;) {
      const tree = await send('Page.getFrameTree', {}, left());
      const sameLoad = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.loaderId === nav.loaderId;
      if (sameLoad) {
        const rdy = await send('Runtime.evaluate', { expression: 'document.readyState === "complete" && !!document.body', returnByValue: true }, left());
        if (rdy && rdy.result && rdy.result.value === true) { navigated = true; break; }
      }
      if (Date.now() >= stopAt) break;
      await wait(40);
    }
    if (!navigated) throw new Error('Onizleme yeni belgenin yuklenmesini dogrulayamadi; eski sayfanin DOM verisi kullanilmadi.');
    const status = w.docStatus.get(nav.loaderId);
    w.docStatus.clear();
    if (typeof status === 'number' && status >= 400) throw Object.assign(new Error('Sayfa acilamadi: HTTP ' + status + ' (uygulama calisiyor mu?)'), { code: 'NAV' });
    // Fontlar ve ilk cizim: yazi tipi yuklemesi load olayindan sonra bitebilir; iki kare bekle.
    await send('Runtime.evaluate', { expression: 'Promise.race([document.fonts ? document.fonts.ready.then(() => true) : true, new Promise((r) => setTimeout(r, 1500))]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))', awaitPromise: true, returnByValue: true }, left() + 2000);
    await wait(settleMs);
    const sel = {};
    for (const [id, css] of Object.entries(selectors)) if (typeof css === 'string' && css.length <= 300) sel[id] = css;
    // Olcumler EKRAN GORUNTUSU pikselinde: mobil oykunmede viewport meta yoksa sayfa 980px yerlesimle cizilip
    // kucultulur (visualViewport.scale < 1); CSS pikseli goruntu pikseline cevrilmezse kutular kayar.
    const expr = `(() => { const out = {}; const sel = ${JSON.stringify(sel)}; const z = (window.visualViewport && visualViewport.scale) || 1; const P = (v) => Math.round(v * z);
      for (const [id, css] of Object.entries(sel)) { let e = null; try { e = document.querySelector(css); } catch {}
        if (!e) { out[id] = null; continue; } const r = e.getBoundingClientRect(); const st = getComputedStyle(e);
        out[id] = { x: P(r.left + scrollX), y: P(r.top + scrollY), w: P(r.width), h: P(r.height),
          visible: r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0 }; }
      const els = []; const MEAN = /^(A|BUTTON|INPUT|SELECT|TEXTAREA|LABEL|IMG|SVG|H1|H2|H3|H4|H5|H6|P|LI|TD|TH|SPAN|SMALL|STRONG|EM|NAV|HEADER|FOOTER|SECTION|ARTICLE|FORM|UL|OL|MAIN|ASIDE|FIGURE|DIV)$/i;
      const mkSel = (e) => { if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id)) return '#' + e.id; const parts = []; let n = e;
        for (; n && n.nodeType === 1 && n !== document.body && parts.length < 24; n = n.parentElement) {
          if (n.id && /^[A-Za-z][\\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
          let i = 1; for (let p = n.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === n.tagName) i++;
          parts.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + i + ')'); }
        const anchored = parts[0] && parts[0][0] === '#'; const atBody = !n || n === document.body || n.nodeType !== 1;
        return (anchored ? '' : atBody ? 'body > ' : 'body ') + parts.join(' > '); };
      for (const e of document.body.querySelectorAll('*')) { if (els.length >= 400) break; if (!MEAN.test(e.tagName)) continue;
        const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) continue; const st = getComputedStyle(e);
        if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
        const own = [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
        if (e.tagName === 'DIV' && !own && !e.id && !e.getAttribute('role')) continue;
        const txt = (e.getAttribute('aria-label') || e.placeholder || e.innerText || (e.children.length === 0 ? e.textContent : '') || e.alt || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        const css = mkSel(e);
        if (!css || css.length > 300) continue;
        const tvEl = e.closest('[data-tuval]'); const tv = tvEl ? String(tvEl.getAttribute('data-tuval')).slice(0, 100) : undefined;
        els.push({ sel: css, tag: e.tagName.toLowerCase(), text: txt, tv, x: P(r.left + scrollX), y: P(r.top + scrollY), w: P(r.width), h: P(r.height) }); }
      let styles = { colors: [], fonts: [] };
      try { styles = (${collectStyles.toString()})(); } catch {}
      const hasLayerLocks = ${checkLayerLocks === true} && !!document.querySelector('link[data-tuval-layer][data-tuval-locked="1"]')
        && !!document.querySelector('link[data-tuval-layer]:not([data-tuval-locked="1"])');
      return { boxes: out, elements: els, styles, hasLayerLocks, title: document.title.slice(0, 120), docH: Math.min(P(document.documentElement.scrollHeight), 4000), host: location.hostname, origin: location.origin }; })()`;
    const ev = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, left());
    const info = (ev && ev.result && ev.result.value) || { boxes: {}, title: '', docH: height };
    if (!LOOPBACK.has(info.host) || (policy.authOrigin && info.origin !== policy.authOrigin)) throw Object.assign(new Error('Sayfa yerel olmayan bir adrese yonlendi; goruntu alinmadi.'), { code: 'NAV' });
    let probeValue;
    if (typeof probe === 'string' && probe) {
      const pr = await send('Runtime.evaluate', { expression: '(async () => (' + probe + '))()', awaitPromise: true, returnByValue: true }, left() + 2000);
      probeValue = pr && pr.exceptionDetails ? { error: String(pr.exceptionDetails.text || 'probe') } : pr && pr.result ? pr.result.value : undefined;
    }
    const fullH = Math.max(height, info.docH || height);
    // Tam sayfa: olculen belge yuksekligi kadar (en cok 4000 px). Yalniz gorunur alan alinirsa uzun sayfanin alti
    // hic gorunmuyor ve arayuz goruntuyu fullH'ye esnettigi icin kutular kayiyordu (Sprint 7, gercek prototipte olculdu).
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: fullH, scale: 1 } }, left());
    // Olcum ve goruntu ayni belgeye ait olmali: arada baska bir gezinme olduysa sonucu at.
    const after = await send('Page.getFrameTree', {}, left());
    if (!after || !after.frameTree || after.frameTree.frame.loaderId !== nav.loaderId) throw new Error('Onizleme sirasinda sayfa baska bir belgeye gecti; goruntu kullanilmadi.');
    let lockOverrides;
    if (info.hasLayerLocks) {
      try {
        const expression = `(() => {
          const links = [...document.querySelectorAll('link[data-tuval-layer]')].filter(link => link.sheet && !link.sheet.disabled);
          const unlocked = links.filter(link => link.dataset.tuvalLocked !== '1');
          if (!unlocked.length || unlocked.length === links.length) return [];
          const elements = [document.body, ...document.querySelectorAll('[data-tuval]')].filter((el, i) => i === 0 || el !== document.body).slice(0, 60);
          const props = ['color', 'backgroundColor', 'borderTopColor', 'borderTopWidth', 'fontSize', 'fontFamily', 'borderRadius', 'paddingTop', 'opacity', 'display'];
          const read = () => elements.map(el => {
            const style = getComputedStyle(el);
            return props.map(prop => style[prop]);
          });
          const withAll = read(), overrides = [];
          try {
            for (const link of unlocked) link.sheet.disabled = true;
            const lockedOnly = read();
            for (const link of links) link.sheet.disabled = true;
            const baseOnly = read();
            for (const [i, el] of elements.entries()) {
              const target = (el.getAttribute('data-tuval') || 'body').slice(0, 100);
              for (const [k, prop] of props.entries()) {
                const lockedValue = lockedOnly[i][k], actualValue = withAll[i][k];
                if (lockedValue === baseOnly[i][k] || actualValue === lockedValue) continue;
                overrides.push({ target, prop, lockedValue: lockedValue.slice(0, 200), actualValue: actualValue.slice(0, 200) });
                if (overrides.length === 10) return overrides;
              }
            }
            return overrides;
          } finally {
            for (const link of links) link.sheet.disabled = false;
          }
        })()`;
        const value = (await send('Runtime.evaluate', { expression, returnByValue: true }, 500))?.result?.value;
        if (Array.isArray(value) && value.length) lockOverrides = value;
      } catch { /* The PNG is already captured. */ }
    }
    w.idleTimer = setTimeout(closeWarm, 800);
    if (w.idleTimer.unref) w.idleTimer.unref();
    w.policy = null; // yakalamalar arasi sayfanin her istegi engellenir
    const pngBuf = Buffer.from(shot.data, 'base64');
    const isPng = pngBuf.length >= 24 && pngBuf[0] === 0x89 && pngBuf[1] === 0x50 && pngBuf[2] === 0x4e && pngBuf[3] === 0x47;
    const pixelWidth = isPng ? pngBuf.readUInt32BE(16) : width * scale;
    const pixelHeight = isPng ? pngBuf.readUInt32BE(20) : fullH * scale;
    const out = { png: pngBuf, boxes: info.boxes, elements: Array.isArray(info.elements) ? info.elements : [], styles: info.styles, width, height: fullH, pixelWidth, pixelHeight, dpr: scale, url, title: info.title, blocked: policy.blocked.slice(0, 50) };
    if (probeValue !== undefined) out.probe = probeValue;
    if (lockOverrides) out.lockOverrides = lockOverrides;
    return out;
  } catch (e) {
    if (w) w.policy = null;
    closeWarm();
    throw e;
  }
}

module.exports = {
  setProfileBase, allowedUrl, capture, browserPath, requestPolicy, wsBlockList, needsNoSandbox, browserArgs, isBrowserUnsafePort, listenBrowserSafe, PREVIEW_KEY_HEADER: 'x-tuval-preview-key' };
