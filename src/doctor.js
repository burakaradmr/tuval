'use strict';
// tuval doctor: kapsamli ve salt-okunur kurulum/ortam/guvenlik teshisi.
// YALNIZ OKUR; hicbir ayari veya servisi degistirmez. Token ve bootstrap anahtarlarini ASLA yazdirmaz.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const common = require('./common');
const { detectEnvironment, checkLinuxSandbox } = require('./ortam');
const tarayici = require('./tarayici');
const uzak = require('./uzak');
const servis = require('./servis');

const kayit = (id, durum, mesaj, cozum) => (cozum ? { id, durum, mesaj, cozum } : { id, durum, mesaj });

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function hookYollari(h) {
  const parcalar = [String(h.command || ''), ...(Array.isArray(h.args) ? h.args.map(String) : [])];
  const out = [];
  for (const s of parcalar) {
    for (const m of s.matchAll(/"([^"]+)"|(\S+)/g)) {
      const p = m[1] || m[2];
      if (/[\\/](?:agy-)?hook\.js$/.test(p)) out.push(p);
    }
  }
  return out;
}

function projedeCoz(root, p) {
  return path.resolve(root, String(p).replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, () => root));
}

function tuvalHookluMu(h, dosyaAdi) {
  const adi = dosyaAdi || 'hook.js';
  return String(h.statusMessage || '').startsWith('Tuval') ||
    hookYollari(h).some((p) => new RegExp('[\\\\/]src[\\\\/]' + adi.replace('.', '\\.') + '$').test(p));
}

function ortamKontrol(envInfo) {
  const kip = envInfo.headless ? 'headless (ekransiz)' : 'masaustu (ekran var)';
  const ek = [
    envInfo.isSsh ? 'SSH oturumu' : null,
    envInfo.isWsl ? 'WSL' : null,
    envInfo.isContainer ? 'konteyner' : null,
  ].filter(Boolean).join(', ');
  return kayit('ortam', 'ok', `${envInfo.osPrettyName} (${envInfo.platform}/${envInfo.arch}) — ${kip}${ek ? ' [' + ek + ']' : ''}.`);
}

function nodeKontrol(surum) {
  const major = Number(String(surum).replace(/^v/, '').split('.')[0]);
  return major >= 22
    ? kayit('node', 'ok', 'Node ' + surum + ' (>= 22).')
    : kayit('node', 'hata', 'Node ' + surum + ' cok eski; Tuval Node >= 22 ister.', 'Node 22 veya uzerini kurun.');
}

function veriKontrol(dataDir, env) {
  const out = [];
  let klasorVar = false;
  try { klasorVar = fs.statSync(dataDir).isDirectory(); } catch { /* yok */ }
  if (!klasorVar) {
    out.push(kayit('veri-klasoru', 'uyari', 'Veri klasoru yok: ' + dataDir,
      '`tuval` ile servisi bir kez baslatin (klasor ve anahtar otomatik olusur) veya TUVAL_DATA degerini kontrol edin.'));
  } else {
    out.push(kayit('veri-klasoru', 'ok', 'Veri klasoru var: ' + dataDir));
  }
  if (env.TUVAL_TOKEN) {
    out.push(kayit('token', 'ok', 'Token TUVAL_TOKEN ortam degiskeninden geliyor.'));
    return out;
  }
  const file = path.join(dataDir, 'token');
  let icerik = null;
  try { icerik = fs.readFileSync(file, 'utf8').trim(); } catch { /* yok */ }
  if (icerik === null) {
    out.push(kayit('token', 'hata', 'Token dosyasi yok: ' + file, '`tuval` ile servisi baslatin; token dosyasi olusur.'));
  } else if (!icerik) {
    out.push(kayit('token', 'hata', 'Token dosyasi bos: ' + file, 'Dosyayi silip `tuval` ile servisi yeniden baslatin.'));
  } else {
    out.push(kayit('token', 'ok', 'Token dosyasi var ve dolu.'));
  }
  return out;
}

