#!/usr/bin/env node
'use strict';
// Tek komut Tuval baslaticisi: tuval [start|init|off|doctor|url|status|stop|service|browser|demo|--help]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp } = require('./server');
const { install } = require('./install');
const { installAgy } = require('./install-agy');
const { codexKur, printHookReview } = require('./codex-kur');
const common = require('./common');
const { doctor, formatText } = require('./doctor');
const { detectEnvironment } = require('./ortam');
const tarayici = require('./tarayici');
const uzak = require('./uzak');
const servis = require('./servis');

function isCommandOnPath(binName, env = process.env) {
  const names = process.platform === 'win32' ? [`${binName}.exe`, `${binName}.cmd`, binName] : [binName];
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      try { if (fs.statSync(path.join(d, n)).isFile()) return true; } catch { /* yok */ }
    }
  }
  return false;
}

// Tek kullanimlik anahtar SUREC ARGUMANINA konmaz: /proc/<pid>/cmdline ayni kullanicidaki her surece (kafesteki ajan
// dahil) aciktir ve ajan anahtari tarayicidan once tuketebilirdi. Tarayici, veri klasorundeki 0600 yonlendirme
// dosyasini acar (kafes okuyamaz); dosya kisa sure sonra silinir.
function launcherFile(url, dataDir = common.dataDir()) {
  const dir = path.join(dataDir, 'ac');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (!st.isDirectory() || st.isSymbolicLink() || (uid >= 0 && st.uid !== uid)) throw new Error('ac klasoru guvenli degil');
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  for (const f of fs.readdirSync(dir)) {
    if (!/^[0-9a-f]{16}\.html$/.test(f)) continue; // yalniz kendi dosyalarimiz
    try { if (Date.now() - fs.lstatSync(path.join(dir, f)).mtimeMs > 120000) fs.unlinkSync(path.join(dir, f)); } catch { /* yok */ }
  }
  const file = path.join(dir, require('node:crypto').randomBytes(8).toString('hex') + '.html');
  const u = JSON.stringify(String(url)).replace(/</g, '\\u003c');
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Tuval</title><script>location.replace(${u})</script>`, { mode: 0o600, flag: 'wx' });
  const t = setTimeout(() => { try { fs.unlinkSync(file); } catch { /* yok */ } }, 60000); t.unref();
  return file;
}

function openBrowser(url, envInfo = detectEnvironment(), dataDir = common.dataDir()) {
  if (envInfo.headless) return;
  let target;
  // Yonlendirme dosyasi yazilamazsa anahtar surec argumanina KONMAZ: terminaldeki baglanti kullanilir.
  try { target = launcherFile(url, dataDir); } catch {
    console.error('Tarayici otomatik acilmadi (guvenli yonlendirme dosyasi yazilamadi). Baglanti icin terminalde: tuval url');
    return;
  }
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', target]]
    : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.error('Tarayici acilamadi. Terminaldeki kurulum baglantisini kullanin.'));
  child.unref();
}

function setupProject(projectDir, opts = {}) {
  const root = path.resolve(projectDir || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error('Proje bir klasor olmali: ' + root);
  }
  if (opts.codex) {
    codexKur();
    printHookReview();
  }
  const mark = path.join(root, '.tuval');
  fs.writeFileSync(mark, '# Bu projede Tuval karar kapisi etkin. Kapatmak icin: tuval off\n', 'utf8');
  const configured = ['marker'];
  if (opts.codex) configured.push('codex');
  if (opts.claude) {
    install(root);
    configured.push('claude-hooks');
  }
  const autoAgy = Boolean(opts.autoDetectAgy && !opts.claude && !opts.codex && isCommandOnPath('agy', opts.env));
  if (opts.agy || fs.existsSync(path.join(root, '.agents')) || autoAgy) {
    installAgy(root, { env: opts.env });
    configured.push('agy');
  }
  return { root, mark, configured };
}

function disableProject(projectDir) {
  const root = path.resolve(projectDir || process.cwd());
  const mark = path.join(root, '.tuval');
  const existed = fs.existsSync(mark);
  if (existed) fs.unlinkSync(mark);
  return { root, removed: existed };
}

function helpText() {
  return [
    'Tuval — Koddan once gorsel karar katmani',
    '',
    'Kullanim:',
    '  tuval [start] [--daemon|--foreground] [--tailscale|--no-tailscale] [--siki-bash] [--no-open] [--claude] [--agy] [--codex]',
    '                                                 Projeyi etkinlestirir, servisi baslatir ve erisim baglantisini uretir (Tailscale aktifse otomatik algilanir)',
    '  tuval kafes [--proje KLASOR] [--rw YOL] [--ro YOL] -- <ajan>  Ajani Linux kafesinde (Landlock+seccomp) baslatir',
    '  tuval url [--tailscale|--no-tailscale]         Calisan servisten yeni tek kullanimlik tarayici baglantisi uretir',
    '  tuval status [--json]                          Arka plan servisi, tarayici ve uzak erisim durumunu gosterir',
    '  tuval stop                                     Arka planda calisan Tuval servisini durdurur',
    '  tuval service <install|uninstall|start|stop|restart|status> [--tailscale|--no-tailscale] [--siki-bash]',
    '                                                 Systemd user servisi (veya yedek detached daemon) yonetimi',
    '  tuval browser <status|install|remove> [--force] Tarayici kesfi ve sudo gerektirmeyen dogrulanmis Chromium kurulumu',
    '  tuval init [klasor] [--claude] [--agy] [--codex] Yalniz projeyi ve ajan hook/MCP ayarlarini hazirlar',
    '  tuval doctor [klasor] [--json]                 Kapsamli teshis (ortam, servis, tarayici, kutuphaneler, hook, MCP)',
    '  tuval demo [--no-open]                         Ornek bir taslak ve canli onizleme ile demoyu acar',
    '  tuval off [klasor]                             Projede Tuval kapisini kapatir',
    '  tuval --help                                   Bu yardimi gosterir',
    '',
    '  --siki-bash (ya da TUVAL_SIKI_BASH=1): onayli planda da Bash/PowerShell yalniz yalin test komutlarina acilir',
    '  (komut izin listesi; yazma siniri degil: testler proje kodunu calistirir).',
    '  Varsayilan kapali: tam onaydan sonra Bash serbesttir ve yazdigi dosyalar engellenmez (git deposunda gozlemlenebilen',
    '  plan disi degisiklik sonradan raporlanir).',
  ].join('\n');
}

// Servis ayarlari: komut satiri bayragi ya da ortam degiskeni. Siki mod yalniz sikilastirir.
// GUVENLIK (ajan kendi planini onaylayamamali): tek kullanimlik tarayici baglantisi yalniz ETKILESIMLI bir terminale
// (stdin ve stdout TTY) yazdirilir. Ajanlarin kabuk araclari TTY vermez; bayrakla asilamaz. Bu bir onay kolayligi
// sinirdir, guvenlik siniri degildir: ayni OS kullanicisiyla calisan bir surec sahte TTY acabilir
// (bkz. docs/guvenlik-notlari.md, "Hala sinir olan seyler").
function interaktif() {
  return Boolean(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY);
}

function appOptions(flags, env = process.env) {
  return {
    maxWaitMs: Number(env.TUVAL_MAX_WAIT_MS) || undefined,
    strictBash: flags.has('--siki-bash') || env.TUVAL_SIKI_BASH === '1',
  };
}

async function createDemoSession(app, port, demoDir) {
  const projDir = demoDir || fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-demo-'));
  const css = `
    :root { color-scheme: dark; font-family: system-ui, sans-serif; color: #f5f2eb; background: #171815; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; }
    a { color: inherit; text-underline-offset: .24em; }
    :is(a, summary, button, input, textarea):focus-visible { outline: 2px solid #e6f593; outline-offset: 4px; }
    .wrap { width: min(1120px, calc(100% - 64px)); margin-inline: auto; }
    .site-header { border-bottom: 1px solid #484a40; }
    nav, .site-footer .wrap { display: flex; justify-content: space-between; align-items: center; gap: 20px; padding-block: 22px; }
    .brand { font-size: 1.3rem; font-weight: 750; letter-spacing: -.05em; text-decoration: none; }
    .links { display: flex; gap: 24px; }
    .links a[aria-current="page"] { color: #e6f593; }
    nav { position: relative; }
    .mobile-menu { display: none; }
    .mobile-menu summary { cursor: pointer; }
    .menu-open .mobile-menu { display: block; }
    .menu-open .links { display: none; }
    .menu-panel { position: absolute; z-index: 1; inset: 100% 0 auto; display: flex; flex-wrap: wrap; gap: 12px 24px; padding: 18px 22px; background: #34372d; }
    .menu-open + main { padding-top: clamp(92px, 14vw, 136px); }
    main { flex: 1; padding-block: clamp(44px, 8vw, 112px); }
    .intro { max-width: 760px; margin-bottom: 48px; }
    .eyebrow { color: #e6f593; font-size: .85rem; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
    h1 { margin: 14px 0; font-size: clamp(2.6rem, 7vw, 5.7rem); line-height: .98; letter-spacing: -.07em; }
    h2 { margin: 0 0 12px; font-size: clamp(1.35rem, 3vw, 2rem); line-height: 1.15; letter-spacing: -.04em; }
    p { color: #c9cbbf; line-height: 1.6; margin: 0; }
    .intro p + p { margin-top: 20px; max-width: 52ch; }
    .button { display: inline-block; margin-top: 26px; padding: 14px 22px; border: 0; border-radius: 6px; background: #e6f593; color: #171815; text-decoration: none; font: inherit; font-weight: 750; }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    .projects { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .card { padding: 24px; border: 1px solid #484a40; border-radius: 8px; background: #24261f; }
    .project-cover { display: grid; align-items: end; aspect-ratio: 16 / 9; margin-bottom: 20px; padding: 20px; border-radius: 4px; color: #171815; font-size: clamp(1.25rem, 4vw, 2.8rem); font-weight: 800; }
    .project-cover.kavsak { background: linear-gradient(135deg, #f8aa83, #ffe1af 65%, #e28d76); }
    .project-cover.yal { background: linear-gradient(135deg, #b3bde5, #e1e9fa 65%, #9daee2); }
    form { display: grid; gap: 18px; max-width: 620px; }
    label { display: grid; gap: 8px; font-weight: 650; }
    input, textarea { width: 100%; padding: 12px; border: 1px solid #818477; border-radius: 4px; background: #171815; color: inherit; font: inherit; }
    textarea { resize: vertical; }
    form .button { justify-self: start; margin-top: 0; }
    .site-footer { border-top: 1px solid #484a40; font-size: .9rem; }
    @media (max-width: 680px) {
      .wrap { width: calc(100% - 36px); }
      .links { display: none; }
      .mobile-menu { display: block; }
      .grid { grid-template-columns: 1fr; }
      .site-footer .wrap { flex-wrap: wrap; gap: 8px 20px; }
    }
  `;
  const studioLinks = [
    ['ana-sayfa', 'Ana Sayfa'], ['projeler', 'Projeler'], ['iletisim', 'İletişim'],
  ];
  const layout = (page, content, menuOpen = false) => {
    const links = studioLinks.map(([id, title]) =>
      `<a href="${id}.html"${id === page ? ' aria-current="page"' : ''}>${title}</a>`).join('');
    return `
      <header class="site-header${menuOpen ? ' menu-open' : ''}" data-tuval="nav">
        <nav class="wrap" aria-label="Ana gezinme">
          <a class="brand" href="ana-sayfa.html">Eşik Stüdyo</a>
          <div class="links">${links}</div>
          <details class="mobile-menu"${menuOpen ? ' open' : ''}>
            <summary>Menü</summary>
            <div class="menu-panel">${links}</div>
          </details>
        </nav>
      </header>
      <main class="wrap">${content}</main>
      <footer class="site-footer" data-tuval="footer">
        <div class="wrap"><p>Eşik Stüdyo · İstanbul</p><a href="mailto:merhaba@esik.studio">merhaba@esik.studio</a></div>
      </footer>`;
  };
  const home = `
    <section class="intro" data-tuval="hero">
      <p class="eyebrow">Bağımsız tasarım stüdyosu</p>
      <h1>İyi fikirler için sağlam bir zemin.</h1>
      <p>Kültür, gıda ve teknoloji alanlarında çalışan ekipler için marka kimlikleri ve dijital deneyimler tasarlıyoruz.</p>
      <a class="button" data-tuval="cta" href="projeler.html">Projeleri keşfet</a>
    </section>
    <section data-tuval="ozellikler" aria-labelledby="hizmetler">
      <h2 id="hizmetler">Birlikte neler yapıyoruz?</h2>
      <div class="grid">
        <article class="card"><h3>Marka kimliği</h3><p>Logodan ambalaja, her temas noktasında tutarlı bir görsel dil.</p></article>
        <article class="card"><h3>Dijital tasarım</h3><p>İçeriği öne çıkaran, farklı ekranlarda rahatça kullanılan siteler.</p></article>
        <article class="card"><h3>Sanat yönetimi</h3><p>Fotoğraf, illüstrasyon ve tipografiyi bir araya getiren kampanyalar.</p></article>
      </div>
    </section>`;
  const pages = [
    { id: 'ana-sayfa', title: 'Ana Sayfa', path: '/index.html', html: layout('ana-sayfa', home) },
    { id: 'projeler', title: 'Projeler', path: '/projeler.html', html: layout('projeler', `
      <section data-tuval="projeler-liste">
        <div class="intro"><p class="eyebrow">Portfolyo</p><h1>Seçili projeler</h1><p>İki farklı ekip, iki farklı tasarım sorusu.</p></div>
        <div class="grid projects">
          <article class="card"><div class="project-cover kavsak" aria-hidden="true">Kavşak</div><h2>Kavşak Kahve</h2><p>Mahalle kavurucusu için görsel kimlik ve çekirdek ambalajları.</p></article>
          <article class="card"><div class="project-cover yal" aria-hidden="true">Yal</div><h2>Yal Yayınları</h2><p>Bağımsız bir yayınevi için katalog ve çevrimiçi kitap vitrini.</p></article>
        </div>
      </section>`) },
    { id: 'iletisim', title: 'İletişim', path: '/iletisim.html', html: layout('iletisim', `
      <div class="intro"><p class="eyebrow">İletişim</p><h1>Projenizi konuşalım.</h1><p>Aklınızdaki işi, takvimi ve varsa bütçe aralığını paylaşın.</p></div>
      <form class="card" data-tuval="iletisim-form">
        <label>Adınız<input name="ad" autocomplete="name" required></label>
        <label>E-posta<input type="email" name="eposta" autocomplete="email" required></label>
        <label>Projeniz<textarea name="proje" rows="4" required></textarea></label>
        <button class="button" type="button">Mesaj gönder</button>
      </form>`) },
    { id: 'ana-sayfa-menu', title: 'Ana Sayfa · Menü açık', path: '/ana-sayfa-menu.html',
      variantOf: 'ana-sayfa', stateLabel: 'Menü açık', html: layout('ana-sayfa', home, true) },
  ];

  fs.writeFileSync(path.join(projDir, 'prototype.css'), css, 'utf8');
  for (const page of pages) {
    const document = '<!doctype html><html lang="tr"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      `<title>${page.title} · Eşik Stüdyo</title><link rel="stylesheet" href="prototype.css"></head><body>${page.html}</body></html>`;
    fs.writeFileSync(path.join(projDir, page.path.slice(1)), document, 'utf8');
    // Prototipteki gezinme, statik demoda da aynı sayfa adlarını kullanır.
    if (page.id === 'ana-sayfa') fs.writeFileSync(path.join(projDir, 'ana-sayfa.html'), document, 'utf8');
  }

  const hdrs = { 'content-type': 'application/json', 'x-tuval-token': app.token };
  const sid = 'demo-studio';
  const postDemo = async (endpoint, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
      method: 'POST', headers: hdrs, body: JSON.stringify({ session_id: sid, ...body }),
    });
    if (!response.ok) throw new Error(`Demo kaydedilemedi (${endpoint}, HTTP ${response.status}): ${await response.text()}`);
    await response.json();
  };
  await postDemo('session', { cwd: projDir, prompt: 'Eşik Stüdyo için portfolyo sitesi tasarla.' });
  await postDemo('plan', {
    summary: 'Eşik Stüdyo portfolyosu: stüdyo ve hizmetler, seçili projeler, iletişim ve açık mobil menü.',
    prototype: { css, pages },
    items: [
      { id: 'nav', kind: 'component', shape: 'nav', title: 'Ortak gezinme', text: 'Gezinme tüm sayfalarda görünür. Mobilde açık menü ayrı bir durum olarak gösterilir.', files: ['index.html', 'ana-sayfa.html', 'ana-sayfa-menu.html', 'projeler.html', 'iletisim.html', 'prototype.css'] },
      { id: 'hero', kind: 'component', shape: 'heading', title: 'Stüdyo ve hizmetler', text: 'Ana sayfa stüdyonun yaklaşımını ve üç hizmet alanını tanıtır.', files: ['index.html', 'ana-sayfa.html', 'ana-sayfa-menu.html'] },
      { id: 'cta', kind: 'component', shape: 'button', title: 'Proje bağlantısı', text: 'Projeleri keşfet bağlantısı portfolyoyu açar.', files: ['index.html', 'ana-sayfa.html', 'ana-sayfa-menu.html'] },
      { id: 'projeler-liste', kind: 'component', shape: 'list', title: 'Seçili projeler', text: 'Proje kartları işin adını ve kapsamını gösterir.', files: ['projeler.html'] },
      { id: 'iletisim-form', kind: 'component', shape: 'input', title: 'İletişim formu', text: 'Proje talepleri için ad, e-posta ve proje açıklaması alanları gösterilir.', files: ['iletisim.html'] },
    ].map((item) => ({ ...item, selector: '[data-tuval="' + item.id + '"]' })),
  });
  return { sessionId: sid, projDir };
}

// Port doluysa sahibini TOKEN GONDERMEDEN tani: portu tutan uygulama bilinmiyor, ajan anahtari ona gitmemeli.
async function diagnosePortInUse(port, opts = {}) {
  const base = `http://127.0.0.1:${port}`;
  const istek = opts.request || common.request;
  let r = null;
  try { r = await istek('GET', '/api/state', undefined, { baseUrl: base, token: '', timeoutMs: 1500 }); } catch { /* yanit yok */ }
  if (r && r.status === 401 && r.json && r.json.error === 'yetkisiz') {
    // Mevcut servis yalniz istenen guvenlik yapilandirmasi (siki Bash, Tailscale) dogrulanabiliyorsa kabul edilir;
    // aksi halde `tuval --siki-bash` normal moddaki servisi sessizce "basarili" saymaz.
    const want = opts.want || {};
    let st = null;
    try { st = await (opts.requestControl || servis.requestControl)(opts.dataDir || common.dataDir(), 'status', { timeoutMs: 1500 }); } catch { /* soket yok */ }
    const ozel = Boolean(want.sikiBash || want.tailscale);
    if (st && st.ok && st.port !== port) st = null; // soket baska porttaki bir servise ait: dogrulanamadi
    if ((st && st.ok && !servis.configMatches(st, want)) || (ozel && !(st && st.ok))) {
      return {
        kind: 'tuval_mismatch', exitCode: 1,
        message: `Port ${port}'ta calisan Tuval servisi istenen yapilandirmayla dogrulanamadi (siki Bash: ${want.sikiBash ? 'istendi' : 'istenmedi'}, ` +
          `Tailscale: ${want.tailscale ? 'istendi' : 'istenmedi'}; calisan: ${st && st.ok ? 'siki Bash ' + Boolean(st.settings && st.settings.strictBash) + ', Tailscale ' + Boolean(st.tailscale && st.tailscale.enabled) : 'okunamadi'}). ` +
          'Mevcut servisi `tuval stop` ile durdurup yeniden baslatin.',
      };
    }
    return {
      kind: 'tuval', exitCode: 0,
      message: `Tuval zaten calisiyor: ${base}/ . Mevcut servis kullaniliyor; yeni servis baslatilmadi. ` +
        'Tarayici baglantisi suresi dolduysa `tuval url` calistirin, servisi baslattigin terminali kullanin veya o sureci kapatip `tuval` ile yeniden baslatin. ' +
        'Ajanlar baglanamiyorsa (farkli TUVAL_DATA) teshis icin: tuval doctor',
    };
  }
  return {
    kind: 'other_app', exitCode: 1,
    message: `Port ${port} baska bir uygulama tarafindan kullaniliyor; TUVAL_PORT=7790 tuval ile baska portta baslatabilirsin.`,
  };
}

function printSetupAccess({ port, setupUrl, envInfo, tailscaleEnabled, activeTailscale }) {
  const tsInfo = activeTailscale && activeTailscale.enabled
    ? { available: true, ip: activeTailscale.ip, magicDns: activeTailscale.magicDns }
    : uzak.detectTailscale();
  const links = uzak.buildRemoteAccessLinks({
    port,
    setupUrl,
    envInfo,
    tailscaleEnabled: Boolean(tailscaleEnabled && activeTailscale && activeTailscale.enabled),
    tailscaleInfo: tsInfo,
  });
  console.log(uzak.formatAccessInstructions(links));
  if (tailscaleEnabled && !(activeTailscale && activeTailscale.enabled)) {
    console.log('Not: Calisan serviste Tailscale dinleyicisi acik degil; etkinlestirmek icin: tuval service restart --tailscale (veya tuval stop && tuval --daemon --tailscale)');
  }
}

function printBrowserSummary() {
  const bst = tarayici.browserStatus();
  if (bst.available) {
    console.log(`Onizleme modu: Gorsel onizleme hazir (${bst.path})`);
  } else {
    console.log('Onizleme modu: Temel taslak modu (tarayici yok — istege bagli kurulum: tuval browser install)');
  }
}

async function handleServiceCommand(sub, flags) {
  const action = sub || 'status';
  const port = Number(process.env.TUVAL_PORT) || 7788;
  const dataDir = common.dataDir();
  const tsPref = uzak.resolveTailscalePreference({ flags, env: process.env });
  const tailscale = tsPref.enabled;
  const sikiBash = appOptions(flags).strictBash;
  const envInfo = detectEnvironment();

  if (action === 'status') {
    const st = await servis.serviceStatus({ dataDir });
    if (flags.has('--json')) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    console.log(`Servis durumu: ${st.running ? 'calisiyor' : 'kapali'} (kip: ${st.backend}${st.pid ? ', PID: ' + st.pid : ''}${st.port ? ', port: ' + st.port : ''})`);
    console.log(`Tailscale dinleyicisi: ${st.tailscale && st.tailscale.enabled ? 'ACIK (' + st.tailscale.ip + ')' : 'kapali (varsayilan)'}`);
    if (st.systemd && st.systemd.available) {
      console.log(`systemd --user: kullanilabilir (birim kurulu: ${st.systemd.installed ? 'evet' : 'hayir'}, Linger: ${st.systemd.linger === true ? 'yes' : st.systemd.linger === false ? 'no' : 'bilinmiyor'})`);
    }
    return;
  }

  if (action === 'install') {
    try {
      const res = await servis.installSystemdService({ dataDir, port, tailscale, sikiBash });
      console.log(`systemd user servisi kuruldu ve baslatildi: ${res.unitFile}`);
      if (res.linger === false) {
        console.log('Uyari: Linger=no oldugu icin tum SSH oturumlari kapandiginda systemd servisi durabilir.');
      }
      if (interaktif()) {
        const ctl = await servis.requestControl(dataDir, 'bootstrap');
        if (ctl && ctl.ok) {
          printSetupAccess({ port: ctl.port || port, setupUrl: ctl.setupUrl, envInfo, tailscaleEnabled: tailscale, activeTailscale: ctl.tailscale });
        }
      }
    } catch (e) {
      if (e && e.code === 'NO_SYSTEMD') {
        console.log('systemd --user bu ortamda kullanilamiyor; yedek detached daemon baslatiliyor...');
        const dm = await servis.startDaemon({ dataDir, port, tailscale, sikiBash });
        console.log(`Detached daemon baslatildi (PID ${dm.pid}, port ${dm.port}).`);
        if (interaktif()) {
          const ctl = await servis.requestControl(dataDir, 'bootstrap');
          if (ctl && ctl.ok) {
            printSetupAccess({ port: ctl.port || port, setupUrl: ctl.setupUrl, envInfo, tailscaleEnabled: tailscale, activeTailscale: ctl.tailscale });
          }
        }
        return;
      }
      throw e;
    }
    return;
  }

  if (action === 'uninstall') {
    const res = servis.uninstallSystemdService();
    await servis.stopDaemon({ dataDir });
    console.log(res.removed ? `systemd user servisi kaldirildi: ${res.unitFile}` : 'Kurulu systemd user servisi bulunamadi.');
    return;
  }

  if (action === 'start') {
    const res = await servis.ensureBackgroundService({ dataDir, port, tailscale, sikiBash });
    console.log(`Tuval arka plan servisi hazir (${res.backend}, PID ${res.pid}, port ${res.port}).`);
    if (interaktif()) {
      const ctl = await servis.requestControl(dataDir, 'bootstrap');
      if (ctl && ctl.ok) {
        printSetupAccess({ port: ctl.port || port, setupUrl: ctl.setupUrl, envInfo, tailscaleEnabled: tailscale, activeTailscale: ctl.tailscale });
      }
    }
    return;
  }

  if (action === 'stop') {
    const res = await servis.stopBackgroundService({ dataDir });
    console.log(res.stopped ? `Tuval arka plan servisi durduruldu (${res.backend}).` : 'Calisan arka plan servisi bulunamadi.');
    return;
  }

  if (action === 'restart') {
    await servis.stopBackgroundService({ dataDir });
    const res = await servis.ensureBackgroundService({ dataDir, port, tailscale, sikiBash });
    console.log(`Tuval arka plan servisi yeniden baslatildi (${res.backend}, PID ${res.pid}, port ${res.port}).`);
    if (interaktif()) {
      const ctl = await servis.requestControl(dataDir, 'bootstrap');
      if (ctl && ctl.ok) {
        printSetupAccess({ port: ctl.port || port, setupUrl: ctl.setupUrl, envInfo, tailscaleEnabled: tailscale, activeTailscale: ctl.tailscale });
      }
    }
    return;
  }

  throw new Error('Bilinmeyen service alt komutu: ' + action + ' (install|uninstall|start|stop|restart|status)');
}

async function handleBrowserCommand(sub, flags) {
  const action = sub || 'status';
  if (action === 'status') {
    const st = tarayici.browserStatus();
    if (flags.has('--json')) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    if (st.available) {
      console.log(`Kullanilabilir tarayici: ${st.path} (kaynak: ${st.source})`);
    } else {
      console.log(`Kullanilabilir tarayici yok (neden: ${st.reasonCode}) -> Temel taslak modu etkin.`);
      if (st.missingLibs.length) {
        console.log(`Eksik kutuphaneler: ${st.missingLibs.join(', ')}`);
        if (st.suggestedPackages.length) console.log(`Onerilen sistem paketleri: ${st.suggestedPackages.join(' ')}`);
      }
      console.log('Sudo gerektirmeyen kurulum icin: tuval browser install');
    }
    return;
  }

  if (action === 'install') {
    console.log(`Dogrulanmis Chrome for Testing (${tarayici.PINNED_CFT.version}) kullanici alanina indiriliyor (sudo gerektirmez)...`);
    const res = await tarayici.installBrowser({ force: flags.has('--force') });
    console.log(res.alreadyInstalled
      ? `Tarayici zaten kurulu: ${res.executablePath}`
      : `Tarayici kuruldu ve SHA-256 dogrulandi (${res.sha256.slice(0, 16)}…): ${res.executablePath}`);
    if (res.missingLibs.length) {
      console.log(`Uyari: Eksik sistem kutuphaneleri tespit edildi: ${res.missingLibs.join(', ')}`);
      if (res.suggestedPackages.length) console.log(`Sistem paket karsiliklari: ${res.suggestedPackages.join(' ')}`);
      console.log('Bu kutuphaneler kurulana kadar Tuval otomatik olarak temel taslak modunda calisir.');
    } else if (res.apparmorRestricted) {
      console.log('Uyari: Ubuntu AppArmor unprivileged userns kisiti etkin; Chromium sandbox otomatik kapatilmaz.');
      console.log('Sistemde AppArmor profilli tarayici (Chrome/Brave/Chromium) varsa Tuval onu oncelikle kullanir; yoksa temel taslak moduna gecer.');
    }
    return;
  }

  if (action === 'remove') {
    const res = tarayici.removeInstalledBrowsers();
    console.log(res.removed ? `Kullanici tarayici klasoru silindi: ${res.browsersDir}` : `Silinecek klasor yok: ${res.browsersDir}`);
    return;
  }

  throw new Error('Bilinmeyen browser alt komutu: ' + action + ' (status|install|remove)');
}

async function main(argv = process.argv.slice(2)) {
  // kafes: ajanin kendi bayraklari (--help vb.) Tuval bayragi sayilmasin diye genel ayristirmadan ONCE.
  if (argv[0] === 'kafes') {
    process.exitCode = require('./kafes').runKafes(argv.slice(1));
    return;
  }
  const flags = new Set(argv.filter((a) => a.startsWith('-')));
  const pos = argv.filter((a) => !a.startsWith('-'));
  const cmd = pos[0] || 'start';

  if (flags.has('--help') || flags.has('-h') || cmd === 'help') {
    console.log(helpText());
    return;
  }
  if (cmd === 'off') {
    const res = disableProject(pos[1] || process.cwd());
    console.log((res.removed ? 'Tuval kapatildi: ' : 'Zaten kapali: ') + res.root);
    return;
  }
  if (cmd === 'doctor') {
    const res = await doctor({ root: path.resolve(pos[1] || process.cwd()) });
    console.log(flags.has('--json') ? JSON.stringify(res, null, 2) : formatText(res));
    process.exitCode = res.exitCode;
    return;
  }
  if (cmd === 'init') {
    const res = setupProject(pos[1] || process.cwd(), {
      claude: flags.has('--claude'),
      agy: flags.has('--agy'),
      codex: flags.has('--codex'),
      autoDetectAgy: !flags.has('--no-agy'),
    });
    console.log(`Tuval hazir: ${res.root} (${res.configured.join(', ')})`);
    return;
  }
  if (cmd === 'service') {
    await handleServiceCommand(pos[1], flags);
    return;
  }
  if (cmd === 'browser') {
    await handleBrowserCommand(pos[1], flags);
    return;
  }
  if (cmd === 'status') {
    await handleServiceCommand('status', flags);
    return;
  }
  if (cmd === 'stop') {
    await handleServiceCommand('stop', flags);
    return;
  }
  if (cmd === 'url' || cmd === 'link') {
    if (!interaktif()) {
      console.error('tuval url yalniz etkilesimli bir terminalde calisir (tek kullanimlik baglanti ajan kabuguna verilmez).');
      process.exitCode = 2;
      return;
    }
    const dataDir = common.dataDir();
    const envInfo = detectEnvironment();
    const tsMode = uzak.resolveTailscaleMode({ flags, env: process.env });
    try {
      const ctl = await servis.requestControl(dataDir, 'bootstrap');
      if (!ctl || !ctl.ok) throw new Error((ctl && ctl.error) || 'Baglanti uretilemedi');
      const activeTs = Boolean(ctl.tailscale && ctl.tailscale.enabled);
      printSetupAccess({
        port: ctl.port || Number(process.env.TUVAL_PORT) || 7788,
        setupUrl: ctl.setupUrl,
        envInfo,
        tailscaleEnabled: tsMode === 'off' ? false : (tsMode === 'on' || activeTs),
        activeTailscale: ctl.tailscale,
      });
    } catch {
      console.error('Calisan bir Tuval arka plan servisine ulasilamadi. Once `tuval` (veya `tuval service start`) calistirin.');
      process.exitCode = 1;
    }
    return;
  }
  if (cmd !== 'start' && cmd !== 'demo') {
    console.error('Bilinmeyen komut: ' + cmd + '\n\n' + helpText());
    process.exitCode = 1;
    return;
  }

  const envInfo = detectEnvironment();
  const isDemo = cmd === 'demo' || flags.has('--demo');
  const tsPref = uzak.resolveTailscalePreference({ flags, env: process.env });
  const wantTailscale = tsPref.enabled;
  const wantDaemon = !isDemo && (
    flags.has('--daemon') ||
    flags.has('-d') ||
    (envInfo.headless && Boolean(process.stdout && process.stdout.isTTY) && !flags.has('--foreground'))
  );

  if (!isDemo) {
    const res = setupProject(process.cwd(), {
      claude: flags.has('--claude'),
      agy: flags.has('--agy'),
      codex: flags.has('--codex'),
      autoDetectAgy: !flags.has('--no-agy'),
    });
    console.log(`Tuval etkin: ${res.root} (${res.configured.join(', ')})`);
  }

  const port = Number(process.env.TUVAL_PORT) || 7788;
  const dataDir = common.dataDir();
  const strictBash = appOptions(flags).strictBash;

  if (wantDaemon) {
    try {
      const bg = await servis.ensureBackgroundService({ dataDir, port, tailscale: wantTailscale, sikiBash: strictBash });
      console.log(`Tuval arka plan servisi (${bg.backend}, PID ${bg.pid}): http://127.0.0.1:${bg.port}/`);
      printBrowserSummary();
      if (interaktif()) {
        const ctl = await servis.requestControl(dataDir, 'bootstrap');
        if (ctl && ctl.ok) {
          printSetupAccess({
            port: ctl.port || bg.port,
            setupUrl: ctl.setupUrl,
            envInfo,
            tailscaleEnabled: wantTailscale || Boolean(ctl.tailscale && ctl.tailscale.enabled),
            activeTailscale: ctl.tailscale,
          });
        }
      }
      if (bg.backend === 'daemon' && process.platform === 'linux') {
        const sd = servis.systemdUnitStatus();
        if (sd.available && !sd.installed) {
          console.log('Ipucu: Sunucu yeniden basladiginda da otomatik acilmasi icin bir kez `tuval service install` calistirabilirsiniz.');
        }
      }
      return;
    } catch (e) {
      if (e && e.code === 'EADDRINUSE') {
        const diag = await diagnosePortInUse(port, { dataDir, want: { sikiBash: appOptions(flags).strictBash, tailscale: tsPref.mode === 'on' } });
        if (diag.exitCode === 0) console.log(diag.message);
        else console.error(diag.message);
        process.exitCode = diag.exitCode;
        return;
      }
      throw e;
    }
  }

  const app = createApp({
    ...appOptions(flags),
    tailscale: wantTailscale ? (tsPref.info && tsPref.info.available ? tsPref.info : true) : false,
    controlSocket: !isDemo,
    activationMode: process.env.TUVAL_ACTIVATION_MODE === 'always_on' ? 'always_on' : 'on_demand',
  });
  require('./onizleme').setProfileBase(app.dir); // onizleme profili kafesin yazamadigi veri klasorunde
  if (app.settings && app.settings.strictBash) console.log('Siki Bash modu acik: onayli planda da yalniz yalin test komutlari calisir.');
  try {
    const p = await app.listen(port);
    if (isDemo) {
      const demo = await createDemoSession(app, p);
      console.log(`Tuval demo hazir (${demo.projDir})`);
    }
    const ts = app.tailscaleInfo();
    console.log(`Tuval servisi: http://127.0.0.1:${p}/` + (ts.enabled ? ` (+ Tailscale ${ts.ip}:${p})` : ''));
    printBrowserSummary();
    const shouldPrintUrl = interaktif();
    const shouldOpen = !flags.has('--no-open') && !envInfo.headless;
    if (shouldPrintUrl || shouldOpen) {
      const setupUrl = app.getSetupUrl();
      if (shouldPrintUrl) {
        printSetupAccess({
          port: p,
          setupUrl,
          envInfo,
          tailscaleEnabled: wantTailscale,
          activeTailscale: ts,
        });
      }
      if (shouldOpen) openBrowser(setupUrl, envInfo, app.dir);
    }
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') {
      const diag = await diagnosePortInUse(port, { dataDir, want: { sikiBash: appOptions(flags).strictBash, tailscale: tsPref.mode === 'on' } });
      if (diag.exitCode === 0) {
        console.log(diag.message);
        if (interaktif()) {
          try {
            const ctl = await servis.requestControl(dataDir, 'bootstrap');
            if (ctl && ctl.ok) {
              printSetupAccess({
                port: ctl.port || port,
                setupUrl: ctl.setupUrl,
                envInfo,
                tailscaleEnabled: wantTailscale || Boolean(ctl.tailscale && ctl.tailscale.enabled),
                activeTailscale: ctl.tailscale,
              });
            }
          } catch { /* kontrol soketi farkli TUVAL_DATA veya eski surum olabilir */ }
        }
      } else {
        console.error(diag.message);
      }
      process.exitCode = diag.exitCode;
      return;
    }
    throw e;
  }
}

module.exports = {
  launcherFile, setupProject, disableProject, createDemoSession, diagnosePortInUse, helpText, appOptions, main };

if (require.main === module) {
  main().catch((e) => {
    console.error(e && e.message ? e.message : String(e));
    process.exitCode = 1;
  });
}
