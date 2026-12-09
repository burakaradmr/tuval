'use strict';
// `tuval kafes -- <ajan komutu>`: ajani Linux Landlock + seccomp kafesinde baslatir (src/kafes.py).
// Amac: ajan ile ayni OS kullanicisinda calisan Tuval'in onay kaydini, kodunu, denetim soketini ve
// kullanicinin geri kalan ev dizinini (tarayici profilleri, anahtarlar) ajanin erisiminden cikarmak.
// Izin listesi disindaki her yol erisilemez; ag baglantisi kisitlanmaz, Tuval portunda dinleme yasaktir.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const common = require('./common');
const projeMod = require('./proje');

const KAFES_PY = path.join(__dirname, 'kafes.py');
const SYS_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/snap', '/sys',
  '/proc', '/run/systemd/resolve', '/var/lib/snapd/snap'];
const SYS_RW = ['/dev', '/tmp', '/var/tmp'];
// Claude Code: ayarlar, kancalar, eklentiler, beceriler ve ~/.claude.json (MCP sunuculari) SALT OKUNUR; kafeste
// degistirilirlerse kullanicinin sonraki KAFESSIZ oturumunda kod calistirabilirlerdi. Yalniz durum klasorleri yazilir
// (gercek claude -p ile dogrulandi).
const CLAUDE_RW = ['backups', 'cache', 'file-history', 'paste-cache', 'projects', 'session-env', 'sessions',
  'shell-snapshots', 'telemetry', 'todos', 'statsig', 'debug', 'plans', 'history.jsonl'].map((d) => path.join('.claude', d));
// Codex ve Antigravity durum klasorleri dosya bazinda ayrilamiyor (SQLite, kilitler): yazilabilir kalir; calistirilabilir
// yapilandirmalari KORUNAN listesindedir (cikista karsilastirilir, degistiyse geri yuklenir ve uyarilir).
const HOME_RW = [...CLAUDE_RW, '.codex', '.gemini/antigravity-cli', '.cache/claude-cli-nodejs'];
const HOME_RO = ['.claude', '.claude.json', '.gemini/config', '.local/bin', '.local/lib', '.npm-global', '.nvm', '.volta',
  '.bun', '.cargo/bin', '.gitconfig', '.config/git'];
const KORUNAN = ['.codex/config.toml', '.codex/hooks.json', '.codex/plugins', '.codex/skills', '.codex/AGENTS.md',
  '.codex/tuval-marketplace',
  '.gemini/antigravity-cli/settings.json', '.gemini/antigravity-cli/mcp', '.gemini/antigravity-cli/bin'];

// Gercek yol: olmayan yolun en yakin VAR olan atasi cozulur (symlink'li ust klasor gizlenemesin).
// Projede sonraki (kafessiz) oturumlarda kod calistirabilen yapilandirma: git kancalari/ayari, ajan proje ayarlari,
// editor otomatik gorevleri. Kafeste degistirilirse cikista geri yuklenir; ajanin surumu yedege alinir.
const PROJE_KORUNAN = ['.git/hooks', '.git/config', '.git/info', '.claude', '.codex', '.agents', '.mcp.json',
  '.vscode/tasks.json', '.tuval'];

const gercek = (p) => {
  let cur = path.resolve(p); const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch { /* ata */ }
    const up = path.dirname(cur); if (up === cur) return path.resolve(p);
    rest.unshift(path.basename(cur)); cur = up;
  }
};
const icinde = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep); // a, b'nin icinde mi (ya da esit)