async function servisKontrol(base, tok, istek) {
  let r;
  try {
    r = await istek('GET', '/api/state', undefined, { baseUrl: base, token: tok, timeoutMs: 1500 });
  } catch (e) {
    const kod = e && e.code;
    if (kod === 'ECONNREFUSED') {
      return kayit('servis', 'hata', 'Servis calismiyor (baglanti reddedildi): ' + base, 'Servisi `tuval` (veya kalici arka plan icin `tuval service install`) komutuyla baslatin.');
    }
    if (kod === 'ETIMEDOUT_CLIENT') {
      return kayit('servis', 'hata', 'Servis yanit vermedi (zaman asimi): ' + base, 'Adresi (TUVAL_URL) ve servisin takili olup olmadigini kontrol edin.');
    }
    return kayit('servis', 'hata', 'Servise baglanilamadi (' + (kod || 'ag hatasi') + '): ' + base, 'TUVAL_URL adresini ve servisi kontrol edin.');
  }
  if (r.status === 401) {
    return kayit('servis', 'hata', 'Servis calisiyor ama anahtar reddedildi (401): servis baska TUVAL_DATA/token kullaniyor.',
      'Servisi ve hook\'lari ayni TUVAL_DATA ile calistirin; gerekirse servisi kapatip `tuval` ile yeniden baslatin.');
  }
  if (r.status === 200 && r.json && typeof r.json === 'object' && Array.isArray(r.json.sessions)) {
    return kayit('servis', 'ok', 'Servis erisilebilir ve anahtar kabul edildi: ' + base);
  }
  if (r.json === null || typeof r.json !== 'object') {
    return kayit('servis', 'hata', 'Adreste Tuval degil baska bir uygulama yanit veriyor (JSON degil, HTTP ' + r.status + '): ' + base,
      'Baska portta baslatmak icin TUVAL_PORT, istemci icin TUVAL_URL kullanin.');
  }
  return kayit('servis', 'uyari', 'Beklenmeyen servis yaniti (HTTP ' + r.status + '): ' + base, 'Servis surumunu kontrol edin; `tuval` ile yeniden baslatin.');
}

async function arkaPlanKontrol(dataDir, envInfo, opts = {}) {
  const st = await servis.serviceStatus({ dataDir, env: opts.env, home: opts.home, platform: envInfo.platform, execFileSync: opts.execFileSync });
  const sd = st.systemd;
  if (st.backend === 'systemd') {
    const lingerBilgi = sd.linger === true ? 'Linger=yes (oturum kapansa da yasar)' : (sd.linger === false ? 'Linger=no (oturum kapaninca durabilir)' : 'Linger belirsiz');
    return sd.linger === false
      ? kayit('arka-plan', 'uyari', `systemd user servisi (tuval.service) aktif; ancak ${lingerBilgi}.`, 'Kalici olmasi icin sistem yoneticisinden loginctl enable-linger isteyin veya `tuval --daemon` kullanin.')
      : kayit('arka-plan', 'ok', `systemd user servisi (tuval.service) aktif; ${lingerBilgi}.`);
  }
  if (st.backend === 'daemon') {
    const ek = sd.available ? ' (systemd user da kullanilabilir; kalici baslangic icin: `tuval service install`)' : '';
    return kayit('arka-plan', 'ok', `Detached arka plan servisi (PID ${st.pid || '?'}) aktif; terminal kapansa da calismaya devam eder.${ek}`);
  }
  if (sd.available) {
    const lingerTxt = sd.linger === true ? 'Linger=yes' : (sd.linger === false ? 'Linger=no' : 'Linger=?');
    return kayit('arka-plan', envInfo.headless ? 'uyari' : 'bilgi',
      `Arka plan servisi kurulu/aktif degil (systemd --user kullanilabilir, ${lingerTxt}).`,
      'Terminal kapaninca servisin durmamasi icin `tuval service install` veya `tuval --daemon` calistirin.');
  }
  return kayit('arka-plan', 'bilgi', 'systemd --user yok; arka planda calistirmak icin `tuval --daemon` (detached daemon) kullanilabilir.');
}

function tarayiciKontrol(envInfo, opts = {}) {
  const out = [];
  const st = tarayici.browserStatus({
    platform: envInfo.platform,
    env: opts.env,
    home: opts.home,
    browsersDir: opts.browsersDir,
    execFileSync: opts.execFileSync,
  });

  if (st.available) {
    out.push(kayit('tarayici', 'ok', `Gorsel onizleme hazir (${st.source}): ${st.path}`));
    if (envInfo.platform === 'linux') {
      out.push(kayit('kutuphaneler', 'ok', 'Tarayici paylasimli sistem kutuphaneleri (ldd) tamam ve Chromium sandbox acik.'));
    }
    return out;
  }

  if (st.reasonCode === 'missing_libs') {
    const pkgs = st.suggestedPackages.length ? ` (onerilen paketler: ${st.suggestedPackages.join(' ')})` : '';
    out.push(kayit('tarayici', 'uyari',
      `Tarayici bulundu (${st.rejectedPath}) ancak eksik sistem kutuphaneleri var: ${st.missingLibs.join(', ')}. Temel taslak modu etkin.`,
      `Sistem tarayicisi veya eksik kutuphaneleri yukleyin${pkgs}; o zamana kadar Tuval temel taslak modunda calisir.`));
    out.push(kayit('kutuphaneler', 'uyari', `Eksik kutuphaneler: ${st.missingLibs.join(', ')}${pkgs}`));
    return out;
  }

  if (st.reasonCode === 'sandbox_unavailable') {
    const sb = checkLinuxSandbox({ platform: envInfo.platform });
    out.push(kayit('tarayici', 'uyari',
      `Kullanici alaninda tarayici bulundu (${st.rejectedPath}) ancak Linux/AppArmor userns kisiti nedeniyle Chromium sandbox acilamiyor (apparmorRestricted=${sb.apparmorRestricted}). Guvenlik kurali geregi sandbox otomatik kapatilmaz; temel taslak modu etkin.`,
      'Sistem paketli tarayici (Google Chrome / Brave / Chromium AppArmor profilli) kullanin veya temel taslak modunda devam edin.'));
    return out;
  }

  const envBrowser = opts.env && opts.env.TUVAL_BROWSER;
  if (envBrowser) {
    out.push(kayit('tarayici', 'hata', `TUVAL_BROWSER ile verilen dosya bulunamadi: ${envBrowser}`,
      'TUVAL_BROWSER yolunu duzeltin veya degiskeni kaldirip `tuval browser install` calistirin.'));
    return out;
  }

  out.push(kayit('tarayici', 'uyari',
    'Chrome/Chromium/Edge/Brave bulunamadi; gorsel onizleme yerine temel taslak modu otomatik kullanilacak.',
    'Sudo gerektirmeyen istege bagli kurulum icin: `tuval browser install`'));
  return out;
}

