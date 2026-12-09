'use strict';
// Onay sonrasi degisiklik TESPITI (engelleme DEGIL). Tam onaydan sonra Bash/PowerShell komutlarinin hangi
// dosyaya yazacagi onceden guvenilir bicimde bilinemez; Tuval bunu engellemez. Git deposunda onay anindaki
// durum (HEAD + kirli dosyalar) saklanir, sonraki her Bash/Stop olayindan sonra karsilastirilir.
//
// Guvenlik (Codex denetimi S9, bulgu 1 ve 9):
// - Tuval sureci depo yapilandirmasindan gelen KOD CALISTIRMAZ. `git status` clean/process filtre surucusunu
//   calistirabilir; bu yuzden her okumadan once `git config --get-regexp` (yalniz okur) ile filtre surucusu
//   aranir; depoya ozgu (local/worktree/command) tanim varsa tespit o depoda KAPALIDIR ('filtre_var').
//   Genel/sistem yapilandirmasindaki suruculer (or. git-lfs) kullanicinin kendi kurdugu araclardir, kapatmaz. core.fsmonitor kapatilir, alt modullere girilmez.
//   Sinir: denetim ile status arasinda yapilandirmayi degistiren eszamanli bir surec (yaris) yakalanmaz.
// - Hicbir git cagrisi olay dongusunu bloke etmez (asenkron). Her islem toplam sure butcesiyle sinirlidir;
//   butce dolunca surec grubu SIGKILL ile oldurulur ve sonuc 'zaman_asimi' olur.
// Sinirlar (docs/guvenlik-notlari.md): .gitignore'daki dosyalar, git disi projeler, gozlem anlari arasinda
// degistirilip geri alinan dosyalar ve degisikligin KAYNAGI (ajan mi kullanici mi) gorulmez.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_FILES = 1000; // model.json'da saklanir; daha cok kirli dosya varsa tespit 'cok_buyuk' der
const ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off'];
const VARSAYILAN_BUTCE_MS = 8000;

const CMDS = {
  filtre: ['config', '-z', '--show-scope', '--get-regexp', '^filter\\.'],
  prefix: ['rev-parse', '--show-prefix'],
  head: ['rev-parse', '--verify', '-q', 'HEAD'],
  status: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all', '--', '.'],
};

class Hata extends Error { constructor(durum) { super(durum); this.durum = durum; } }

// Butceli yurutucu: tum cocuk surecler ortak bir sureye tabidir; sure dolunca surec gruplari oldurulur.
function yurutucu(root, butceMs) {
  const cocuklar = new Set();
  let bitti = false;
  const bitis = Date.now() + butceMs;
  const oldur = () => {
    bitti = true;
    for (const c of cocuklar) {
      try { if (process.platform !== 'win32' && c.pid) process.kill(-c.pid, 'SIGKILL'); else c.kill('SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* yok */ } }
    }
  };
  let zamanlayici;
  const sure = new Promise((_, reject) => { zamanlayici = setTimeout(() => { oldur(); reject(new Hata('zaman_asimi')); }, butceMs); });
  sure.catch(() => {});
  const run = (a, okFail) => {
    if (bitti) return Promise.reject(new Hata('zaman_asimi'));
    const p = new Promise((resolve, reject) => {
      const c = execFile('git', [...ARGS, ...a], {
        cwd: root, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        timeout: Math.max(1, bitis - Date.now()), killSignal: 'SIGKILL', detached: process.platform !== 'win32',
        env: Object.assign({}, process.env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }),
      }, (e, stdout) => {
        cocuklar.delete(c);
        if (e) {
          if (okFail && e.code === 1) return resolve(Buffer.alloc(0));
          if (e.code === 'ENOENT') return reject(new Hata('git_yok'));
          if (e.killed || e.signal) return reject(new Hata('zaman_asimi'));
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new Hata('cok_buyuk'));
          return reject(new Hata('depo_degil'));
        }
        resolve(stdout);
      });
      cocuklar.add(c);
    });
    return Promise.race([p, sure]);
  };
  return { run, kapat: () => { clearTimeout(zamanlayici); if (cocuklar.size) oldur(); bitti = true; } };
}

// Kullanicinin kendi genel/sistem yapilandirmasindaki filtre suruculeri (or. git-lfs) kullanicinin kurdugu
// araclardir; bunlar tespiti kapatmaz. Depoya ozgu (local/worktree) ya da ortamdan/komuttan gelen (command)
// tanimlar ajan veya depo tarafindan yerlestirilebilir: bunlardan biri varsa tespit KAPALI ('filtre_var').
// Kapsami okunamayan kayit da guvenilmez sayilir (fail-closed).
const GUVENILEN_KAPSAM = new Set(['global', 'system']);
function filtreKayitlari(out) {
  // --show-scope -z: "kapsam\0anahtar\ndeger\0" ciftleri
  const p = out.split('\0'); const k = [];
  for (let i = 0; i + 1 < p.length; i += 2) k.push({ kapsam: p[i], anahtar: p[i + 1].split('\n')[0] });
  if (p.length % 2 === 0 && p[p.length - 1] !== '') k.push({ kapsam: '', anahtar: p[p.length - 1] });
  return k;
}
async function filtreVar(y) {
  const out = (await y.run(CMDS.filtre, true)).toString('utf8');
  return filtreKayitlari(out).some((r) => /^filter\..+\.(clean|smudge|process)$/i.test(r.anahtar) && !GUVENILEN_KAPSAM.has(r.kapsam));
}

