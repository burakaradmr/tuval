'use strict';
// Tuval Claude Code hook giris noktasi.
// stdin'den resmi hook JSON'unu okur; olay adina gore servise gider.
// Kurallar: PreToolUse'ta HER hata -> deny (fail-closed). stdout'a yalniz JSON.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redact, request, baseUrl, dataDir, patchParse } = require('./common');
// Yardimci uzak erisim bicimleyicisi tembel yuklenir (B1 ilkesi): yuklenemezse kapi yine calisir (fail-closed).
let uzakMod;
function formatAccess(access) {
  if (uzakMod === undefined) {
    try { uzakMod = require('./uzak'); } catch { uzakMod = null; }
  }
  return uzakMod && typeof uzakMod.formatAgentAccessLines === 'function' ? uzakMod.formatAgentAccessLines(access) : [];
}
// Tasarim taslagi modulu TEMBEL yuklenir (S9 canli bulgusu B1): eksik/bozuk bir yardimci modul kapinin kendisini
// oldurmemeli. Yuklenemezse taslak muafiyeti yoktur (yazma normal kapiya gider: fail-closed), taslak talimati verilmez.
let prototipMod;
function prototip() {
  if (prototipMod === undefined) {
    try { prototipMod = require('./prototip'); } catch (e) { prototipMod = null; logErr('prototip modulu yuklenemedi: ' + (e && e.message)); }
  }
  return prototipMod;
}
function isDraft(sid, filePath) {
  const m = prototip();
  return !!m && m.isDraftWrite(dataDir(), sid, filePath);
}
const DRAFT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

// Alt ajan (Task/Agent) KAPIDA: alt ajan kendi oturumunda kendi araclarini calistirir ve
// ana oturumun kararini devralmaz; muaf tutulursa onay kapisi tamamen atlanir (bkz. test/cekirdek-guven).
// WebFetch: yerel servise (onay ucuna) istek atabilecek tek kapisiz ag araci oldugu icin kapida.
const TUVAL_MCP = /^mcp__(?:plugin_tuval_)?tuval__tuval_(?:plan|bekle|ek_oku|proje_baglami)$/;
// Eklenti kipinde projedeki baska bir 'tuval' adli MCP sunucusu muaf sayilmasin.
const TUVAL_MCP_EKLENTI = /^mcp__plugin_tuval_tuval__tuval_(?:plan|bekle|ek_oku|proje_baglami)$/;
// Kapi IZIN LISTESIYLE calisir (Fable H1): yalniz asagidaki salt-okunur / yalniz-ajan-ici araclar kapi disidir.
// Listede olmayan HER arac (yeni ya da bilinmeyen yazma araclari dahil) kapiya girer: fail-closed.
// WebFetch kapida: yerel servise (onay ucuna) istek atabilir. Monitor/SendMessage komut calistirir/iletir: kapida.
const READONLY_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'ToolSearch', 'Skill',
  'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'BashOutput',
  'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  'ListMcpResourcesTool', 'ReadMcpResourceTool',
  // Codex list_mcp_resources / list_mcp_resource_templates bilerek listede DEGIL (S9 lider karari): ucuncu taraf MCP
  // sunucusunun listeleme isleyicisinin yan etkisiz oldugu garanti edilemez; plandan once kapida kalirlar.
]);
const SID_RE = /^[\w.\-:]{1,100}$/;
const SELF_PLAN = path.resolve(__dirname, 'plan.js');
const MAX_CONTEXT = 8000;

// Hook zaman asimi (settings: 300 sn) altinda kal. Istemci, sunucunun
// wait_ms yanitindan sonra kapanmasi icin biraz daha uzun bekler.
const GATE_WAIT_MS = Math.max(1000, Math.min(Number(process.env.TUVAL_GATE_WAIT_MS) || 280000, 280000));
const GATE_CLIENT_MS = GATE_WAIT_MS + 8000;

let emitted = false;
let currentEvent = null;
let currentSid = null;

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function out(obj) {
  if (emitted) return;
  emitted = true;
  // Tek JSON nesnesi; baska hicbir sey stdout'a yazilmaz.
  // Senkron yazim: surec cikarken karar kaybolmasin.
  const s = JSON.stringify(obj) + '\n';
  try { fs.writeSync(1, s); } catch {
    try { process.stdout.write(s); } catch {
      // Karar iletilemedi: PreToolUse/bilinmeyen olayda exit 2 + onFailure:block fail-closed.
      if (currentEvent === 'PreToolUse' || currentEvent == null) process.exitCode = 2;
    }
  }
}
function logErr(msg) {
  try { fs.writeSync(2, 'tuval-hook: ' + clip(redact(msg), 400) + '\n'); } catch { /* yok */ }
}
function validSid(sid) { return typeof sid === 'string' && SID_RE.test(sid); }

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      // Ajana giden karar metni maskelenmez (kullanici kararini bozardi; Fable H3). Log'lar maskeli kalir.
      permissionDecisionReason: clip(String(reason || ''), 10000),
    },
  };
}
// Tuval yalnizca ENGELLER; izin VERMEZ. Kapi gecse bile `permissionDecision:"allow"` donulmez:
// allow, Claude Code'un kendi izin istemini atlatir (onaydan sonra her Bash komutu sorgusuz calisirdi).
// Karar verilmez, normal izin akisi surer; varsa yalniz baglam eklenir.
function passThrough(context) {
  const c = context ? clip(String(context), MAX_CONTEXT) : ''; // karar baglami maskelenmez (H3)
  if (!c) return MARK_PASS ? { tuval_pass: true } : null; // cikti yok = karar yok
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: c } };
}
// Tek istisna: plan.js cagrisi (kati dogrulanmis, yalniz Tuval'a plan gonderir). Izin istemi
// headless oturumda plan gonderimini kilitleyecegi icin acikca izin verilir.
const CODEX = process.argv.includes('--codex');
// Oturum etiketi (yalniz gorunum): agy kancasi hook.js'i TUVAL_AJAN=agy ile calistirir.
const AJAN = CODEX ? 'codex' : (process.env.TUVAL_AJAN === 'agy' ? 'agy' : 'claude-code');
// Antigravity koprusu bos cikti ile "karar yok"u ayirt edemiyor; isaretci isteyince acikca bildirilir.
const MARK_PASS = process.env.TUVAL_HOOK_MARKER === '1';
function allowPlan(decisionReason) {
  if (CODEX) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: clip(redact(String(decisionReason || '')), 500),
    },
  };
}
// Yazma isleminin ozeti: ayni hazirlanmis icerigin yeniden denenmesini servis bununla tanir.
// Icerik servise GITMEZ; yalniz sha256 gider.
function opSha(tool, input) {
  const fp = input.file_path || input.notebook_path || input.path || '';
  let body;
  if (tool === 'Write') body = String(input.content == null ? '' : input.content);
  else if (tool === 'Edit') body = String(input.old_string == null ? '' : input.old_string) + '\u0000' + String(input.new_string == null ? '' : input.new_string);
  else if (tool === 'Bash' || tool === 'PowerShell') body = String(input.command || '');
  else body = JSON.stringify(input);
  return crypto.createHash('sha256').update(tool + '\u0000' + fp + '\u0000' + body).digest('hex');
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch { /* yok */ }
      resolve(buf);
    };
    timer = setTimeout(() => {
      // Girdi gelmedi: sureci asili birakma.
      try { process.stdin.destroy(); } catch { /* yok */ }
      finish();
    }, timeoutMs || 5000);
    if (timer.unref) timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { if (buf.length < 16 * 1024 * 1024) buf += c; });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

