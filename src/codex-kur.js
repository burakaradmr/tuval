'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const MARKETPLACE = 'tuval-yerel';
const PLUGIN_ID = 'tuval@' + MARKETPLACE;

const posixQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";

function runCodex(args) {
  let command = 'codex';
  let argv = args;
  if (process.platform === 'win32') {
    // Codex installed from npm can have a .cmd shim instead of an executable on PATH.
    const script = "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
      "$codex = Get-Command -Name codex.exe,codex.cmd -ErrorAction SilentlyContinue | Select-Object -First 1; " +
      "if (!$codex) { throw 'Codex CLI bulunamadi (PATH).' }; " +
      '& $codex.Source ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE';
    command = 'powershell.exe';
    argv = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  }
  const result = spawnSync(command, argv, { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr.trim() || result.stdout.trim() || 'exit ' + result.status;
    throw new Error('codex ' + args.join(' ') + ': ' + detail +
      '\nCodex CLI surumunu ve mevcut ayarlarini kontrol edin.');
  }
  return JSON.parse(result.stdout);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

// Eklentinin giris noktalari: Codex kancasi (hook.js), MCP sunucusu (mcp.js) ve plan komutu (plan.js).
const PLUGIN_ENTRIES = ['hook.js', 'mcp.js', 'plan.js'];
const LOCAL_REQUIRE = /require\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;

// Kopyalanacak src dosyalari elle yazilmis bir listeden degil, giris noktalarinin require grafiginden cikar
// (S9 canli bulgusu B1: liste prototip.js'i unutunca kanca her cagrida "Cannot find module" ile coktu).
// Yalniz src/ icindeki goreli modullere izin verilir; ust klasore cikan ya da bulunamayan bir require kurulumu durdurur.
function pluginFiles(srcDir = __dirname, entries = PLUGIN_ENTRIES) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    const abs = path.join(srcDir, file);
    if (!fs.existsSync(abs)) throw new Error('Codex eklentisi icin gereken modul yok: src/' + file);
    seen.add(file);
    for (const m of fs.readFileSync(abs, 'utf8').matchAll(LOCAL_REQUIRE)) {
      const spec = m[2];
      if (!spec.startsWith('./') || spec.slice(2).includes('/')) {
        throw new Error('Codex eklentisi src/ disindaki modulu kopyalayamaz: ' + spec + ' (src/' + file + ')');
      }
      visit(path.extname(spec) ? spec.slice(2) : spec.slice(2) + '.js');
    }
  };
  entries.forEach(visit);
  return [...seen].sort();
}

// Codex PreToolUse sozlesmesi (codex-cli 0.167.1 ikilisindeki ileti metinleriyle dogrulandi): yalniz cikis kodu 2
// engeldir ve gerekce stderr'den okunur ("PreToolUse hook exited with code 2 but did not write a blocking reason to
// stderr"); 1 gibi diger kodlar engel sayilmaz. Kanca hic baslayamazsa (modul eksik, node yok, sozdizimi hatasi)
// karar uretilemez: sarmalayici bunu acik bir engele cevirir. Yalniz PreToolUse sarilir; Stop'ta 2 "devam et"
// anlamina gelir ve donguye sokabilirdi.
const FAIL_REASON = 'TUVAL: kanca calismadi; islem ENGELLENDI (fail-closed). Teshis: tuval doctor';
// PowerShell: & bir hata firlatirsa (node bulunamadi/baslatilamadi) catch DOGRUDAN stderr + exit 2 verir; $LASTEXITCODE'a
// guvenilmez (kabukta onceki deger 0 kalmis olabilir). Node calisip 0 disi koddan cikarsa da 2.
function psFailClosed(run, reason) {
  return 'try { ' + run + ' } catch { [Console]::Error.WriteLine(' + psQuote(reason) + '); exit 2 }; ' +
    'if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine(' + psQuote(reason) + '); exit 2 }; exit 0';
}
function hookCommands(failClosed, node = process.execPath) {
  const run = posixQuote(node) + ' "$PLUGIN_ROOT/src/hook.js" --codex';
  const runWindows = '& ' + psQuote(node) + ' (Join-Path $env:PLUGIN_ROOT \'src/hook.js\') --codex';
  if (!failClosed) return { command: run, commandWindows: runWindows + '; exit $LASTEXITCODE' };
  return {
    command: run + ' || { echo ' + posixQuote(FAIL_REASON) + ' >&2; exit 2; }',
    commandWindows: psFailClosed(runWindows, FAIL_REASON),
  };
}