function imza(root, rel, xy) {
  try { const st = fs.statSync(path.join(root, rel)); return xy + ':' + st.size + ':' + Math.round(st.mtimeMs); } catch { return xy + ':yok'; }
}
function parse(root, out, max) {
  const prefix = out.prefix.toString('utf8').trim();
  const files = Object.create(null);
  let n = 0;
  for (const rec of out.status.toString('utf8').split('\0')) {
    if (rec.length < 4) continue;
    let rel = rec.slice(3);
    if (prefix && rel.startsWith(prefix)) rel = rel.slice(prefix.length);
    if (++n > max) return { durum: 'cok_buyuk' };
    files[rel] = imza(root, rel, rec.slice(0, 2));
  }
  return { durum: 'acik', prefix, head: out.head ? out.head.toString('utf8').trim() || null : null, files };
}
async function oku(root, y, max) {
  if (await filtreVar(y)) throw new Hata('filtre_var');
  const [prefix, head, status] = await Promise.all([y.run(CMDS.prefix), y.run(CMDS.head, true), y.run(CMDS.status)]);
  return parse(root, { prefix, head, status }, max);
}

// Onay aninda taban. Servis bunu beklerken ilgili oturumun kapisi kapali kalir (yaris yok), olay dongusu serbesttir.
async function taban(root, o = {}) {
  if (!root || !path.isAbsolute(root)) return { durum: 'kok_yok' };
  try { if (!fs.statSync(root).isDirectory()) return { durum: 'kok_yok' }; } catch { return { durum: 'kok_yok' }; }
  const y = yurutucu(root, o.butceMs || VARSAYILAN_BUTCE_MS);
  try {
    const r = await oku(root, y, o.max || MAX_FILES);
    if (r.durum !== 'acik') return { durum: r.durum };
    return { durum: 'acik', head: r.head, files: r.files };
  } catch (e) { return { durum: (e && e.durum) || 'depo_degil' }; } finally { y.kapat(); }
}

// Tabana gore degisen dosyalar (koke gore goreli). HEAD degistiyse iki HEAD arasindaki dosyalar da eklenir.
// Sonuc eksikse (HEAD farki alinamadi / tasma) `eksik` alani doludur; cagiran bunu "acik" diye gostermemeli.
async function degisenler(root, tb, o = {}) {
  const max = o.max || MAX_FILES;
  const y = yurutucu(root, o.butceMs || VARSAYILAN_BUTCE_MS);
  try {
    const cur = await oku(root, y, max);
    if (cur.durum !== 'acik') return { durum: cur.durum };
    const set = new Set();
    let eksik = null;
    for (const [rel, sig] of Object.entries(cur.files)) if (tb.files[rel] !== sig) set.add(rel);
    for (const rel of Object.keys(tb.files)) if (!(rel in cur.files)) set.add(rel);
    const ekle = (rel) => { if (set.size >= max) { eksik = 'tasma'; return false; } set.add(rel); return true; };
    if (cur.head && tb.head && cur.head !== tb.head) {
      try {
        const d = await y.run(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--relative', tb.head, cur.head, '--', '.']);
        for (const rel of d.toString('utf8').split('\0')) if (rel && !ekle(rel)) break;
      } catch (e) { if (e && e.durum === 'zaman_asimi') throw e; eksik = 'head_farki_alinamadi'; }
    } else if (cur.head && !tb.head) {
      try {
        const d = await y.run(['ls-tree', '-r', '--name-only', '-z', '--full-tree', cur.head]);
        for (let rel of d.toString('utf8').split('\0')) {
          if (!rel) continue;
          if (cur.prefix) { if (!rel.startsWith(cur.prefix)) continue; rel = rel.slice(cur.prefix.length); }
          if (!ekle(rel)) break;
        }
      } catch (e) { if (e && e.durum === 'zaman_asimi') throw e; eksik = 'head_farki_alinamadi'; }
    }
    return { durum: 'acik', head: cur.head, files: cur.files, degisen: [...set], eksik };
  } catch (e) { return { durum: (e && e.durum) || 'depo_degil' }; } finally { y.kapat(); }
}

module.exports = { taban, degisenler, MAX_FILES };
