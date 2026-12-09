'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const events = { UserPromptSubmit: 25, PreToolUse: 300, PostToolUse: 20, Stop: 10 };

// Proje kipi kancasi Tuval'in kendi src/hook.js'ini --codex ile calistirir (eski surum var olmayan src/codex-hook.js'e
// isaret ediyordu; S9 canli bulgusu B10). PreToolUse'ta kanca calisamazsa (dosya yok, node yok, modul eksik) Codex'in
// tek engel sinyali olan cikis kodu 2 ve stderr gerekcesi uretilir (bkz. codex-kur.js hookCommands).
const FAIL_REASON = 'TUVAL: kanca calismadi; islem ENGELLENDI (fail-closed). Teshis: tuval doctor';
function hookCommand(event, { node = process.execPath, script = path.join(__dirname, 'hook.js'), platform = process.platform } = {}) {
  const failClosed = event === 'PreToolUse';
  if (platform !== 'win32') {
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    const run = quote(node) + ' ' + quote(script) + ' --codex';
    return failClosed ? run + ' || { echo ' + quote(FAIL_REASON) + ' >&2; exit 2; }' : run;
  }
  const psq = s => "'" + s.replaceAll("'", "''") + "'";
  const run = '& ' + psq(node) + ' ' + psq(script) + ' --codex';
  // catch: node baslatilamadi -> dogrudan stderr + exit 2 ($LASTEXITCODE'a guvenilmez).
  const ps = failClosed
    ? 'try { ' + run + ' } catch { [Console]::Error.WriteLine(' + psq(FAIL_REASON) + '); exit 2 }; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine(' + psq(FAIL_REASON) + '); exit 2 }; exit 0'
    : run + '; exit $LASTEXITCODE';
  return 'powershell.exe -NoProfile -EncodedCommand ' + Buffer.from(ps, 'utf16le').toString('base64');
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function mergeHooks(prior) {
  const data = prior === null ? {} : JSON.parse(prior.replace(/^\uFEFF/, ''));
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(data)) throw new Error('hooks.json must contain an object');
  if (!Object.hasOwn(data, 'hooks')) data.hooks = {};
  if (!object(data.hooks)) throw new Error('Invalid hooks object');
  let changed = false;
  for (const [event, timeout] of Object.entries(events)) {
    const command = hookCommand(event);
    const groups = data.hooks[event] ?? [];
    if (!Array.isArray(groups) || groups.some(g => !object(g) || !Array.isArray(g.hooks))) {
      throw new Error('Invalid hook groups for ' + event);
    }
    const handler = { type: 'command', command, timeout, statusMessage: 'Tuval: ' + event };
    if (!groups.some(g => !g.matcher && g.hooks.some(h => h.type === 'command' && h.command === command && !h.async))) {
      groups.push({ hooks: [handler] });
      data.hooks[event] = groups;
      changed = true;
    }
  }
  return changed ? JSON.stringify(data, null, 2) + '\n' : prior;
}

function inspectToml(source) {
  // Parse arbitrary user TOML (quoted keys, inline tables, multiline strings) without reserializing it.
  const script = [
    'import json, sys, tomllib',
    'config = tomllib.loads(sys.stdin.buffer.read().decode("utf-8-sig"))',
    'print(json.dumps([config.get("features", {}).get("hooks"), config.get("mcp_servers", {}).get("tuval")]))',
  ].join('\n');
  const candidates = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
  for (const [exe, ...args] of candidates) {
    const result = spawnSync(exe, [...args, '-I', '-c', script], { input: source, encoding: 'utf8', windowsHide: true });
    if (result.error?.code === 'ENOENT') continue;
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Checking config.toml with Python 3.11+ failed: ' + result.stderr.trim());
    return JSON.parse(result.stdout);
  }
  throw new Error('Python 3.11+ is needed to merge an existing config.toml.');
}

function mergeConfig(prior, target) {
  const server = { command: process.execPath, args: [path.join(__dirname, 'mcp.js')], cwd: target,
    tool_timeout_sec: 120, env_vars: ['TUVAL_URL', 'TUVAL_DATA', 'TUVAL_TOKEN'] };
  const block = '[mcp_servers.tuval]\n' + Object.entries(server)
    .map(([key, value]) => key + ' = ' + JSON.stringify(value)).join('\n') + '\n';
  if (!prior || prior === block) return block;
  const [feature, existing] = inspectToml(prior);
  if (feature === false) throw new Error('Project config.toml disables features.hooks');
  if (existing !== null) {
    if (existing.command === server.command && JSON.stringify(existing.args) === JSON.stringify(server.args)
        && existing.cwd === target && existing.enabled !== false && existing.tool_timeout_sec >= 115) return prior;
    throw new Error('Existing mcp_servers.tuval conflicts with the Tuval plan server.');
  }
  const merged = prior + '\n' + block;
  inspectToml(merged); // An inline/sealed parent table cannot be extended.
  return merged;
}

function replace(file, prior, next) {
  if (prior === next) return;
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, next, { flag: 'wx', mode: prior === null ? 0o600 : fs.statSync(file).mode });
    if (read(file) !== prior) throw new Error('Configuration changed during install: ' + file);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