async function sendEvent(sid, type, data) {
  if (!validSid(sid)) return;
  try {
    await request('POST', '/api/event', Object.assign({ session_id: sid, type }, data || {}), { timeoutMs: 2500 });
  } catch { /* olay kaydi basarisizsa akisi bozma */ }
}
async function reportHookError(sid, message) {
  if (!validSid(sid)) return;
  try {
    await request('POST', '/api/event', {
      session_id: sid, type: 'hook_error', message: clip(redact(String(message || '')), 300),
    }, { timeoutMs: 1500 });
  } catch { /* sessiz gec */ }
}

// ---------------- komut ayristirma (kapi muafiyeti) ----------------

// Guvenli basit komut tokenlestirici. Zincirleme/yonlendirme/degisken
// genisletmesi iceren komutlar null doner; bunlar kapidan gecer.
function tokenize(cmd) {
  const tokens = [];
  let cur = '';
  let has = false;
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\0') return null;
    // Satir sonu tek tirnak icinde kabukta duz metindir (cok satirli plan JSON'u); disinda komut ayiricidir.
    if ((ch === '\n' || ch === '\r') && quote !== 'single') return null;
    if (quote === 'single') {
      if (ch === "'") quote = null;
      else cur += ch;
      has = true;
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') { quote = null; continue; }
      // Cift tirnak icinde kabuk genisletmesi olabilir; muafiyet verme.
      if (ch === '`' || ch === '$') return null;
      if (ch === '\\') {
        const n = cmd[i + 1];
        if (n === undefined) return null;
        if ('"\\$`'.indexOf(n) !== -1) { cur += n; i++; continue; }
        cur += '\\';
        continue;
      }
      cur += ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) { tokens.push(cur); cur = ''; has = false; }
      continue;
    }
    // Tirnaksiz ters egik cizgi kabukta kacis karakteridir (\' tirnak ACMAZ); bu ayristirici onu
    // modellemez. Guvenli taraf: muafiyet verme (Codex denetimi, bulgu 1).
    if (ch === '\\') return null;
    if (ch === "'") { quote = 'single'; has = true; continue; }
    if (ch === '"') { quote = 'double'; has = true; continue; }
    // Tirnaksiz kabuk metasembolleri: zincirleme, yonlendirme, genisletme,
    // glob, yorum ve blok isaretleri.
    if (/[;&|<>`$(){}\[\]*?!~#^%]/.test(ch)) return null;
    cur += ch;
    has = true;
  }
  if (quote) return null;
  if (has) tokens.push(cur);
  return tokens;
}

function baseName(p) {
  return String(p).replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
}

// Komut adi YALIN olmali (yol yok): "./echo" ya da "C:/x/node" gibi sahte ikililer muaf sayilmaz.
function bareName(t) {
  const s = String(t);
  return /[\\/]/.test(s) ? '' : s.toLowerCase().replace(/\.exe$/, '');
}

function isPlanInvocation(tokens, cwd) {
  if (tokens.length < 2) return false;
  if (bareName(tokens[0]) !== 'node') return false;
  const script = tokens[1];
  if (!script || /\.\.(\/|\\)/.test(script)) return false;
  let resolved;
  try { resolved = path.resolve(cwd || process.cwd(), script); } catch { return false; }
  if (resolved.toLowerCase() !== SELF_PLAN.toLowerCase()) return false;
  if (!tokens.includes('--session') && !tokens.includes('--help') && !tokens.includes('-h')) return false;
  // Yalniz bilinen plan.js secenekleri; baska arg/pozisyonel -> kapiya.
  for (let i = 2; i < tokens.length; i++) {
    const a = tokens[i];
    if (a === '--session') {
      i++; const v = tokens[i];
      if (!v || !SID_RE.test(v) || v !== currentSid) return false;
      continue;
    }
    if (a === '--cwd' || a === '--summary') {
      i++; if (!tokens[i]) return false;
      continue;
    }
    if (a === '--json') {
      i++; const v = tokens[i];
      if (!v) return false;
      try { JSON.parse(v); } catch { return false; }
      continue;
    }
    if (a === '--json-base64') {
      i++; const v = tokens[i];
      if (!v || !/^[A-Za-z0-9+/=]+$/.test(v)) return false;
      continue;
    }
    // --url muaf DEGIL: kimlik basligi baska bir yerel dinleyiciye tasinabilir (Codex denetimi, bulgu 8).
    if (a === '--help' || a === '-h' || a === '--wait' || a === '--from-draft') continue; // --from-draft: yalniz bu oturumun taslak plan.json'u
    return false;
  }
  return true;
}

const SIMPLE_READ = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'where', 'which',
  'get-childitem', 'get-content', 'get-location',
  'get-item', 'get-command', 'test-path', 'resolve-path', 'select-string',
]);
// Tuval'in kendi veri klasoru (servis anahtari burada): okuma komutu bunu hedefliyorsa muaf degil.
function touchesTuvalData(tokens, cwd) {
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/[.\s]+$/, '').toLowerCase();
  const dd = norm(dataDir());
  return tokens.slice(1).some((a) => {
    // Goreli yol cozulur (../../.tuval/...), Windows'un yok saydigi sondaki nokta/bosluk kirpilir.
    let abs = '';
    try { abs = norm(path.resolve(cwd || process.cwd(), String(a))); } catch { /* yok */ }
    return [norm(a), abs].some((v) => v.includes(dd) || /(^|\/)\.tuval(\/|$)/.test(v) ||
      /(^|\/)src\/data(\/|$)/.test(v) || /(^|\/)token$/.test(v));
  });
}

function versionOnly(tokens) {
  if (tokens.length !== 2) return false;
  return /^(-v|-V|--version|-h|--help)$/.test(tokens[1]);
}

function gitReadOnly(tokens) {
  if (tokens.length === 2 && /^(--version|-v|--help)$/.test(tokens[1])) return true;
  const sub = String(tokens[1] || '').toLowerCase();
  // diff/show/blame muaf degil: dis diff/textconv yardimcisi calistirabilir (git secenek kisaltmalari
  // engel listesini atlatiyordu; Codex denetimi, bulgu 4). Yalniz bilinen zararsiz bayraklar.
  if (!['status', 'log', 'rev-parse', 'ls-files', 'describe', 'version'].includes(sub)) return false;
  const OK = /^(--short|-s|--porcelain|--branch|-b|--oneline|--stat|--name-only|--decorate|--graph|--all|--show-toplevel|--abbrev-ref|--is-inside-work-tree|--tags|--always|-n|-\d{1,4}|--max-count=\d{1,4})$/;
  for (const a of tokens.slice(2)) {
    if (a.startsWith('-') && !OK.test(a)) return false;
  }
  return true;
}

function isReadOnly(tokens, cwd) {
  if (!tokens.length) return false;
  const exe = bareName(tokens[0]);
  if (!exe) return false; // yol iceren komut adi: muaf degil
  // Ortam degiskeni atamasi (FOO=bar cmd) muafiyet sayilmaz.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return false;
  if (SIMPLE_READ.has(exe)) return !touchesTuvalData(tokens, cwd);
  if (exe === 'git') return gitReadOnly(tokens);
  if (['node', 'npm', 'npx', 'claude', 'python', 'py'].includes(exe)) return versionOnly(tokens);
  return false;
}

function exemption(tool, input, cwd) {
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const cmd = input && typeof input.command === 'string' ? input.command : '';
  if (!cmd) return null;
  const tokens = tokenize(cmd);
  if (!tokens || !tokens.length) return null;
  if (isPlanInvocation(tokens, cwd)) {
    return { kind: 'plan', reason: 'TUVAL: plan.js cagrisi kapi disi (plan gonderimi icin).' };
  }
  if (isReadOnly(tokens, cwd)) {
    return { kind: 'readonly', reason: 'TUVAL: salt-okunur komut kapi disi.' };
  }
  return null;
}

// ---------------- ozet ve kanit ----------------

function byteLen(v) { return Buffer.byteLength(String(v == null ? '' : v), 'utf8'); }

function summarize(tool, input) {
  input = input && typeof input === 'object' ? input : {};
  const fp = input.file_path || input.notebook_path || input.path || '';
  switch (tool) {
    case 'Write': return `Write ${fp} (${byteLen(input.content)} bayt icerik)`;
    case 'Edit': return `Edit ${fp} (${byteLen(input.old_string)} -> ${byteLen(input.new_string)} bayt)`;
    case 'MultiEdit': return `MultiEdit ${fp} (${Array.isArray(input.edits) ? input.edits.length : 0} duzenleme)`;
    case 'NotebookEdit': return `NotebookEdit ${fp}`;
    case 'Bash':
    case 'PowerShell': return `${tool} ${input.command || ''}`;
    default:
      if (typeof tool === 'string' && tool.startsWith('mcp__')) {
        const keys = Object.keys(input).sort().slice(0, 12).join(',');
        return `${tool} (alanlar: ${keys || '-'})`;
      }
      return String(tool || 'arac');
  }
}

function fileDigest(file) {
  if (!file) return {};
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { bytes: st.size };
    if (st.size > 50 * 1024 * 1024) return { bytes: st.size }; // cok buyuk: hash atla
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    } finally { fs.closeSync(fd); }
    return { sha256: h.digest('hex'), bytes: st.size };
  } catch { return {}; }
}

// ---------------- olay isleyicileri ----------------

function patchAlanlari(input, cwd) {
  const r = patchParse(input);
  const kok = String(typeof cwd === 'string' && cwd ? cwd : process.cwd()).replace(/[\\/]+$/, '');
  const mutlak = (f) => path.isAbsolute(f) || /^[A-Za-z]:[\\/]/.test(f);
  return {
    file_paths: r.paths.slice(0, 60).map((f) => (mutlak(f) ? f : kok + '/' + f)),
    file_paths_total: r.paths.length,
    file_paths_error: r.hata || undefined,
  };
}

// Yazma YALNIZ bu oturumun taslak klasorune mi? Yalniz Write/Edit/MultiEdit (tek, mutlak yol). Codex apply_patch icin
// taslak muafiyeti BILEREK yok (S9 lider karari): yama ayristiricisi ile Codex'in yorumu ayrisabilir ve tasima/silme
// hedefleri vardir; apply_patch her zaman normal kapidan gecer. Codex tasarim sayfalarini tuval_plan'a satir ici verir.
function draftOnly(tool, input, sid) {
  return DRAFT_TOOLS.has(tool) && isDraft(sid, input.file_path);
}

// Kapi gozlemi: bu PreToolUse kancasi GERCEKTEN calisti. Kapi istegi (/api/gate) atmayan muaf yollar (plan araci,
// plan.js) da servise bildirir; servis "kancalar calismiyor olabilir" uyarisini yalniz /api/gate ya da bu olayla kaldirir.
async function preGoruldu(sid, tool) {
  await sendEvent(sid, 'pretool_seen', { tool: clip(String(tool || ''), 80) });
}

async function handlePre(p) {
  const tool = typeof p.tool_name === 'string' ? p.tool_name : '';
  if (READONLY_TOOLS.has(tool)) return; // salt-okunur arac: karar yok

  const sid = p.session_id;
  if (!validSid(sid)) {
    out(deny('TUVAL: Hook girdisinde gecerli session_id yok. Guvenlik icin islem engellendi (fail-closed).'));
    return;
  }

  const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
  // Tuval'in kendi MCP plan araclari (eklenti: mcp__plugin_tuval_tuval__*, proje .mcp.json: mcp__tuval__*).
  // Ad TAM eslesmeli; yalniz bu oturumun kimligiyle cagrilabilir (baska oturumun planina dokunulamaz).
  if (EKLENTI ? TUVAL_MCP_EKLENTI.test(tool) : TUVAL_MCP.test(tool)) {
    if (input.session_id !== sid) {
      out(deny(`TUVAL: ${tool} yalniz bu oturumun kimligiyle cagrilabilir (session_id: ${sid}).`));
      return;
    }
    await preGoruldu(sid, tool);
    out(allowPlan('TUVAL: plan araci kapi disi (yalniz bu oturum).'));
    return;
  }
  // Tasarim taslagi: Tuval veri klasorunde, bu oturuma ozel klasordeki <sayfa>.html / ortak.css (proje disi).
  if (draftOnly(tool, input, sid)) {
    out(allowPlan('TUVAL: tasarim taslagi (Tuval veri klasoru, proje disi) kapi disi.'));
    return;
  }
  const ex = exemption(tool, input, p.cwd);
  if (ex) {
    // plan.js: acik izin. Salt-okunur komut: karar yok (kapi disi ama Claude Code'un kendi izni gecerli).
    if (ex.kind === 'plan') { await preGoruldu(sid, tool); out(allowPlan(ex.reason)); }
    return;
  }

  const summary = clip(redact(summarize(tool, input)), 240);
  let r;
  try {
    r = await request('POST', '/api/gate', {
      session_id: sid,
      agent: AJAN,
      tool_name: tool,
      tool_use_id: typeof p.tool_use_id === 'string' ? p.tool_use_id : '',
      summary,
      op_sha: opSha(tool, input),
      cwd: typeof p.cwd === 'string' ? p.cwd : process.cwd(),
      file_path: clip(String(input.file_path || input.notebook_path || input.path || ''), 300),
      command: (tool === 'Bash' || tool === 'PowerShell') && typeof input.command === 'string' ? clip(redact(input.command), 300) : undefined,
      // Dar/siki mod komut karari TAM komutla verilmeli; ama sir servise gitmez (maskeleme degismezi). Bu yuzden
      // hook yalniz "gonderilen ozet komutun kendisi mi?" bilgisini verir: maskeleme bir sey degistirdiyse ya da
      // komut 300 karakteri asiyorsa command_exact=false olur ve servis komutu guvenli SAYMAZ.
      command_exact: (tool === 'Bash' || tool === 'PowerShell') && typeof input.command === 'string'
        ? input.command.length <= 300 && redact(input.command) === input.command : undefined,
      // Codex apply_patch dosya yolu tasimaz; yamanin TUM hedefleri (tasima dahil) gonderilir. Goreli yollar ajanin
      // o anki klasorune metin olarak eklenir (path.resolve YOK: ".." kaybolmasin, kapi reddetsin).
      ...(tool === 'apply_patch' ? patchAlanlari(input, p.cwd) : {}),
      wait_ms: GATE_WAIT_MS,
    }, { timeoutMs: GATE_CLIENT_MS });
  } catch (e) {
    const msg = `TUVAL: Yazma kapisi servisine ulasilamadi (${baseUrl()}). Islem ENGELLENDI (fail-closed). Servisi baslatip tekrar dene. Ayrinti: ${e && e.message}`;
    logErr(msg);
    await reportHookError(sid, 'gate istegi basarisiz: ' + (e && e.message));
    out(deny(msg));
    return;
  }

  const j = r && r.json;
  if (!r || r.status !== 200 || !j || typeof j.action !== 'string') {
    const why = r ? `HTTP ${r.status}` : 'yanit yok';
    const msg = `TUVAL: Kapi yaniti gecersiz (${why}). Islem ENGELLENDI (fail-closed).`;
    logErr(msg);
    await reportHookError(sid, 'gecersiz kapi yaniti: ' + why + ' ' + clip(r && r.text, 200));
    out(deny(msg));
    return;
  }

  if (j.action === 'pass') {
    const o = passThrough(j.context || '');
    if (o) out(o);
    return;
  }
  if (j.action === 'deny') {
    out(deny(j.reason || 'TUVAL: Kullanici islemi reddetti.'));
    return;
  }
  if (j.action === 'timeout') {
    const msg = `TUVAL: Kullanici onayi zamaninda gelmedi; islem ENGELLENDI (fail-closed). ${j.reason || ''}`;
    out(deny(msg));
    return;
  }
  out(deny('TUVAL: Bilinmeyen kapi yaniti (' + j.action + '); islem ENGELLENDI (fail-closed).'));
}

function shellQuote(s) {
  s = String(s == null ? '' : s);
  if (s.indexOf("'") === -1) return "'" + s + "'";
  return '"' + s.replace(/(["\\$`])/g, '\\$1') + '"';
}

