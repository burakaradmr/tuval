'use strict';
// Hedef projenin mevcut hook/izin ayarlarini koruyarak Tuval hook'larini ekler.
const fs = require('node:fs');
const path = require('node:path');

function install(project) {
  const target = path.resolve(project);
  if (!fs.statSync(target).isDirectory()) throw new Error('Proje bir klasor olmali.');
  const directory = path.join(target, '.claude');
  const file = path.join(directory, 'settings.json');
  const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../deney/.claude/settings.json'), 'utf8'));
  const prior = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const settings = prior == null ? {} : JSON.parse(prior.replace(/^\uFEFF/, ''));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings.json nesne olmali.');
  settings.hooks = settings.hooks || {};
  if (typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) throw new Error('hooks nesne olmali.');
  const hookPath = path.join(__dirname, 'hook.js').replace(/\\/g, '/');
  const signature = 'Tuval:';
  for (const [event, entries] of Object.entries(template.hooks)) {
    if (settings.hooks[event] && !Array.isArray(settings.hooks[event])) throw new Error(event + ' listesi gecersiz.');
    // Yalniz bu kurucunun etiketledigi hook'lari yenile; baska hook'lara dokunma.
    const existing = (settings.hooks[event] || []).map(entry => ({ ...entry,
      hooks: (entry.hooks || []).filter(h => !String(h.statusMessage || '').startsWith(signature)),
    })).filter(entry => entry.hooks.length);
    const incoming = entries.map(entry => ({ ...entry, hooks: entry.hooks.map(h => ({ ...h,
      command: '"' + process.execPath + '" "' + hookPath + '"',
      args: undefined,
      statusMessage: 'Tuval: ' + event,
    })) }));
    settings.hooks[event] = [...existing, ...incoming];
  }
  fs.mkdirSync(directory, { recursive: true });
  const backup = prior == null ? null : file + '.tuval-' + Date.now() + '-' + require('node:crypto').randomUUID() + '.bak';
  if (backup) fs.writeFileSync(backup, prior, { flag: 'wx' });
  const temporary = file + '.tuval-' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(temporary, file);
  return { file, backup };
}
module.exports = { install };
if (require.main === module) {
  if (!process.argv[2]) { console.error('Kullanim: npm run install-hooks -- "proje-klasoru"'); process.exitCode = 1; }
  else { try { console.log(JSON.stringify(install(process.argv[2]), null, 2)); } catch (e) { console.error(e.message); process.exitCode = 1; } }
}