const STALE_LOCK_MS = 10 * 60 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// Kilit PID'i tasir. Sahibi olmus ya da PID'siz ve 10 dakikadan eski kilit (cokmus kurulum) bir kez
// temizlenir; canli bir surecin kilidi yasindan bagimsiz korunur ve EEXIST ile reddedilir.
// Temizleme `.break` kilidi altinda yapilir (asagida). `hooks.beforeClaim` yalniz testler icindir.
function acquireLock(lock, hooks = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } catch (writeError) {
        try { fs.closeSync(fd); } finally { try { fs.unlinkSync(lock); } catch { /* yok */ } }
        throw writeError;
      }
      return fd;
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt > 0) throw error;
      let seen;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        seen = fs.readFileSync(lock, 'utf8');
        const pid = Number.parseInt(seen, 10);
        // Canli sahip yasindan bagimsiz her zaman korunur (uzun suren kurulum; saat sicramasi bunu
        // bozmasin diye acilis zamani sezgisi kullanilmaz). PID yoksa yalniz yas belirler.
        const stale = Number.isInteger(pid) ? !pidAlive(pid) : age > STALE_LOCK_MS;
        if (!stale) {
          // PID baska bir surece verilmis olabilir (nadir): kullaniciya ne yapacagini soyle.
          error.message = 'Tuval kurulum kilidi baska bir surece ait (PID ' + (Number.isInteger(pid) ? pid : '?') +
            '). Baska bir Tuval kurulumu calismiyorsa su dosyayi silip yeniden deneyin: ' + lock;
          throw error;
        }
      } catch (statError) { if (statError.code === 'ENOENT') continue; throw statError; }
      // Kilit kirma kilidi: eski kilidi yalniz `.break` kilidini tutan TEK surec silebilir. Ana kilit
      // dosyasi varken onu yalniz kiricilar degistirebildigi icin, break altinda icerik hala `seen`
      // ise silinen dosya kesinlikle o eski kilittir (Codex denetimi: rename/link yarisi kapandi).
      const brk = lock + '.break';
      let bfd;
      try { bfd = fs.openSync(brk, 'wx'); fs.writeSync(bfd, String(process.pid)); } catch (breakError) {
        if (bfd !== undefined) { try { fs.closeSync(bfd); fs.unlinkSync(brk); } catch { /* yok */ } throw breakError; }
        if (breakError.code !== 'EEXIST') throw breakError;
        // Baska bir kirici calisiyor. Yalniz sahibi OLMUS .break kilidi temizlenir; yasa bakilmaz:
        // askida (canli) bir kirici korunur, boylece canli bir kurulumun kilidi asla silinmez.
        let breaker = NaN;
        try { breaker = Number.parseInt(fs.readFileSync(brk, 'utf8'), 10); } catch { /* yok */ }
        if (Number.isInteger(breaker) && !pidAlive(breaker)) { try { fs.unlinkSync(brk); } catch { /* yok */ } }
        else error.message = 'Tuval kurulum kilidi temizleniyor (' + brk + '). Biraz sonra yeniden deneyin; takili kalirsa ve baska kurulum calismiyorsa bu dosyayi silin.';
        throw error;
      }
      try {
        if (hooks.beforeClaim) hooks.beforeClaim();
        let current;
        try { current = fs.readFileSync(lock, 'utf8'); } catch (readError) { if (readError.code !== 'ENOENT') throw readError; current = null; }
        if (current !== null) {
          if (current !== seen) throw error; // arada taze bir kilit yazildi: dokunma
          try { fs.unlinkSync(lock); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
        }
      } finally {
        fs.closeSync(bfd);
        try { fs.unlinkSync(brk); } catch { /* yok */ }
      }
    }
  }
}

function install(project) {
  const target = fs.realpathSync(project);
  if (!fs.statSync(target).isDirectory()) throw new Error('Expected a project directory.');
  const dir = path.join(target, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Expected a project-local .codex directory.');
  const lock = path.join(dir, '.tuval-install.lock');
  const fd = acquireLock(lock);
  try {
    const hooksFile = path.join(dir, 'hooks.json');
    const configFile = path.join(dir, 'config.toml');
    const hooks = read(hooksFile);
    const config = read(configFile);
    const nextHooks = mergeHooks(hooks);
    const nextConfig = mergeConfig(config, target);
    replace(configFile, config, nextConfig);
    replace(hooksFile, hooks, nextHooks);
    return { hooksFile, configFile };
  } finally {
    fs.closeSync(fd);
    // Yalniz hala bize ait kilidi sil (yaris sonrasi baska surecin kilidini silme).
    let owner = null;
    try { owner = fs.readFileSync(lock, 'utf8'); } catch { /* yok */ }
    if (owner === String(process.pid)) { try { fs.unlinkSync(lock); } catch { /* yok */ } }
  }
}

module.exports = { install, acquireLock, hookCommand };
if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node src/install-codex.js <project-directory>');
    console.log(install(process.argv[2]));
    console.log('Open the trusted project in Codex and TRUST the Tuval hooks with /hooks: Codex silently skips untrusted hooks (no gate). Then run: tuval doctor');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