const EKLENTI = process.argv.includes('--eklenti');
function pluginInstructions(sid, access) {
  const session = validSid(sid) ? sid : '<oturum-kimligi>';
  const accessLines = formatAccess(access);
  return [
    'TUVAL karar kapisi bu oturumda etkin.',
    `Oturum kimligi: ${session}`,
    ...accessLines,
    'Kod yazmadan once tuval-plan skill\'ini oku ve plani tuval_plan araciyla (session_id yukaridaki kimlik) kullanici onayina gonder. Onaya kadar yazma ve komut araclari kapali; Read/Grep/Glob serbest.',
    'ONAY BAGLANTISINI SUN: tuval_plan plani gonderip onay baglantisini (varsa Tailscale adresini) hemen dondurur. Once kullaniciya sohbet ekraninda bu baglantiyi kisa ve net bicimde yaz (Tailscale varsa telefon/uzak erisim adresini one cikar, yalniz localhost yazma), hemen ardindan ayni turda tuval_bekle aracini ayni session_id ile cagirarak onayi bekle.',
    'Onay beklenirken turu bitirme: tuval_bekle "henuz onay yok" derse tekrar tekrar "onay bekliyorum" yazmadan ayni session_id ile tuval_bekle cagrisini surdur.',
  ].join('\n');
}

