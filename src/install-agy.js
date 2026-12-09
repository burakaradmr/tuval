'use strict';
// Tuval'i bir projede Antigravity (agy / Antigravity 2.0 / Antigravity IDE) icin etkinlestirir.
// Kullanim: node src/install-agy.js <proje-klasoru> [--kapat]
const fs = require('node:fs');
const path = require('node:path');

const HOOK_SCRIPT = path.resolve(__dirname, 'agy-hook.js').replace(/\\/g, '/');
const MCP_SCRIPT = path.resolve(__dirname, 'mcp.js');
// Plan araci (tuval_plan/tuval_bekle) icin proje-yerel agy eklentisi (S9 canli bulgusu B4: init MCP kurmuyordu ve ajan
// plani hic gonderemiyordu). agy 1.5.23 bu klasordeki eklentinin sunucusunu "tuval_tuval" adiyla yukler (canli dogrulandi).
// Dosyaya YEREL MUTLAK YOLLAR yazilir (node, src/mcp.js; verilmisse TUVAL_DATA): kullanici adi/klasor yapisi icerebilir,
// bu yuzden dosya git'e eklenmemeli (kurulum .git/info/exclude'a ekler). TUVAL_TOKEN asla yazilmaz. TUVAL_URL yalniz
// tam olarak http://127.0.0.1:<port> bicimindeyse yazilir (kullanici bilgisi/sorgu/yol tasiyamaz); degilse yazilmaz ve
// agy surecinin ortamindan devralinir.
const MCP_ENV_KEYS = ['TUVAL_DATA', 'TUVAL_MCP_WAIT_MS'];
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/;
const PLUGIN_REL = '.agents/plugins/tuval/';
function buildPluginFiles(env = process.env) {
  const server = { command: process.execPath, args: [MCP_SCRIPT] };
  const e = {};
  if (typeof env.TUVAL_URL === 'string' && LOOPBACK_URL.test(env.TUVAL_URL)) e.TUVAL_URL = env.TUVAL_URL;
  for (const k of MCP_ENV_KEYS) if (typeof env[k] === 'string' && env[k]) e[k] = env[k];
  if (Object.keys(e).length) server.env = e;
  return {
    'plugin.json': { name: 'tuval', author: { name: 'Tuval Local' } },
    'mcp_config.json': { mcpServers: { tuval: server } },
  };
}
const PLUGIN_SKILL = path.resolve(__dirname, '..', 'antigravity', 'plugin', 'skills', 'tuval-plan', 'SKILL.md');

// Projenin .gitignore'una kullanici onayi olmadan YAZILMAZ; yalniz yerel (paylasilmayan) .git/info/exclude'a eklenir.
// .git bir klasor degilse (worktree/alt modul) dokunulmaz, kullaniciya oneri verilir.
function excludeFromGit(root) {
  const gitDir = path.join(root, '.git');
  try { if (!fs.lstatSync(gitDir).isDirectory()) return { excluded: false, reason: 'not-dir' }; } catch { return { excluded: false, reason: 'no-git' }; }
  const file = path.join(gitDir, 'info', 'exclude');
  let cur = '';
  try { cur = fs.readFileSync(file, 'utf8'); } catch { /* yok */ }
  if (cur.split(/\r?\n/).some((l) => l.trim() === '/' + PLUGIN_REL || l.trim() === PLUGIN_REL)) return { excluded: true, file };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, (cur && !cur.endsWith('\n') ? '\n' : '') + '# Tuval: yerel mutlak yollar iceren agy eklentisi\n/' + PLUGIN_REL + '\n');
  return { excluded: true, file };
}

// Kanca komutu node'un MUTLAK yolunu kullanir: nvm/ozel kurulumlu (ornegin SSH ile girilen VPS) makinelerde agy'nin
// PATH'inde `node` olmayabilir; o durumda kanca hic calismaz ve kapi her islemi reddeder.
function buildHooksObject(existing, opts = {}) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const nodeExe = String(opts.nodeExe || process.execPath).replace(/\\/g, '/');
  const cmd = `"${nodeExe}" "${HOOK_SCRIPT}"`;
  const matcher = '.*';
  base['tuval-gate'] = {
    enabled: true,
    SessionStart: [{ type: 'command', command: cmd, timeout: 25 }],
    PreInvocation: [{ type: 'command', command: cmd, timeout: 25 }],
    PreToolUse: [{ matcher, hooks: [{ type: 'command', command: cmd, timeout: 300 }] }],
    PostToolUse: [{ matcher, hooks: [{ type: 'command', command: cmd, timeout: 20 }] }],
    Stop: [{ type: 'command', command: cmd, timeout: 15 }],
  };
  return base;
}