async function uzakErisimKontrol(dataDir, envInfo, opts = {}) {
  const ts = (opts.detectTailscale || uzak.detectTailscale)({ execFileSync: opts.execFileSync, networkInterfaces: opts.networkInterfaces });
  let ctl = null;
  try { ctl = await servis.requestControl(dataDir, 'status', { timeoutMs: 800 }); } catch { ctl = null; }
  const tsActive = Boolean(ctl && ctl.tailscale && ctl.tailscale.enabled);

  if (tsActive) {
    return kayit('uzak-erisim', 'ok',
      `Servis 127.0.0.1 ve istege bagli Tailscale arayuzu (${ctl.tailscale.ip}${ctl.tailscale.magicDns ? ' / ' + ctl.tailscale.magicDns : ''}) uzerinde dinliyor; genel internete kapali.`);
  }
  if (ts.available) {
    return kayit('uzak-erisim', 'ok',
      `Yalniz 127.0.0.1 dinleniyor (SSH port yonlendirme hazir; Tailscale mevcut [${ts.magicDns || ts.ip}] — etkinlestirmek icin: tuval service restart veya tuval --tailscale; kapatmak icin: --no-tailscale).`);
  }
  if (envInfo.headless || envInfo.isSsh) {
    return kayit('uzak-erisim', 'ok', 'Yalniz 127.0.0.1 dinleniyor; SSH port yonlendirme ile guvenli erisim (`tuval url`).');
  }
  return kayit('uzak-erisim', 'ok', 'Yalniz yerel loopback (127.0.0.1) dinleniyor.');
}

function projeKontrol(root) {
  const mark = path.join(root, '.tuval');
  return fs.existsSync(mark)
    ? kayit('proje', 'ok', '.tuval isareti var: ' + root)
    : kayit('proje', 'uyari', '.tuval isareti yok; bu projede Tuval kapisi etkin degil: ' + root, '`tuval init --claude` (veya `tuval`) ile projeyi etkinlestirin.');
}

function claudeKontrol(root) {
  const dosyalar = ['settings.json', 'settings.local.json'].map((n) => path.join(root, '.claude', n)).filter((f) => fs.existsSync(f));
  if (!dosyalar.length) {
    return kayit('claude-hook', 'uyari', 'Projede .claude ayar dosyasi yok; Claude Code hook\'lari kurulu degil (eklenti kipinde ise normal).', '`tuval init --claude` calistirin.');
  }
  const bulunan = []; const eksik = []; const bozuk = [];
  for (const f of dosyalar) {
    let ayar;
    try { ayar = readJson(f); } catch { bozuk.push(f); continue; }
    const hooks = ayar && typeof ayar.hooks === 'object' && ayar.hooks ? ayar.hooks : {};
    for (const girdiler of Object.values(hooks)) {
      for (const g of Array.isArray(girdiler) ? girdiler : []) {
        for (const h of Array.isArray(g && g.hooks) ? g.hooks : []) {
          if (!h || !tuvalHookluMu(h, 'hook.js')) continue;
          bulunan.push(f);
          for (const p of hookYollari(h)) if (!fs.existsSync(projedeCoz(root, p))) eksik.push(p);
        }
      }
    }
  }
  if (bozuk.length) return kayit('claude-hook', 'hata', 'Gecersiz JSON: ' + bozuk.join(', '), 'Dosyadaki JSON hatasini duzeltin.');
  if (!bulunan.length) return kayit('claude-hook', 'uyari', 'Ayar dosyalarinda Tuval hook\'u yok.', '`tuval init --claude` calistirin.');
  if (eksik.length) {
    return kayit('claude-hook', 'hata', 'Hook dosyasi diskte yok (eski kurulum veya tasinmis klasor): ' + [...new Set(eksik)].join(', '),
      'Tuval klasorunden `tuval init --claude` ile hook yolunu yenileyin.');
  }
  return kayit('claude-hook', 'ok', 'Claude Code hook\'lari kurulu ve hook.js yollari mevcut.');
}