// Gorunen urun (web sayfasi/uygulama ekrani) icin gercege yakin tasarim prototipi talimati.
// Codex (S9 lider karari, bilinen sinir): apply_patch icin taslak muafiyeti yok; Codex taslak DOSYASI yazamaz.
// Bu yuzden tasarim sayfalarini tuval_plan'a satir ici (prototype.pages[].html, prototype.css) verir.
const variantInstruction = '  - Aynı sayfanın farklı durumları (mobil menü açık, form hatası gibi) için variantOf ve stateLabel kullanabilirsin.';
const layerInstruction = '  - Her tasarım isteğini ayrı bir prototype.layers[] öğesi olarak gönder (id, label, css veya patches). Yamaların target alanı data-tuval kimliğidir. page yoksa ortak hedef tüm sayfa ve varyantlarda güncellenir. Tasarım turunda taban sayfalarını koru ve kilitli katmanlara dokunma.';
function designInstructionsCodex() {
  return [
    'TUVAL TASARIM: Plan gorunen bir urun (site, sayfa, uygulama ekrani) iceriyorsa kullanici kutu cizimi degil URUNUN GERCEGE YAKIN GORUNUMUNU gormek ister. Plana her sayfa icin tasarim prototipi ekle:',
    '  - Codex\'te taslak dosyasi YAZILAMAZ (apply_patch onaydan once her zaman kapidadir). Her sayfanin HTML\'ini (yalniz <body> icerigi) tuval_plan cagrisinda "prototype":{"css":"<ortak stil>","pages":[{"id":"ana-sayfa","title":"Ana Sayfa","path":"/index.html","html":"<...>"},...]} icinde SATIR ICI ver. sayfa-id: kucuk harf/rakam/tire.',
    '  - Gercek urun gibi tasarla: gercek metinler (lorem ipsum degil), renk paleti, tipografi, bosluklar, butonlar, kartlar; mobil icin @media. Betik CALISMAZ, dis kaynak (CDN, web fontu, uzak gorsel) YUKLENMEZ: gorselleri satir ici SVG, CSS degrade ya da data: adresiyle ciz; sistem yazi tiplerini kullan.',
    '  - Her plan ogesinin gorunen karsiligina data-tuval="<item id>" ekle (kullanici gorselde tiklayip o karari secer). Navbar/footer gibi ortak parcalari her sayfada AYNI id ile tekrarla.',
    '  - Mevcut uygulamayi degistiriyorsan prototip degisiklikten SONRAKI gorunumu gostersin. path: sayfanin GERCEK uygulamadaki yolu.',
    variantInstruction,
    layerInstruction,
    '  - TASARIM TURU: kullanici "Tasarimi guncelle" ile gorsel notlar gonderebilir (onay degil). O zaman yalniz prototipi guncelleyip plani yeniden gonder; proje koduna gecme. Onaydan sonra kodu onaylanan tasarima sadik yaz.',
  ].join('\n');
}