function tuvalPort(env = process.env) {
  if (Number(env.TUVAL_PORT)) return Number(env.TUVAL_PORT);
  try { const u = new URL(env.TUVAL_URL || common.baseUrl()); return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch { return 7788; }
}

// Saf: izin listesini ve kafes.py argumanlarini hesaplar (test edilir). Denetimler GERCEK yollar (symlink cozulmus)
// uzerinde yapilir: yazilabilir hicbir yol Tuval veri klasorunu, ~/.tuval'i ya da Tuval kodunu kapsayamaz/iceremez.
function kafesPlan({ project, home = os.homedir(), dataDir = common.dataDir(), codeDir = path.dirname(__dirname),
  port = tuvalPort(), extraRw = [], extraRo = [] } = {}) {
  if (!path.isAbsolute(String(dataDir))) throw new Error('TUVAL_DATA mutlak yol olmali (kafes ile servis ayni klasoru gormeli): ' + dataDir);
  const proje = gercek(project || process.cwd());
  const veri = gercek(dataDir);
  const taslak = path.join(veri, 'tasarim-taslak');
  const kod = gercek(codeDir);
  const tuvalKok = gercek(path.join(home, '.tuval'));
  const h = (p) => path.join(home, p);
  const rw = [proje, ...SYS_RW, ...HOME_RW.map(h), taslak, ...extraRw.map(gercek)];
  const ro = [...SYS_RO, ...HOME_RO.map(h), kod, ...extraRo.map(gercek)];
  const rf = [path.join(veri, 'token')];
  const prjId = projeMod.projectIdForCwd(proje);
  const prjKeyFile = projeMod.projectKeyPath(veri, prjId);
  if (fs.existsSync(prjKeyFile)) rf.push(prjKeyFile);
  const yasakKok = [veri, path.dirname(veri), tuvalKok, gercek(home), '/'];
  for (const r0 of [...rw, ...ro]) {
    const r = gercek(r0);
    if (yasakKok.includes(r)) throw new Error('Kafes izin listesi korunan bir klasoru kapsiyor: ' + r);
    if (r !== taslak && (icinde(veri, r) || icinde(r, veri))) throw new Error('Kafes izin listesi Tuval veri klasorunu kapsiyor: ' + r);
    if (r !== taslak && !icinde(r, path.join(tuvalKok, 'data', 'tasarim-taslak')) && icinde(r, tuvalKok)) {
      throw new Error('Kafes izin listesi ~/.tuval icinde: ' + r);
    }
  }
  for (const r0 of rw) {
    const r = gercek(r0);
    if (icinde(kod, r) || icinde(r, kod)) throw new Error('Kafes yazma izni Tuval kodunu kapsiyor (proje Tuval deposu olamaz): ' + r);
  }
  const args = ['--bind-yasak', String(port)];
  for (const p of ro) args.push('--ro', p);
  for (const p of rw) args.push('--rw', p);
  for (const p of rf) args.push('--rf', p);
  return { proje, home: path.resolve(home), rw, ro, rf, port, args, korunan: [...KORUNAN.map(h), ...PROJE_KORUNAN.map((p) => path.join(proje, p))] };
}

// Korunan calistirilabilir yapilandirmalarin anlik goruntusu (dosya ya da klasor agaci; boyut sinirli).
function goruntu(yollar, sinir = 256 * 1024 * 1024) {
  const m = new Map(); let toplam = 0;
  const gez = (p) => {
    let st; try { st = fs.lstatSync(p); } catch { return; }
    if (st.isDirectory()) { m.set(p, { dir: true }); for (const f of fs.readdirSync(p)) gez(path.join(p, f)); return; }
    if (st.isSymbolicLink()) { m.set(p, { link: fs.readlinkSync(p) }); return; }
    if (!st.isFile()) return;
    toplam += st.size; if (toplam > sinir) throw new Error('korunan yapilandirma cok buyuk');
    m.set(p, { data: fs.readFileSync(p), mode: st.mode & 0o7777 });
  };
  for (const y of yollar) gez(y);
  return m;
}
// Ara klasor denetimi: korunan yolun bir ust parcasi kafeste symlink'e (ya da dosyaya) cevrilmisse kaldirilir. Yoksa
// geri yukleme (kafes DISINDA calisir) symlink'i izleyip proje disindaki dosyalari silip uzerine yazardi.
function araYolTemizle(taban, p, degisen, sakla) {
  const rel = path.relative(taban, path.dirname(p));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  let cur = taban;
  for (const parca of rel.split(path.sep)) {
    cur = path.join(cur, parca);
    let st; try { st = fs.lstatSync(cur); } catch { return; }
    if (!st.isDirectory()) { degisen.push(cur); sakla(cur); fs.rmSync(cur, { recursive: true, force: true }); return; }
  }
}

// Cikis durumu: yalniz lstat (yeni ya da boyutu degismis dosya OKUNMAZ; ajan dev dosyayla karsilastirmayi
// patlatip geri yuklemeyi atlatamasin). Girdi sayisi sinirli; asilirsa kok butunuyle yeniden kurulur.
function durum(kok, sinir = 200000) {
  const m = new Map();
  const gez = (p) => {
    if (m.size > sinir) throw new Error('cok fazla girdi');
    let st; try { st = fs.lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) { m.set(p, { link: fs.readlinkSync(p) }); return; }
    if (st.isDirectory()) { m.set(p, { dir: true }); for (const f of fs.readdirSync(p)) gez(path.join(p, f)); return; }
    m.set(p, { file: st.isFile(), size: st.size, mode: st.mode & 0o7777 });
  };
  gez(kok);
  return m;
}

function kur(p, v) {
  fs.rmSync(p, { recursive: true, force: true });
  if (v.dir) fs.mkdirSync(p, { recursive: true });
  else if (v.link !== undefined) fs.symlinkSync(v.link, p);
  else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, v.data, { mode: v.mode }); fs.chmodSync(p, v.mode); }
}