function agyKontrol(root, home) {
  const out = [];
  const file = path.join(root, '.agents', 'hooks.json');
  const pluginMcp = path.join(root, '.agents', 'plugins', 'tuval', 'mcp_config.json');
  const pluginJson = path.join(root, '.agents', 'plugins', 'tuval', 'plugin.json');
  const globalMcp = path.join(home, '.gemini', 'config', 'mcp_config.json');

  let kapiEtkin = false;
  if (!fs.existsSync(file)) {
    out.push(kayit('antigravity', 'bilgi', 'Antigravity hook dosyasi yok (kullanilmiyorsa atlanir).'));
  } else {
    let j;
    try { j = readJson(file); } catch {
      out.push(kayit('antigravity', 'hata', 'Gecersiz JSON: ' + file, 'Dosyayi duzeltin veya `tuval init --agy` ile yenileyin.'));
      return out;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) {
      out.push(kayit('antigravity', 'hata', 'hooks.json bir JSON nesnesi degil: ' + file, '`tuval init --agy` ile yenileyin.'));
      return out;
    }
    const kapi = j['tuval-gate'];
    if (!kapi) {
      out.push(kayit('antigravity', 'bilgi', 'hooks.json icinde tuval-gate yok (Antigravity icin Tuval kurulu degil).'));
    } else {
      const yollar = new Set();
      const gez = (v) => {
        if (Array.isArray(v)) v.forEach(gez);
        else if (v && typeof v === 'object') { if (typeof v.command === 'string') hookYollari(v).forEach((p) => yollar.add(p)); Object.values(v).forEach(gez); }
      };
      gez(kapi);
      const winHardcoded = [...yollar].filter((p) => /^[A-Za-z]:[\\/]/.test(p) && process.platform !== 'win32');
      const eksik = [...yollar].filter((p) => !fs.existsSync(projedeCoz(root, p)));
      if (!yollar.size) out.push(kayit('antigravity', 'uyari', 'tuval-gate icinde agy-hook.js komutu bulunamadi.', '`tuval init --agy` ile yenileyin.'));
      else if (winHardcoded.length) out.push(kayit('antigravity', 'hata', 'hooks.json icinde Windows sabit yolu var: ' + winHardcoded.join(', '), '`tuval init --agy` ile bu platform icin yenileyin.'));
      else if (eksik.length) out.push(kayit('antigravity', 'hata', 'agy-hook.js diskte yok: ' + eksik.join(', '), 'Tuval klasorunden `tuval init --agy` calistirin.'));
      else if (kapi.enabled === false) out.push(kayit('antigravity', 'uyari', 'tuval-gate kapali (enabled: false).', '`tuval init --agy` ile yeniden etkinlestirin.'));
      else {
        kapiEtkin = true;
        out.push(kayit('antigravity', 'ok', 'Antigravity hook\'lari kurulu ve agy-hook.js mevcut.'));
      }
    }
  }

  // Antigravity MCP kontrolu (.agents/plugins/tuval/mcp_config.json veya ~/.gemini/config/mcp_config.json)
  if (fs.existsSync(pluginMcp)) {
    let mcpObj;
    try { mcpObj = readJson(pluginMcp); } catch {
      out.push(kayit('antigravity-mcp', 'hata', 'Gecersiz JSON: ' + pluginMcp, '`tuval init --agy` ile yenileyin.'));
      return out;
    }
    if (!fs.existsSync(pluginJson)) {
      out.push(kayit('antigravity-mcp', 'hata', 'plugin.json eksik (AGY eklentiyi yuklemez): ' + pluginJson, '`tuval init --agy` calistirin.'));
      return out;
    }
    const srv = mcpObj && mcpObj.mcpServers && mcpObj.mcpServers.tuval;
    if (!srv || typeof srv.command !== 'string') {
      out.push(kayit('antigravity-mcp', 'hata', 'mcp_config.json icinde tuval sunucusu tanimli degil: ' + pluginMcp, '`tuval init --agy` calistirin.'));
      return out;
    }
    const mcpArg = Array.isArray(srv.args) ? String(srv.args[0] || '') : '';
    if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(mcpArg)) {
      out.push(kayit('antigravity-mcp', 'hata', 'AGY MCP yapilandirmasinda Windows sabit yolu bulundu: ' + mcpArg, '`tuval init --agy` ile yenileyin.'));
      return out;
    }
    const resolvedMcp = mcpArg ? path.resolve(path.dirname(pluginMcp), mcpArg) : '';
    if (!mcpArg || !fs.existsSync(resolvedMcp)) {
      out.push(kayit('antigravity-mcp', 'hata', 'AGY MCP sunucu betigi (src/mcp.js) bulunamadi: ' + (mcpArg || '-'), '`tuval init --agy` calistirin.'));
      return out;
    }
    out.push(kayit('antigravity-mcp', 'ok', 'Antigravity MCP eklentisi (tuval_tuval) kurulu ve src/mcp.js mevcut.'));
  } else if (kapiEtkin) {
    // Genel ~/.gemini/config/mcp_config.json icinde var mi kontrol et
    let globalHasTuval = false;
    let globalEmpty = false;
    if (fs.existsSync(globalMcp)) {
      const raw = fs.readFileSync(globalMcp, 'utf8').trim();
      if (!raw) globalEmpty = true;
      else {
        try {
          const gj = JSON.parse(raw.replace(/^\uFEFF/, ''));
          globalHasTuval = Boolean(gj && gj.mcpServers && gj.mcpServers.tuval);
        } catch {
          out.push(kayit('antigravity-mcp', 'uyari', 'Genel ~/.gemini/config/mcp_config.json bozuk JSON iceriyor ve projede .agents/plugins/tuval yok.',
            '`tuval init --agy` calistirarak proje-yerel MCP eklentisini kurun.'));
          return out;
        }
      }
    }
    if (globalHasTuval) {
      out.push(kayit('antigravity-mcp', 'ok', 'Antigravity MCP sunucusu genel ~/.gemini/config/mcp_config.json uzerinden tanimli.'));
    } else {
      out.push(kayit('antigravity-mcp', 'uyari',
        'Antigravity hook kurulu ancak Tuval MCP araclari (.agents/plugins/tuval/mcp_config.json) kurulu degil' + (globalEmpty ? ' (~/.gemini/config/mcp_config.json 0 bayt bos)' : '') + '; ajan tuval_plan aracini bulamaz.',
        '`tuval init --agy` calistirarak MCP eklentisini kurun.'));
    }
  }
  return out;
}