function designInstructions(draft) {
  return [
    'TUVAL TASARIM: Plan gorunen bir urun (site, sayfa, uygulama ekrani) iceriyorsa kullanici kutu cizimi degil URUNUN GERCEGE YAKIN GORUNUMUNU gormek ister. Plani gondermeden once her sayfa icin tasarim prototipi yaz:',
    `  - Write ile su klasore yaz (proje DISI; onaysiz yazilabilir, proje dosyasi DEGILDIR): ${draft}/<sayfa-id>.html (yalniz <body> icerigi) ve ortak stil icin ${draft}/ortak.css. sayfa-id: kucuk harf/rakam/tire (or. ana-sayfa, hakkimda).`,
    `  - Plan JSON'unu da ${draft}/plan.json olarak Write ile yazip --json yerine --from-draft ile gonderebilirsin (kesme isareti ve tirnak sorunu olmaz; Turkce metinler icin onerilir).`,
    '  - Gercek urun gibi tasarla: gercek metinler (lorem ipsum degil), renk paleti, tipografi, bosluklar, butonlar, kartlar; mobil icin @media. Betik CALISMAZ, dis kaynak (CDN, web fontu, uzak gorsel) YUKLENMEZ: gorselleri satir ici SVG, CSS degrade ya da data: adresiyle ciz; sistem yazi tiplerini kullan.',
    '  - Her plan ogesinin gorunen karsiligina data-tuval="<item id>" ekle (kullanici gorselde tiklayip o karari secer). Navbar/footer gibi ortak parcalari her sayfada AYNI id ile tekrarla.',
    '  - Mevcut uygulamayi degistiriyorsan prototip degisiklikten SONRAKI gorunumu gostersin (Tuval oncesini canli uygulamadan alir).',
    '  - Plan JSON\'una ekle: "prototype":{"pages":[{"id":"ana-sayfa","title":"Ana Sayfa","path":"/index.html"},...]} (html verme; Tuval dosyadan okur). path: sayfanin GERCEK uygulamadaki yolu; Tuval onaydan sonra uygulamayi onaylanan tasarimla karsilastirir.',
    variantInstruction,
    layerInstruction,
    '  - TASARIM TURU: kullanici "Tasarimi guncelle" ile gorsel notlar gonderebilir (onay degil). O zaman YALNIZ taslak dosyalarini guncelle, plani yeniden gonder; proje koduna gecme. Onaydan sonra kodu onaylanan tasarima sadik yaz (renk, yazi, metin, yerlesim).',
  ].join('\n');
}

