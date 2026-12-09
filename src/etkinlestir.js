'use strict';
// Tuval eklentisini bir projede etkinlestirir ya da kapatir: proje kokunde ".tuval" isaret dosyasi.
// Kullanim: node src/etkinlestir.js <proje-klasoru> [--kapat]
const fs = require('node:fs');
const path = require('node:path');

const [dir, flag] = process.argv.slice(2);
if (!dir) { console.error('Kullanim: npm run etkinlestir -- "proje-klasoru" [--kapat]'); process.exit(1); }
const root = path.resolve(dir);
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) { console.error('Proje bir klasor olmali: ' + root); process.exit(1); }
const mark = path.join(root, '.tuval');
if (flag === '--kapat') {
  if (fs.existsSync(mark)) fs.unlinkSync(mark);
  console.log('Tuval kapatildi: ' + root);
} else {
  fs.writeFileSync(mark, '# Bu projede Tuval karar kapisi etkin. Kapatmak icin: npm run etkinlestir -- "<proje>" --kapat\n', { flag: 'w' });
  console.log('Tuval etkin: ' + root + '\nYeni bir Claude Code oturumu acin.');
}
const old = path.join(root, '.claude', 'settings.json');
try {
  if (JSON.stringify(JSON.parse(fs.readFileSync(old, 'utf8')).hooks || {}).includes('hook.js')) {
    console.log('UYARI: bu projede eski (install.js) Tuval hook\'lari da var; eklentiyle birlikte kapi iki kez calisir. .claude/settings.json icindeki "Tuval:" hook\'larini kaldirin.');
  }
} catch { /* ayar yok */ }