// ---------------- Codex (S9 canli bulgusu B2; lider karari) ----------------
// Codex guvenilmemis kancalari HIC calistirmaz ve uyari vermez: dosyanin var olmasi kapinin calistigini gostermez.
// doctor (1) Codex'in kanca listesini (app-server "hooks/list") YALNIZ VERI olarak okur: guven durumu, etkinlik, kaynak
// dosya; (2) kurulu komut metnini Tuval kurulumunun uretecegi beklenen metinle BIREBIR karsilastirir; (3) betik
// denemesinde listeden gelen komutu ASLA calistirmaz: yalniz konumu dogrulanmis kurulu kopyadaki Tuval hook.js'ini
// process.execPath ile, sabit argumanla ve asgari ortamla calistirir.
const CODEX_PLUGIN = 'tuval@tuval-yerel';
const LISTE_SINIR = 4 * 1024 * 1024;

// Asgari ortam: yalniz surec baslatmak icin gerekenler (+ cagiranin ekledikleri). Sirlar devredilmez.
function asgariOrtam(ek) {
  const out = {};
  for (const k of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'LANG']) {
    if (process.env[k] != null) out[k] = process.env[k];
  }
  return Object.assign(out, ek || {});
}

// codex yurutulebilirini PATH'te bulur (kabuk yok). Bulunan yol rapora yazilir.
function codexYolu(env = process.env) {
  const win = process.platform === 'win32';
  const names = win ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const f = path.join(dir, n);
      try { if (fs.statSync(f).isFile()) return f; } catch { /* yok */ }
    }
  }
  return null;
}

function agaciOldur(child) {
  if (!child || child.exitCode != null) return;
  try {
    if (process.platform === 'win32') require('node:child_process').spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    else process.kill(-child.pid, 'SIGKILL'); // detached: surec grubu
  } catch { try { child.kill('SIGKILL'); } catch { /* yok */ } }
}

const str = (v) => (typeof v === 'string' ? v : null);
// hooks/list yanitini dogrular; beklenmeyen bicim -> hata (doctor istisnayla dusmez).
function kancaListesiAyikla(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.data)) throw new Error('hooks/list yaniti beklenen bicimde degil');
  const out = [];
  for (const e of result.data) {
    if (!e || typeof e !== 'object' || !Array.isArray(e.hooks)) throw new Error('hooks/list girdisi beklenen bicimde degil');
    for (const h of e.hooks) {
      if (!h || typeof h !== 'object') continue;
      out.push({ key: str(h.key), eventName: str(h.eventName), pluginId: str(h.pluginId), source: str(h.source), command: str(h.command),
        sourcePath: str(h.sourcePath), statusMessage: str(h.statusMessage), trustStatus: str(h.trustStatus), enabled: h.enabled === true });
    }
  }
  return out;
}