function planInstructions(sid, cwd, access) {
  const script = path.join(__dirname, 'plan.js').replace(/\\/g, '/');
  const dir = String(cwd || process.cwd()).replace(/\\/g, '/');
  const session = validSid(sid) ? sid : '<oturum-kimligi>';
  const accessLines = formatAccess(access);
  return [
    'TUVAL karar kapisi bu oturumda etkin.',
    `Oturum kimligi: ${session}`,
    ...accessLines,
    'Kod yazmadan ONCE yapilandirilmis plani Tuval\'a gonder; kullanici onaylayana kadar Write/Edit/MultiEdit/NotebookEdit/Bash/PowerShell ve MCP yazma araclari kapalidir.',
    'ONEMLI AKIS: plan komutu kullanicinin Tuval\'daki onayini BEKLER ve onayli kararlari cikti olarak verir. Plan gondermeden once veya gonderim sonrasi kullaniciya yukaridaki Tuval onay baglantisini (varsa Tailscale adresini) paylas. Kullanici kararlari degistirmis olabilir; kodu YALNIZ o ciktidaki kararlara gore yaz.',
    'Plani gonderdikten sonra turu BITIRME ve kullaniciya "onay bekliyorum" yazip durma; onay ciktisi gelmeden kod hazirlama. Cikti "Henuz onay yok" derse verilen --wait komutunu calistirarak beklemeyi surdur.',
    'Plan ogeleri kullanicinin degistirebilecegi somut davranis kararlari olsun; her ogede tek davranis, 6-16 oge. Yalniz arayuz degil: ekranlar, bilesenler, ozellikler, veri, API, kurallar.',
    'TUVAL CIZIMI: kullanici plani metin listesi olarak degil, CIZILMIS TASLAK olarak gorur ve ogeye tiklayip degistirir. Bu yuzden her arayuz ogesine cizim ipuclari ekle:',
    '  - Her ekran icin kind:"screen", shape:"screen" olan bir oge. Ekrandaki HER gorunur parca (baslik, metin, kelime, dugme, giris alani, liste, gorsel) ayri bir kind:"component" ogesi; "parent" alaninda ekranin (veya icinde durdugu kartin) id\'si.',
    '  - shape: screen|card|heading|text|button|input|list|image|toggle|nav|box   sample: ekranda gorunecek kisa ornek icerik (or. "apple", "Goster")   state: "visible" veya "hidden" (ilk acilistaki durum).',
    '  - DOSYALAR: her ogeye, o kararin yazilacagi dosyalari "files" ile ekle (proje kokune gore goreli yol; or. ["index.html"] ya da ["src/kart.js","src/stil/"]). Onaydan sonra YALNIZ planda bildirilen dosyalara yazabilirsin; baska dosya gerekirse plani o dosyayla yeniden gonder.',
    '  - DEGISIM: mevcut kodu okuduktan sonra her ogeye change ekle: "new" (yeni eklenecek), "changed" (var olan degisecek) veya "unchanged" (var, dokunulmayacak; yalniz baglam icin). Kullanici taslakta neyin degistigini bundan gorur. Bos projede hepsi "new".',
    '  - Arayuz disi ogeler (feature/data/api/rule/task) icin parent gerekmez; iliski varsa links:[{"to":"<id>","rel":"triggers|reads|writes|calls|after"}].',
    '  Ornek: {"id":"card.word","kind":"component","parent":"screen.card","shape":"text","sample":"apple","state":"visible","title":"Ingilizce kelime","text":"Ingilizce kelime kart acildiginda gorunur."}',
    'DIL: summary, title, text ve sample alanlarini KULLANICININ DILINDE ve dogru yazimla yaz (Turkce ise c, g, i, o, s, u yerine ç, ğ, ı, ö, ş, ü harfleriyle). Bu talimatlar yalniz teknik nedenle ASCII yazildi; onlari taklit etme.',
    'Plan bicimi (stdin JSON): {"summary":"...","items":[{"id":"benzersiz-id","kind":"feature|page|screen|component|api|data|rule|task","title":"...","text":"kullanici karari olacak davranis cumlesi"}]}',
    `Gonderim: node ${shellQuote(script)} --session ${session} --cwd ${shellQuote(dir)} --json '<JSON>'`,
    'JSON tek tirnak icinde verilir (cok satirli olabilir); metinlerde tek tirnak (apostrof) ve ters bolu kullanma. Plan komutunu Bash araciyla calistir (PowerShell degil); dosyaya yazma, borulama (|), yonlendirme (<, >) ve zincirleme (&&, ;) kullanma, bunlar plan oncesi kapidan gecmez. Alternatif: --json-base64 <base64>.',
    'Plan oncesi kodu Read/Grep/Glob ile oku; git diff gibi komutlar plan oncesi kapali.',
    'Salt-okunur komutlar (ls, dir, cat, type, git status/log/diff, node --version) ve plan.js cagrisi kapi disidir.',
  ].join('\n');
}