function readHooksJson(hooksFile) {
  if (!fs.existsSync(hooksFile)) return {};
  const raw = fs.readFileSync(hooksFile, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('hooks.json gecerli bir JSON nesnesi degil: ' + hooksFile);
  }
  return parsed;
}

function installAgy(projectDir, opts = {}) {
  const disable = typeof opts === 'boolean' ? opts : Boolean(opts && opts.disable);
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error('Proje bir klasor olmali: ' + root);
  }
  const mark = path.join(root, '.tuval');
  const agentsDir = path.join(root, '.agents');
  const hooksFile = path.join(agentsDir, 'hooks.json');
  const skillDir = path.join(agentsDir, 'skills', 'tuval-plan');
  const skillFile = path.join(skillDir, 'SKILL.md');
  const pluginDir = path.join(agentsDir, 'plugins', 'tuval');

  if (disable) {
    if (fs.existsSync(hooksFile)) {
      const current = readHooksJson(hooksFile);
      delete current['tuval-gate'];
      if (Object.keys(current).length === 0) fs.unlinkSync(hooksFile);
      else fs.writeFileSync(hooksFile, JSON.stringify(current, null, 2) + '\n');
    }
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
    fs.rmSync(pluginDir, { recursive: true, force: true });
    if (fs.existsSync(mark)) fs.unlinkSync(mark);
    return { enabled: false, root, hooksFile };
  }

  const prior = readHooksJson(hooksFile);
  fs.mkdirSync(agentsDir, { recursive: true });
  const next = buildHooksObject(prior, opts);
  fs.writeFileSync(hooksFile, JSON.stringify(next, null, 2) + '\n');

  if (fs.existsSync(PLUGIN_SKILL)) {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.copyFileSync(PLUGIN_SKILL, skillFile);
  }
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const [name, value] of Object.entries(buildPluginFiles(opts.env || process.env))) {
    fs.writeFileSync(path.join(pluginDir, name), JSON.stringify(value, null, 2) + '\n');
  }
  const git = excludeFromGit(root);
  fs.writeFileSync(mark, '# Bu projede Tuval karar kapisi etkin. Kapatmak icin: npm run install-agy -- "<proje>" --kapat\n');
  return { enabled: true, root, hooksFile, skillFile, pluginDir, gitExcluded: git.excluded, gitExcludeFile: git.file };
}

module.exports = { installAgy, buildHooksObject, buildPluginFiles, excludeFromGit };

if (require.main === module) {
  const [dir, flag] = process.argv.slice(2);
  if (!dir) {
    console.error('Kullanim: npm run install-agy -- "<proje-klasoru>" [--kapat]');
    process.exit(1);
  }
  try {
    const res = installAgy(dir, { disable: flag === '--kapat' });
    if (res.enabled) {
      console.log('Tuval Antigravity (agy) kapisi etkinlestirildi: ' + res.root);
      console.log('Hooks: ' + res.hooksFile);
      console.log('Plan araci (MCP): ' + res.pluginDir + ' (agy\'de sunucu adi: tuval_tuval)');
      console.log('  Bu dosyalar bu makineye ozgu MUTLAK yollar icerir (node, src/mcp.js, varsa TUVAL_DATA); git\'e eklemeyin.');
      console.log(res.gitExcluded ? '  Yerel git disarida birakma listesine eklendi: ' + res.gitExcludeFile
        : '  Git deposu (klasor) bulunamadi: .agents/plugins/tuval/ yolunu kendi .gitignore\'unuza eklemeniz onerilir.');
      console.log('Antigravity proje (.agents) kancalarini guvenilen klasorde yukler: agy ilk acilista klasore guven isterse onaylayin.');
    } else {
      console.log('Tuval Antigravity (agy) kapisi kapatildi: ' + res.root);
    }
  } catch (e) {
    console.error('Hata: ' + e.message);
    process.exit(1);
  }
}