// Codex app-server ile kanca listesini al. Donus: { exe, hooks }.
function codexHooksList(codexHome, cwd, { timeoutMs = 15000, exe = codexYolu() } = {}) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    if (!exe) { reject(new Error('codex PATH\'te bulunamadi')); return; }
    const win = process.platform === 'win32';
    let child;
    try {
      const env = asgariOrtam({ CODEX_HOME: codexHome });
      child = win && /\.cmd$/i.test(exe)
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + exe + '" app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: true })
        : spawn(exe, ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: !win });
    } catch (e) { reject(e); return; }
    let buf = ''; let boyut = 0; let done = false;
    const finish = (err, val) => {
      if (done) return; done = true; clearTimeout(timer); agaciOldur(child);
      if (err) { err.exe = exe; reject(err); } else resolve({ exe, hooks: val });
    };
    const timer = setTimeout(() => finish(new Error('codex app-server ' + timeoutMs + ' ms icinde yanit vermedi')), timeoutMs);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { finish(e); } };
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error('codex app-server yanit vermeden kapandi')));
    child.stdin.on('error', (e) => finish(new Error('codex app-server stdin: ' + e.message)));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      boyut += d.length;
      if (boyut > LISTE_SINIR) { finish(new Error('codex app-server ciktisi siniri asti')); return; }
      buf += d;
      let i;
      while (!done && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (!j || typeof j !== 'object') continue;
        if (j.id === 1) {
          if (j.error) { finish(new Error('initialize reddedildi')); return; }
          send({ method: 'initialized' });
          send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
        } else if (j.id === 2) {
          if (j.error) { finish(new Error('hooks/list reddedildi')); return; }
          try { finish(null, kancaListesiAyikla(j.result)); } catch (e) { finish(e); }
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tuval-doctor', version: '1' } } });
  });
}

const ornekPre = (cwd) => JSON.stringify({
  hook_event_name: 'PreToolUse', session_id: 'tuval-doctor-ornek', cwd, tool_name: 'apply_patch',
  tool_input: { input: '*** Begin Patch\n*** Add File: tuval-doctor-ornek.txt\n+x\n*** End Patch' },
});