async function handlePrompt(p) {
  const sid = p.session_id;
  let ok = false;
  let warning = '';
  let access = null;
  let projectCtx = null;
  let tuvalActive = true;
  if (!validSid(sid)) {
    warning = 'TUVAL: Hook girdisinde gecerli session_id yok; oturum kaydedilemedi.';
  } else {
    try {
      const sessCwd = p.cwd || process.cwd();
      const sessHeaders = {};
      try {
        const pm = require('./proje');
        const pk = pm.readProjectKey(dataDir(), pm.projectIdForCwd(sessCwd));
        if (pk) sessHeaders['x-tuval-project-key'] = pk;
      } catch { /* istege bagli */ }
      const r = await request('POST', '/api/session', {
        session_id: sid,
        agent: AJAN,
        cwd: sessCwd,
        prompt: clip(String(p.prompt || ''), 2000),
      }, { timeoutMs: 20000, headers: sessHeaders });
      ok = !!(r && r.status === 200 && r.json && r.json.ok);
      if (ok && r.json.access && typeof r.json.access === 'object') access = r.json.access;
      if (ok && r.json.project && typeof r.json.project === 'object') projectCtx = r.json.project;
      if (ok && r.json.tuvalActive === false) tuvalActive = false;
      if (!ok) warning = `TUVAL: Servis oturumu kaydedemedi (HTTP ${r && r.status}). Plan gonderimi basarisiz olabilir.`;
    } catch (e) {
      warning = `TUVAL: Servise ulasilamadi (${baseUrl()}); oturum kaydedilemedi. Plan gonderimi basarisiz olabilir. (${e && e.message})`;
    }
  }
  if (!tuvalActive && !warning) {
    out({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `Tuval bu oturumda pasif (cagri uzerine) moddadir; normal gelistirme islemlerine mudahale etmez. Kullanici acikca "Tuval'de goster / tasarla / incele" dediginde tuval_plan(session_id="${sid}") ile devreye girer.`,
      },
    });
    return;
  }
  const cleanLine = (v, n = 120) => clip(String(v == null ? '' : v).replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim(), n);
  const projectLines = [];
  if (projectCtx) {
    projectLines.push(`Aktif proje: ${cleanLine(projectCtx.name, 100)} (${cleanLine(projectCtx.id, 40)})` + (projectCtx.purpose ? ` — ${cleanLine(projectCtx.purpose, 200)}` : ''));
    if (projectCtx.requirementsCount > 0) {
      const titles = (projectCtx.requirements || []).map((x) => cleanLine(x.title, 80)).filter(Boolean).slice(0, 6).join(', ');
      projectLines.push(`Proje gereksinimleri (${projectCtx.requirementsCount}): ${titles}`);
    }
    if (Array.isArray(projectCtx.attachments) && projectCtx.attachments.length > 0) {
      const atts = projectCtx.attachments.slice(0, 6).map((a) => `[${cleanLine(a.id, 30)}] ${cleanLine(a.name, 80)} (${cleanLine(a.mime, 40)}${a.note ? ' — ' + cleanLine(a.note, 80) : ''})`).join(', ');
      projectLines.push(`Proje dosya/gorsel ekleri (${projectCtx.attachments.length}): ${atts}. Icerigi okumak/gormek icin tuval_ek_oku(session_id, attachment_id) aracini kullan.`);
    }
    if (projectCtx.previousSession) {
      projectLines.push(`Onceki proje oturumu: revizyon ${projectCtx.previousSession.revision} (${cleanLine(projectCtx.previousSession.phase, 40)}) — ${cleanLine(projectCtx.previousSession.summary, 160)}. Onceki kararlari, ekranlari ve kilitli katmanlari devralmak icin tuval_proje_baglami(session_id) aracini cagir.`);
    }
  }
  let draft = '';
  if (!CODEX && validSid(sid) && prototip()) { try { draft = prototip().ensureDraftDir(dataDir(), sid).replace(/\\/g, '/'); } catch { /* tasarim taslagi istege bagli */ } }
  const ctx = [warning, ...projectLines, (EKLENTI || CODEX) ? pluginInstructions(sid, access) : planInstructions(sid, p.cwd, access), CODEX ? designInstructionsCodex() : (draft ? designInstructions(draft) : '')].filter(Boolean).join('\n');
  out({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: clip(redact(ctx), 9000),
    },
  });
}

async function handlePost(p) {
  const sid = p.session_id;
  if (!validSid(sid)) return;
  const tool = typeof p.tool_name === 'string' ? p.tool_name : '';
  const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
  if (TUVAL_MCP.test(tool)) return; // plan araci yazma degil; olay kaydina yazma olarak gecmesin

  if (tool === 'Bash' || tool === 'PowerShell') {
    await sendEvent(sid, 'bash_done', {
      tool,
      command: clip(redact(String(input.command || '')), 300),
      tool_use_id: clip(String(p.tool_use_id || ''), 80),
    });
    // Bash'in git diff kaydi varsa degisen dosyalari kanit olarak yaz.
    const changed = p.tool_response && p.tool_response.bashEditDiff && Array.isArray(p.tool_response.bashEditDiff.changedFiles)
      ? p.tool_response.bashEditDiff.changedFiles.slice(0, 5) : [];
    await Promise.all(changed.map(async (f) => {
      const d = fileDigest(f);
      const data = {
        tool, file: clip(redact(String(f)), 300), message: 'bashEditDiff',
        tool_use_id: clip(String(p.tool_use_id || ''), 80),
      };
      if (d.sha256) data.sha256 = d.sha256;
      if (d.bytes != null) data.bytes = d.bytes;
      await sendEvent(sid, 'write_done', data);
    }));
    return;
  }

  // Codex apply_patch dosya yolu tasimaz: yamanin hedefleri (ilk 10) ayri write_done olarak, icerik ozetiyle
  // bildirilir; uygulama sadakati dosya bazinda denetlenebilir. Yama ayrisamazsa dosyasiz tek olay (dogrulanamadi).
  if (tool === 'apply_patch') {
    const hedefler = patchAlanlari(input, p.cwd).file_paths.slice(0, 10);
    for (const f of hedefler) {
      const d = fileDigest(f);
      const data = { tool, file: clip(redact(String(f)), 300), tool_use_id: clip(String(p.tool_use_id || ''), 80) };
      if (d.sha256) data.sha256 = d.sha256;
      if (d.bytes != null) data.bytes = d.bytes;
      await sendEvent(sid, 'write_done', data);
    }
    if (hedefler.length) return;
  }

  const fp = input.file_path || input.notebook_path || input.path || '';
  if (draftOnly(tool, input, sid)) return; // tasarim taslagi uygulama yazimi degil
  const d = fileDigest(fp);
  const data = {
    tool,
    tool_use_id: clip(String(p.tool_use_id || ''), 80),
  };
  if (fp) data.file = clip(redact(String(fp)), 300);
  if (d.sha256) data.sha256 = d.sha256;
  if (d.bytes != null) data.bytes = d.bytes;
  if (tool.startsWith('mcp__')) data.message = 'mcp araci (yazma kapsami belirsiz)';
  await sendEvent(sid, 'write_done', data);
}