function geriYukle(once, yollar, yedek = null, tabanlar = []) {
  const degisen = [];
  // Ajanin surumu kaybolmasin: geri yuklemeden once yedege (veri klasoru; kafes okuyamaz/yazamaz) kopyalanir.
  // Dev dosyalar yedeklenmez (disk doldurma); yalniz listelenir.
  const sakla = (p) => {
    if (!yedek) return;
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() && st.size > 64 * 1024 * 1024) return;
      // Hedef yedek klasorunun ALTINDA kalir (mutlak yol koke gore goreli yapilir; Windows surucu harfi dahil).
      const hedef = path.join(yedek, path.relative(path.parse(p).root, p));
      if (!hedef.startsWith(yedek + path.sep)) return;
      fs.cpSync(p, hedef, { recursive: true, verbatimSymlinks: true, errorOnExist: false });
    } catch { /* yok */ }
  };
  const tabanBul = (p) => tabanlar.filter((t) => p.startsWith(t + path.sep)).sort((x, y) => y.length - x.length)[0];
  for (const y of yollar) {
    const alt = [...once].filter(([p]) => p === y || p.startsWith(y + path.sep));
    try {
      const t = tabanBul(y); if (t) araYolTemizle(t, y, degisen, sakla);
      const simdi = durum(y);
      for (const [p] of simdi) if (!once.has(p) && fs.existsSync(path.dirname(p))) {
        degisen.push(p); sakla(p); fs.rmSync(p, { recursive: true, force: true });
      }
      for (const [p, v] of alt) {
        const n = simdi.get(p);
        let ayni = false;
        if (n && v.dir) ayni = !!n.dir;
        else if (n && v.link !== undefined) ayni = n.link === v.link;
        else if (n && v.data && n.file && n.size === v.data.length && n.mode === v.mode) {
          try { ayni = fs.readFileSync(p).equals(v.data); } catch { ayni = false; }
        }
        if (ayni) continue;
        degisen.push(p); if (n && !n.dir) sakla(p);
        kur(p, v);
      }
    } catch (e) {
      // Ince karsilastirma basarisiz: kok butunuyle yedeklenip ilk haline kurulur (geri yukleme atlanmaz).
      degisen.push(y + ' (butunuyle: ' + e.message + ')'); sakla(y);
      fs.rmSync(y, { recursive: true, force: true });
      for (const [p, v] of alt) kur(p, v);
    }
  }
  return [...new Set(degisen)];
}