function prepareMarketplace(marketplaceDir) {
  const pluginDir = path.join(marketplaceDir, 'plugins', 'tuval');
  const { version } = require('../.claude-plugin/plugin.json');
  const files = pluginFiles();
  // Eski kurulumdan kalan, artik gerekmeyen kopyalar temizlenir (src klasoru yalniz bizim kopyalarimizdir).
  fs.rmSync(path.join(pluginDir, 'src'), { recursive: true, force: true });
  fs.mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
  for (const file of files) {
    fs.copyFileSync(path.join(__dirname, file), path.join(pluginDir, 'src', file));
  }
  fs.cpSync(path.join(ROOT, 'skills', 'tuval-plan'), path.join(pluginDir, 'skills', 'tuval-plan'), { recursive: true });

  writeJson(path.join(pluginDir, '.codex-plugin', 'plugin.json'), {
    name: 'tuval',
    version,
    description: 'A visual decision gate for coding plans in Tuval-enabled projects.',
    skills: './skills/',
    mcpServers: './.mcp.json',
  });
  writeJson(path.join(pluginDir, '.mcp.json'), {
    mcpServers: {
      tuval: {
        command: process.execPath,
        // Codex's local stdio launcher passes args literally. Use the durable marketplace copy.
        args: [path.join(pluginDir, 'src', 'mcp.js')],
        tool_timeout_sec: 120,
        env_vars: ['TUVAL_URL', 'TUVAL_DATA', 'TUVAL_TOKEN', 'TUVAL_MCP_WAIT_MS'],
      },
    },
  });

  const handler = (timeout, failClosed = false) => ({ type: 'command', ...hookCommands(failClosed), timeout });
  writeJson(path.join(pluginDir, 'hooks', 'hooks.json'), {
    hooks: {
      UserPromptSubmit: [{ hooks: [handler(25)] }],
      PreToolUse: [{ hooks: [handler(300, true)] }],
      PostToolUse: [{ matcher: '^(apply_patch|Write|Edit|Bash|PowerShell|mcp__.*)$', hooks: [handler(20)] }],
      Stop: [{ hooks: [handler(10)] }],
    },
  });

  writeJson(path.join(marketplaceDir, '.agents', 'plugins', 'marketplace.json'), {
    name: MARKETPLACE,
    plugins: [{
      name: 'tuval',
      source: { source: 'local', path: './plugins/tuval' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  });
}

// Publish our intent before checking peers. After a crash a dead PID cannot block a retry.
function claimInstall(dir) {
  const prefix = '.tuval-install-pid-';
  const mine = path.join(dir, prefix + process.pid);
  fs.writeFileSync(mine, '', { flag: 'w' });
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const pid = Number(name.slice(prefix.length));
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
      try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') continue; }
      throw new Error('Tuval kurulumu devam ediyor (PID ' + pid + ').');
    }
  } catch (err) {
    fs.unlinkSync(mine);
    throw err;
  }
  return mine;
}

function sameLocalDir(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  // Yol metni farkli olsa da ayni fiziksel marketplace olabilir:
  // macOS /var -> /private/var, Windows RUNNER~1 -> runneradmin.
  const canonical = (p) => {
    try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
  };
  const left = canonical(a), right = canonical(b);
  if ((process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right)) return true;
  try {
    const l = fs.statSync(a, { bigint: true }), r = fs.statSync(b, { bigint: true });
    if (l.isDirectory() && r.isDirectory() && l.dev === r.dev && l.ino === r.ino) return true;
  } catch { /* Stat ile dogrulanamadi. */ }
  // Kaynak klasorune bir kez uretilen rastgele kimlik yazilir.
  // Ikinci kurulum, alias yolundan AYNI kimligi okuyabiliyorsa
  // farkli metinsel yolu ayni marketplace olarak kabul edebilir.
  const identity = '.tuval-marketplace-instance';
  try {
    const l = fs.readFileSync(path.join(a, identity), 'utf8').trim();
    const r = fs.readFileSync(path.join(b, identity), 'utf8').trim();
    return /^[a-f0-9]{64}$/.test(l) && l === r;
  } catch { return false; }
}
function ensureMarketplaceIdentity(dir) {
  const file = path.join(dir, '.tuval-marketplace-instance');
  try { if (/^[a-f0-9]{64}$/.test(fs.readFileSync(file, 'utf8').trim())) return; } catch {}
  fs.writeFileSync(file, require('node:crypto').randomBytes(32).toString('hex'), { flag: 'wx' });
}

function registerMarketplace(run, dir) {
  const { marketplaces } = run(['plugin', 'marketplace', 'list', '--json']);
  const entry = marketplaces.find(m => m.name === MARKETPLACE);
  if (entry) {
    const source = entry.marketplaceSource;
    // CLI surumleri sourceType alanini farkli adlandirabiliyor; metinsel turu
    // degil, kayitli kaynagin gercekte AYNI yerel klasor oldugunu denetle.
    // Codex CLI bazi surumlerde yerel kok dizini marketplaceSource.source
    // yerine entry.root alaninda dondurur.
    const registeredDir = typeof source?.source === 'string' ? source.source : entry.root;
    if (typeof registeredDir === 'string' && sameLocalDir(dir, registeredDir)) return;
    throw new Error('tuval-yerel kaydi baska bir kaynaga ait: ' +
      (source?.source || entry.root) + '\nYeni kaynak: ' + dir +
      '\nEski kaydi degistirmek istiyorsaniz: codex plugin marketplace remove tuval-yerel' +
      '\nArdindan npm run codex-kur komutunu yeniden calistirin.');
  }
  run(['plugin', 'marketplace', 'add', '--json', dir]);
}

function codexKur({ run = runCodex, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex') } = {}) {
  const marketplaceDir = path.resolve(codexHome, 'tuval-marketplace');
  fs.mkdirSync(marketplaceDir, { recursive: true });
  ensureMarketplaceIdentity(marketplaceDir);
  const lockFile = claimInstall(marketplaceDir);
  try {
    prepareMarketplace(marketplaceDir);
    // Codex owns the marketplace registry, enabled plugin config and versioned cache.
    registerMarketplace(run, marketplaceDir);
    const installed = run(['plugin', 'add', '--json', PLUGIN_ID]);
    return { marketplaceDir, pluginId: PLUGIN_ID, version: installed.version, installedPath: installed.installedPath };
  } finally {
    fs.unlinkSync(lockFile);
  }
}

const HOOK_REVIEW = [
  'ONEMLI - kancalara guven verilmeden kapi YOK:',
  '  Codex, guvenilmemis eklenti kancalarini HIC calistirmaz ve uyari da vermez; bu durumda ajan plansiz yazabilir.',
  '  1) Yeni bir Codex oturumu acin ve /hooks yazin; Tuval kancalarini (tuval@tuval-yerel) inceleyip "Trust" ile onaylayin.',
  '     Tuval guncellemesinden (ya da yeniden kurulumdan) sonra Codex kancalari "modified" olur ve yeniden guven verilene',
  '     kadar kapi CALISMAZ (Codex yine uyari vermez); her guncellemeden sonra /hooks ile yeniden onaylayip `tuval doctor` ile dogrulayin.',
  '  2) /mcp ile tuval sunucusunun (tuval_plan, tuval_bekle) yuklendigini kontrol edin.',
  '  3) Proje klasorunde `tuval doctor` calistirin: guveni, kurulu komutun birebir dogrulugunu ve kurulu betigin ornek girdide engel verdigini ayri satirlarda raporlar.',
].join('\n');
function printHookReview() {
  console.log(HOOK_REVIEW);
}

module.exports = { codexKur, printHookReview, pluginFiles, hookCommands, psFailClosed, posixQuote, psQuote, HOOK_REVIEW, FAIL_REASON, PLUGIN_ID };

if (require.main === module) {
  try {
    console.log(JSON.stringify(codexKur(), null, 2));
    printHookReview();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