async function handleStop(p) {
  await sendEvent(p.session_id, 'stop', {});
  // Yedek: ajan plani gonderip onayi beklemeden turu bitirmeye calisirsa bir kez geri cevir.
  // stop_hook_active ise (zaten bir kez cevrildi) dokunma: sonsuz dongu olmasin.
  if (p.stop_hook_active || !validSid(p.session_id)) return;
  try {
    const r = await request('GET', '/api/sessions/' + encodeURIComponent(p.session_id), undefined, { timeoutMs: 3000 });
    if (r && r.status === 200 && r.json && r.json.phase === 'awaiting_approval' && (r.json.waitTimeouts || 0) < 6) {
      const script = path.join(__dirname, 'plan.js').replace(/\\/g, '/');
      out({
        decision: 'block',
        reason: EKLENTI
          ? `TUVAL: Kullanici onayi henuz gelmedi ve tur bitmemeli. Kod yazmadan tuval_bekle aracini session_id ${p.session_id} ile cagirarak beklemeyi surdur.`
          : `TUVAL: Kullanici onayi henuz gelmedi ve tur bitmemeli. Kod yazmadan, onayi beklemek icin su komutu calistir: node ${shellQuote(script)} --session ${p.session_id} --wait`,
      });
    }
  } catch { /* servis yoksa durmayi engelleme */ }
}
async function handleSubagent(p, type) {
  await sendEvent(p.session_id, type, {
    agent_id: clip(String(p.agent_id || ''), 80),
    agent_type: clip(String(p.agent_type || ''), 80),
  });
}

// `tuval kafes` icinde kapi her zaman etkin: kafes, kancanin ortamina proje kokunu koyar. Ajan .tuval
// isaretini silse de kapi kapanmaz (calisan ajan surecinin ortamini ajan degistiremez).
function kafesProjesi(p) {
  const kok = process.env.TUVAL_KAFES === '1' && process.env.TUVAL_KAFES_PROJE;
  if (!kok) return false;
  const k = path.resolve(kok);
  return [process.env.CLAUDE_PROJECT_DIR, p?.cwd, process.cwd()].filter(Boolean).some((r) => {
    const d = path.resolve(String(r));
    return d === k || d.startsWith(k + path.sep);
  });
}
function projectEnabled(p) {
  if (kafesProjesi(p)) return true;
  if (CODEX) {
    let dir = path.resolve(p?.cwd || process.cwd());
    while (true) {
      if (fs.statSync(path.join(dir, '.tuval'), { throwIfNoEntry: false })?.isFile()) return true;
      const parent = path.dirname(dir);
      if (dir === parent || fs.existsSync(path.join(dir, '.git'))) return false;
      dir = parent;
    }
  }
  const roots = [process.env.CLAUDE_PROJECT_DIR, p?.cwd].filter(Boolean);
  return roots.some((r) => {
    try { return fs.statSync(path.join(String(r), '.tuval')).isFile(); } catch { return false; }
  });
}

async function main() {
  const raw = await readStdin(5000);
  let p;
  try { p = JSON.parse(raw); } catch {
    if (CODEX && !projectEnabled()) return;
    logErr('stdin JSON degil');
    out(deny('TUVAL: Hook girdisi gecersiz JSON. Islem guvenlik icin engellendi (fail-closed).'));
    return;
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    if (CODEX && !projectEnabled()) return;
    out(deny('TUVAL: Hook girdisi nesne degil. Islem guvenlik icin engellendi (fail-closed).'));
    return;
  }
  currentEvent = p.hook_event_name;
  currentSid = p.session_id;
  // Eklenti kullanici duzeyinde kurulur ve her projede yuklenir. Tuval yalniz kullanicinin acikca
  // etkinlestirdigi projelerde calisir: proje kokunde ".tuval" dosyasi (npm run etkinlestir -- <proje>).
  // Isaret yoksa hicbir karar verilmez; Claude Code normal calisir.
  if ((EKLENTI || CODEX) && !projectEnabled(p)) return;
  switch (currentEvent) {
    case 'PreToolUse': await handlePre(p); break;
    case 'UserPromptSubmit': await handlePrompt(p); break;
    case 'PostToolUse': await handlePost(p); break;
    case 'Stop': await handleStop(p); break;
    case 'SubagentStart': await handleSubagent(p, 'subagent_start'); break;
    case 'SubagentStop': await handleSubagent(p, 'subagent_stop'); break;
    default:
      // Bilinmeyen olay: karar verme, sessiz gec.
      break;
  }
}

main().catch(async (e) => {
  logErr((e && e.stack) || e);
  if (currentEvent === 'PreToolUse') {
    await reportHookError(currentSid, 'hook coktu: ' + (e && e.message));
    out(deny('TUVAL: Hook ic hatasi; islem guvenlik icin engellendi (fail-closed).'));
  } else if (currentEvent == null) {
    // Girdi asamasinda cokme: guvenli taraf.
    out(deny('TUVAL: Hook baslatilamadi; islem guvenlik icin engellendi (fail-closed).'));
  }
});