function runKafes(argv, { env = process.env, stdio = 'inherit' } = {}) {
  if (process.platform !== 'linux') {
    console.error('tuval kafes yalniz Linux\'ta (Landlock + seccomp) calisir. Bu platformda ajan kafessiz BASLATILMADI.');
    return 2;
  }
  const i = argv.indexOf('--');
  if (i < 0 || i === argv.length - 1) {
    console.error('Kullanim: tuval kafes [--proje KLASOR] [--rw YOL] [--ro YOL] -- <ajan komutu> [arguman...]');
    return 2;
  }
  const opts = argv.slice(0, i); const cmd = argv.slice(i + 1);
  let project; const extraRw = []; const extraRo = [];
  for (let j = 0; j < opts.length; j += 2) {
    const v = opts[j + 1];
    if (!v) { console.error('Eksik deger: ' + opts[j]); return 2; }
    if (opts[j] === '--proje') project = v;
    else if (opts[j] === '--rw') extraRw.push(v);
    else if (opts[j] === '--ro') extraRo.push(v);
    else { console.error('Bilinmeyen kafes secenegi: ' + opts[j]); return 2; }
  }
  let plan;
  try { plan = kafesPlan({ project, extraRw, extraRo }); } catch (e) { console.error(e.message); return 2; }
  const veri = path.resolve(common.dataDir());
  if (!fs.existsSync(path.join(veri, 'token'))) {
    console.error('Tuval token dosyasi yok (' + path.join(veri, 'token') + '). Once servisi baslatin: tuval service start');
    return 2;
  }
  fs.mkdirSync(path.join(veri, 'tasarim-taslak'), { recursive: true, mode: 0o700 });
  try { projeMod.ensureProjectKey(veri, projeMod.projectIdForCwd(plan.proje)); } catch { /* proje anahtari istege bagli */ }
  try { plan = kafesPlan({ project, extraRw, extraRo }); } catch (e) { console.error(e.message); return 2; }
  for (const d of CLAUDE_RW) if (!d.endsWith('.jsonl') && fs.existsSync(path.join(os.homedir(), '.claude'))) { try { fs.mkdirSync(path.join(os.homedir(), d), { recursive: true }); } catch { /* yok */ } }
  // Kapi kafeste HER ZAMAN etkin: .tuval isaretinin silinmesi kapiyi kapatmaz (kancalar bu ortami okur;
  // calisan ajan surecinin ortamini ajan degistiremez).
  // npm onbellegi kafese ozel: kullanicinin ~/.npm'i zehirlenip sonra kafessiz kurulumda calismasin.
  const childEnv = { ...env, TUVAL_KAFES: '1', TUVAL_KAFES_PROJE: plan.proje,
    npm_config_cache: path.join(os.tmpdir(), 'tuval-kafes-npm-' + (process.getuid ? process.getuid() : 0)) };
  let once;
  try { once = goruntu(plan.korunan); } catch (e) { console.error('Kafes: korunan yapilandirma okunamadi: ' + e.message); return 2; }
  const yedekKok = path.join(veri, 'kafes-yedek');
  yarimKalanlar(yedekKok);
  // Acik oturum isareti: baslatici geri yuklemeden once olurse (ABI < 6'da ajan sinyalle oldurebilir) sonraki
  // baslangicta kullanici uyarilir.
  fs.mkdirSync(yedekKok, { recursive: true, mode: 0o700 });
  const isaret = path.join(yedekKok, 'acik-' + process.pid + '.json');
  fs.writeFileSync(isaret, JSON.stringify({ pid: process.pid, proje: plan.proje, korunan: plan.korunan, zaman: new Date().toISOString() }), { mode: 0o600 });
  // Terminal sinyalleri baslaticiyi oldurmesin: SIGINT/SIGHUP/SIGTERM kafes bekcisi uzerinden ajana gider, ajan
  // cikinca geri yukleme yine calisir.
  const yut = () => {};
  const sinyaller = ['SIGINT', 'SIGQUIT', 'SIGHUP', 'SIGTERM'];
  for (const sg of sinyaller) process.on(sg, yut);
  const py = env.TUVAL_PYTHON || 'python3';
  let r;
  try { r = spawnSync(py, ['-I', KAFES_PY, ...plan.args, '--', ...cmd], { stdio, env: childEnv, cwd: plan.proje }); }
  finally { for (const sg of sinyaller) process.removeListener(sg, yut); }
  let geriYuklemeHatasi = false;
  try {
    const yedek = path.join(yedekKok, new Date().toISOString().replace(/[:.]/g, '-'));
    const degisen = geriYukle(once, plan.korunan, yedek, [plan.proje, plan.home]);
    if (degisen.length) {
      console.error('UYARI (tuval kafes): ajan kafesteyken sonraki oturumlarda kod calistirabilen yapilandirmayi degistirdi ' +
        '(git kancalari/ayari, ajan ayarlari). Eski hali geri yuklendi; ajanin surumu (64 MB ustu dosyalar haric): ' + yedek + '\n  ' + degisen.join('\n  '));
    }
    fs.rmSync(isaret, { force: true });
  } catch (e) {
    geriYuklemeHatasi = true;
    console.error('HATA (tuval kafes): korunan yapilandirma GERI YUKLENEMEDI: ' + e.message + '\nSu yollari kafessiz oturum ' +
      'acmadan once elle denetleyin:\n  ' + plan.korunan.join('\n  '));
  }
  if (r.error) { console.error('Kafes baslatilamadi: ' + r.error.message); return 126; }
  if (geriYuklemeHatasi) return 3;
  return r.status === null ? 128 + (os.constants.signals[r.signal] || 0) : r.status;
}

// Onceki kafes oturumu geri yuklemeden sonlandiysa (baslatici olduruldu) yollari bildirir.
function yarimKalanlar(yedekKok) {
  let ds = []; try { ds = fs.readdirSync(yedekKok).filter((f) => /^acik-\d+\.json$/.test(f)); } catch { return []; }
  const yarim = [];
  for (const f of ds) {
    const p = path.join(yedekKok, f);
    let v; try { v = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
    let canli = false; try { process.kill(v.pid, 0); canli = true; } catch { /* yok */ }
    if (canli) continue;
    yarim.push(v);
    console.error('UYARI (tuval kafes): ' + v.zaman + ' tarihli kafes oturumu (' + v.proje + ') geri yukleme yapilamadan ' +
      'sonlandi. Su yollari elle denetleyin (git kancalari, ajan ayarlari):\n  ' + (v.korunan || []).join('\n  '));
    try { fs.renameSync(p, p.replace(/\.json$/, '.goruldu.json')); } catch { /* yok */ }
  }
  return yarim;
}

module.exports = { kafesPlan, runKafes, tuvalPort, KAFES_PY, goruntu, geriYukle, yarimKalanlar };