// Betik denemesi: dogrulanmis Tuval hook.js, process.execPath, sabit argumanlar, asgari ortam, erisilemez servis adresi
// ve gecici veri klasoru (kullanicinin servisine/anahtarina dokunulmaz). Dogru kapi "servis yok -> deny" uretir.
function codexKancaDene(script) {
  const { spawnSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-doctor-codex-'));
  try {
    fs.writeFileSync(path.join(tmp, '.tuval'), '# tuval doctor ornek proje\n');
    const env = asgariOrtam({ TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: path.join(tmp, 'veri') });
    const r = spawnSync(process.execPath, [script, '--codex'], { cwd: tmp, input: ornekPre(tmp), encoding: 'utf8', env, timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 });
    let karar = null;
    try { karar = JSON.parse(String(r.stdout || '').trim()).hookSpecificOutput.permissionDecision; } catch { /* yok */ }
    const satirlar = String(r.stderr || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const ozet = satirlar.find((x) => /Error|TUVAL/.test(x)) || satirlar[0] || '';
    return { status: r.status, karar, stderr: ozet.slice(0, 300), error: r.error && r.error.message };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function gercekYol(p) { try { return fs.realpathSync.native(p); } catch { return null; } }
function altinda(child, parent) {
  const c = gercekYol(child), p = gercekYol(parent);
  if (!c || !p) return false;
  const rel = path.relative(p, c);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function duzDosya(f) { try { const st = fs.lstatSync(f); return st.isFile() && !st.isSymbolicLink(); } catch { return false; } }

// Kanca listesindeki Tuval PreToolUse girdisini kipine gore dogrular. Donus: { kip, beklenen, script, sorun }.
function tuvalKancaDogrula(h, codexHome, root) {
  if (h.source === 'plugin' || h.pluginId === CODEX_PLUGIN) {
    const { hookCommands } = require('./codex-kur');
    const cache = path.join(codexHome, 'plugins', 'cache', 'tuval-yerel', 'tuval');
    const pluginRoot = h.sourcePath ? path.dirname(path.dirname(h.sourcePath)) : '';
    const script = pluginRoot ? path.join(pluginRoot, 'src', 'hook.js') : '';
    const b = hookCommands(true);
    const beklenen = [b.command, b.commandWindows];
    let sorun = null;
    if (h.pluginId !== CODEX_PLUGIN) sorun = 'eklenti kimligi ' + (h.pluginId || '-') + ' (beklenen ' + CODEX_PLUGIN + ')';
    else if (!h.sourcePath || path.basename(h.sourcePath) !== 'hooks.json' || !altinda(h.sourcePath, cache)) sorun = 'kaynak dosya Codex eklenti onbelleginde degil: ' + (h.sourcePath || '-');
    else if (!beklenen.includes(h.command)) sorun = 'kurulu kanca komutu beklenenden farkli';
    else if (!duzDosya(script) || !altinda(script, cache)) sorun = 'kurulu kopyada duz dosya src/hook.js yok: ' + script;
    return { kip: 'eklenti', script, sorun };
  }
  const { hookCommand } = require('./install-codex');
  const script = path.join(__dirname, 'hook.js');
  const kaynak = path.join(root, '.codex', 'hooks.json');
  let sorun = null;
  if (!h.sourcePath || gercekYol(h.sourcePath) !== gercekYol(kaynak)) sorun = 'kaynak dosya bu projenin .codex/hooks.json dosyasi degil: ' + (h.sourcePath || '-');
  else if (h.command !== hookCommand('PreToolUse')) sorun = 'kurulu kanca komutu beklenenden farkli (bu Tuval kopyasinin install-codex ciktisi degil)';
  return { kip: 'proje', script, sorun };
}

function codexKurulumuVar(codexHome, root) {
  if (fs.existsSync(path.join(codexHome, 'tuval-marketplace')) || fs.existsSync(path.join(codexHome, 'plugins', 'cache', 'tuval-yerel'))) return true;
  try { return /Tuval: PreToolUse|hook\.js/.test(fs.readFileSync(path.join(root, '.codex', 'hooks.json'), 'utf8')); } catch { return false; }
}

async function codexKontrol(env, home, root, o = {}) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  if (!codexKurulumuVar(codexHome, root)) {
    return [kayit('codex', 'bilgi', 'Codex eklentisi bulunamadi (kullanilmiyorsa atlanir). Kurmak icin: tuval init --codex')];
  }
  let liste;
  try { liste = await (o.codexHooks || codexHooksList)(codexHome, root); } catch (e) {
    let toml = '';
    try { toml = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'); } catch { /* yok */ }
    const kayitVar = toml.includes('[hooks.state."' + CODEX_PLUGIN + ':hooks/hooks.json:pre_tool_use:');
    return [kayit('codex-kanca-guven', kayitVar ? 'uyari' : 'hata',
      'Codex kanca listesi okunamadi (' + (e && e.message) + (e && e.exe ? '; codex: ' + e.exe : '') + '); ' + (kayitVar
        ? 'config.toml\'da Tuval PreToolUse guven kaydi var ama guncel olup olmadigi dogrulanamadi.'
        : 'config.toml\'da Tuval PreToolUse guven kaydi YOK: guvenilmemis kanca = kapi yok.'),
      'Codex\'te /hooks ile Tuval kancalarina guven verin; `codex` komutunun PATH\'te oldugunu kontrol edip doctor\'u yeniden calistirin.')];
  }
  const out = [];
  if (liste.exe) out.push(kayit('codex-cli', 'bilgi', 'Kanca listesi su Codex ile okundu: ' + liste.exe));
  const hooks = Array.isArray(liste.hooks) ? liste.hooks : [];
  const pre = hooks.filter((h) => h.eventName === 'preToolUse' &&
    (h.pluginId === CODEX_PLUGIN || /^Tuval: PreToolUse$/.test(h.statusMessage || '') || /[\\/]hook\.js['"]? --codex/.test(h.command || '')));
  if (!pre.length) {
    out.push(kayit('codex', 'hata', 'Codex, Tuval PreToolUse kancasini listelemiyor (eklenti kapali ya da kurulum eksik): kapi yok.',
      '`tuval init --codex` ile yeniden kurun; `codex plugin list` ile tuval@tuval-yerel\'in etkin oldugunu kontrol edin.'));
    return out;
  }
  for (const h of pre) {
    const d = tuvalKancaDogrula(h, codexHome, root);
    const id = 'codex-' + d.kip;
    if (!h.enabled || !['trusted', 'managed'].includes(h.trustStatus)) {
      out.push(kayit(id + '-guven', 'hata',
        'Tuval PreToolUse kancasi (' + d.kip + ') Codex\'te ' + (!h.enabled ? 'kapali' : 'guvenilmemis (' + (h.trustStatus || '-') + ')') +
        ': Codex bu kancayi CALISTIRMAZ, uyari da vermez. Guvenilmemis kanca = kapi yok.',
        'Yeni bir Codex oturumunda /hooks yazin ve Tuval kancalarini "Trust" ile onaylayin. "modified": kanca komutu degismis (or. Tuval guncellemesi); yeniden onaylayin.'));
    } else {
      out.push(kayit(id + '-guven', 'ok', 'Tuval PreToolUse kancasi (' + d.kip + ') Codex\'te guvenilir (' + h.trustStatus + ').'));
    }
    if (d.sorun) {
      out.push(kayit(id + '-komut', 'hata', 'Kurulu komut dogrulamasi (' + d.kip + '): ' + d.sorun + '. Komut calistirilmadi.',
        d.kip === 'eklenti' ? '`tuval init --codex` (ayni node ile) yeniden kurun ve /hooks ile yeniden onaylayin.' : 'Proje kipini bu Tuval kopyasiyla yeniden kurun (node src/install-codex.js <proje>).'));
      continue;
    }
    out.push(kayit(id + '-komut', 'ok', 'Kurulu komut dogrulamasi (' + d.kip + '): komut metni beklenen fail-closed sarmalayiciyla birebir ayni.'));
    const r = (o.codexKancaDene || codexKancaDene)(d.script);
    if (r.status === 0 && r.karar === 'deny') {
      out.push(kayit(id + '-betik', 'ok', 'Betik denemesi (' + d.kip + '): kurulu hook.js ornek PreToolUse girdisini engelledi (deny): ' + d.script));
    } else {
      out.push(kayit(id + '-betik', 'hata', 'Betik denemesi (' + d.kip + '): kurulu hook.js ornek girdide engel uretmedi (cikis ' + r.status + ', karar ' + (r.karar || 'yok') + '): ' +
        (r.error || r.stderr || '-') + '. Sarmalayici cokmeyi engele cevirir ama kapi calismiyor.', '`tuval init --codex` ile eklentiyi yeniden kurun ve /hooks ile yeniden onaylayin.'));
    }
  }
  return out;
}

async function doctor(o = {}) {
  const env = o.env || process.env;
  const root = path.resolve(o.root || process.cwd());
  const dataDir = o.dataDir || env.TUVAL_DATA || common.DEFAULT_DATA;
  const base = o.baseUrl || env.TUVAL_URL || 'http://127.0.0.1:7788';
  const istek = o.request || common.request;
  const home = o.home || os.homedir();
  const envInfo = detectEnvironment({ platform: o.platform, arch: o.arch, env, isTTY: o.isTTY });
  let tok = env.TUVAL_TOKEN || '';
  if (!tok) { try { tok = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim(); } catch { tok = ''; } }

  const kontroller = [
    ortamKontrol(envInfo),
    nodeKontrol(o.nodeVersion || process.version),
    ...veriKontrol(dataDir, env),
    await servisKontrol(base, tok, istek),
    await arkaPlanKontrol(dataDir, envInfo, { env, home, execFileSync: o.execFileSync }),
    ...tarayiciKontrol(envInfo, { env, home, browsersDir: o.browsersDir, execFileSync: o.execFileSync }),
    await uzakErisimKontrol(dataDir, envInfo, { execFileSync: o.execFileSync, networkInterfaces: o.networkInterfaces, detectTailscale: o.detectTailscale }),
    projeKontrol(root),
    claudeKontrol(root),
    ...agyKontrol(root, home),
    ...(await codexKontrol(env, home, root, o)),
  ];
  // Token degeri hicbir kosulda ciktiya sizmasin.
  if (tok && tok.length >= 4) {
    for (const k of kontroller) {
      k.mesaj = k.mesaj.split(tok).join('[GIZLI]');
      if (k.cozum) k.cozum = k.cozum.split(tok).join('[GIZLI]');
    }
  }
  const say = (d) => kontroller.filter((k) => k.durum === d).length;
  const ozet = { ok: say('ok'), uyari: say('uyari'), hata: say('hata'), bilgi: say('bilgi') };
  return { root, ortam: envInfo, kontroller, ozet, exitCode: ozet.hata ? 1 : 0 };
}

function formatText(sonuc) {
  const etiket = { ok: '[OK]    ', uyari: '[UYARI] ', hata: '[HATA]  ', bilgi: '[BILGI] ' };
  const satirlar = ['Tuval doctor: ' + sonuc.root, ''];
  for (const k of sonuc.kontroller) {
    satirlar.push(etiket[k.durum] + ' ' + k.id + ': ' + k.mesaj);
    if (k.cozum) satirlar.push('          Cozum: ' + k.cozum);
  }
  const o = sonuc.ozet;
  satirlar.push('', 'Ozet: ' + o.ok + ' tamam, ' + o.uyari + ' uyari, ' + o.hata + ' hata, ' + o.bilgi + ' bilgi.');
  satirlar.push(o.hata ? 'Sonuc: sorun var; yukaridaki cozumleri uygulayin.' : 'Sonuc: engelleyici sorun yok.');
  return satirlar.join('\n');
}

module.exports = { doctor, formatText, codexHooksList, codexKancaDene, kancaListesiAyikla, tuvalKancaDogrula, codexYolu };
