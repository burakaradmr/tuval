'use strict';
// Linux, Headless & Remote Support — Birim, Entegrasyon ve Guvenlik Regresyon Testleri
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');

const ortam = require('../ortam');
const tarayici = require('../tarayici');
const uzak = require('../uzak');
const servis = require('../servis');
const { createApp } = require('../server');
const { needsNoSandbox, browserArgs } = require('../onizleme');
const { codexKur, pluginFiles, hookCommands } = require('../codex-kur');
const { install: installCodex } = require('../install-codex');
const { doctor } = require('../doctor');

function mkTmp(prefix = 'tuval-lhr-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1. Platform ve Headless Ortam Algilama
test('ortam: Linux SSH ve ekransiz (headless) ortam dogru algilanir; masaustu ortam korunur', () => {
  const sshHeadless = ortam.detectEnvironment({
    platform: 'linux',
    arch: 'x64',
    env: { SSH_CONNECTION: '203.0.113.9 51234 198.51.100.42 2222' },
    isTTY: true,
  });
  assert.equal(sshHeadless.headless, true);
  assert.equal(sshHeadless.isSsh, true);
  assert.equal(sshHeadless.hasDisplay, false);
  assert.deepEqual(sshHeadless.sshInfo, {
    clientIp: '203.0.113.9',
    clientPort: 51234,
    serverIp: '198.51.100.42',
    serverPort: 2222,
  });

  const linuxGui = ortam.detectEnvironment({
    platform: 'linux',
    arch: 'x64',
    env: { DISPLAY: ':0' },
    isTTY: true,
  });
  assert.equal(linuxGui.headless, false);
  assert.equal(linuxGui.hasDisplay, true);

  const winDesktop = ortam.detectEnvironment({
    platform: 'win32',
    arch: 'x64',
    env: {},
    isTTY: true,
  });
  assert.equal(winDesktop.headless, false);
  assert.equal(winDesktop.hasDisplay, true);
});

// 2. Tarayici Kesfi, Eksik Sistem Kutuphanesi Tespiti ve Sandbox Korumasi
test('tarayici: ldd eksik sistem kutuphanelerini ve onerilen paketleri tespit eder; sandbox ASLA otomatik kapatilmaz', () => {
  const sampleLdd = [
    '\tlinux-vdso.so.1 (0x00007fff12345000)',
    '\tlibnss3.so => not found',
    '\tlibgbm.so.1 => not found',
    '\tlibpthread.so.0 => /lib/x86_64-linux-gnu/libpthread.so.0 (0x00007f0000)',
  ].join('\n');
  const missing = tarayici.parseLddMissing(sampleLdd);
  assert.deepEqual(missing, ['libnss3.so', 'libgbm.so.1']);

  const tmp = mkTmp();
  try {
    const fakeBin = path.join(tmp, 'chrome');
    // Sahte ELF basligi (\x7fELF)
    fs.writeFileSync(fakeBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
    const libs = tarayici.checkMissingLibraries(fakeBin, {
      platform: 'linux',
      execFileSync: () => sampleLdd,
    });
    assert.equal(libs.checked, true);
    assert.deepEqual(libs.missing, ['libnss3.so', 'libgbm.so.1']);
    assert.ok(libs.packages.includes('libnss3'));
    assert.ok(libs.packages.includes('libgbm1'));

    // GUVENLIK KURALI: Normal kullanicida Chromium sandbox ASLA otomatik kapatilmaz!
    assert.equal(needsNoSandbox('linux', {}, 1003), false);
    const args = browserArgs('/tmp/prof');
    if (typeof process.getuid === 'function' && process.getuid() !== 0 && process.env.TUVAL_BROWSER_NO_SANDBOX !== '1') {
      assert.ok(!args.includes('--no-sandbox'), 'Chromium sandbox normal kullanicida otomatik kapatilmamali');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tarayici: AppArmor kisitli Linux ortaminda sistem tarayicisi kullanici onbellegine tercih edilir', () => {
  const tmp = mkTmp();
  try {
    const aaDir = path.join(tmp, 'apparmor.d');
    const binDir = path.join(tmp, 'bin');
    const pwDir = path.join(tmp, 'cache', 'ms-playwright', 'chromium-1255', 'chrome-linux64');
    fs.mkdirSync(aaDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pwDir, { recursive: true });

    const sysChrome = path.join(binDir, 'brave-browser');
    const pwChrome = path.join(pwDir, 'chrome');
    const elfHeader = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]);
    fs.writeFileSync(sysChrome, elfHeader);
    fs.writeFileSync(pwChrome, elfHeader);
    fs.writeFileSync(path.join(aaDir, 'brave'), `profile brave ${sysChrome} flags=(unconfined) { userns, }\n`);

    const st = tarayici.browserStatus({
      platform: 'linux',
      uid: 1003,
      env: { PATH: binDir, XDG_CACHE_HOME: path.join(tmp, 'cache') },
      home: tmp,
      browsersDir: path.join(tmp, 'browsers'),
      apparmorDir: aaDir,
      execFileSync: () => '\tlibc.so.6 => /lib/libc.so.6\n',
    });
    assert.equal(st.available, true);
    assert.equal(st.path, sysChrome);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 3. Tarayici Indirme Kaynak ve SHA-256 Butunluk Dogrulamasi (Guvenlik Kurali)
test('tarayici kurulumu: HTTP, yabanci alan adi, bozuk SHA-256 ve Zip-Slip arsivlerini reddeder', async () => {
  // HTTP reddedilir
  assert.throws(
    () => tarayici.verifyDownloadSource('http://storage.googleapis.com/chrome-for-testing-public/1.0/linux64/chrome-linux64.zip'),
    { code: 'UNTRUSTED_SOURCE' }
  );
  // Yabanci sunucu reddedilir
  assert.throws(
    () => tarayici.verifyDownloadSource('https://evil.example.com/chrome-for-testing-public/1.0/linux64/chrome-linux64.zip'),
    { code: 'UNTRUSTED_SOURCE' }
  );
  // Ust dizin / yol kacisi reddedilir
  assert.throws(
    () => tarayici.verifyDownloadSource('https://storage.googleapis.com/chrome-for-testing-public/../secret.zip'),
    { code: 'UNTRUSTED_SOURCE' }
  );
  // Zip-Slip girdileri reddedilir
  assert.throws(() => tarayici.validateZipEntries(['chrome-linux64/chrome', '../../etc/cron.d/pwn']), { code: 'UNSAFE_ARCHIVE_PATH' });
  assert.throws(() => tarayici.validateZipEntries(['/abs/path/file']), { code: 'UNSAFE_ARCHIVE_PATH' });

  // SHA-256 uyusmazliginda gecici dosya derhal silinmeli
  const tmp = mkTmp();
  try {
    const destZip = path.join(tmp, 'bad.zip');
    const payload = Buffer.from('sahte-icerik');
    const wrongSha = '0'.repeat(64);
    await assert.rejects(
      () => tarayici.downloadAndVerify(
        'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux64/chrome-linux64.zip',
        wrongSha,
        destZip,
        {
          expectedSize: payload.length,
          fetch: async () => ({ ok: true, status: 200, body: Readable.from([payload]) }),
        }
      ),
      { code: 'INTEGRITY_MISMATCH' }
    );
    assert.equal(fs.existsSync(destZip), false, 'bozuk SHA-256 sonrasi dosya diskte kalmamali');

    // Yonlendirme (302) baska alan adina giderse reddedilmeli
    await assert.rejects(
      () => tarayici.downloadAndVerify(
        'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux64/chrome-linux64.zip',
        wrongSha,
        destZip,
        {
          fetch: async () => ({
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://attacker.invalid/chrome-linux64.zip']]),
          }),
        }
      ),
      { code: 'UNTRUSTED_SOURCE' }
    );

    // Dogru kaynak + dogru SHA-256 ile kurulum basarili olmali
    const goodBytes = Buffer.from('verified-archive-bytes');
    const goodSha = crypto.createHash('sha256').update(goodBytes).digest('hex');
    const customPolicy = {
      version: '158.0.8127.107',
      allowedHost: 'storage.googleapis.com',
      allowedPathPrefix: '/chrome-for-testing-public/',
      maxBytes: 1024 * 1024,
      artifacts: {
        'linux-x64': {
          platformDir: 'chrome-linux64',
          relExe: 'chrome-linux64/chrome',
          url: 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux64/chrome-linux64.zip',
          sha256: goodSha,
          size: goodBytes.length,
        },
      },
    };
    const installed = await tarayici.installBrowser({
      platform: 'linux',
      arch: 'x64',
      browsersDir: path.join(tmp, 'browsers'),
      policy: customPolicy,
      fetch: async () => ({ ok: true, status: 200, body: Readable.from([goodBytes]) }),
      extract: (_zip, unpackDir) => {
        const d = path.join(unpackDir, 'chrome-linux64');
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'chrome'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]));
      },
      execFileSync: () => '\tlibc.so.6 => /lib/libc.so.6\n',
    });
    assert.equal(installed.sha256, goodSha);
    assert.ok(fs.existsSync(installed.executablePath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 4. Tarayici Yoksa Otomatik Temel Taslak Moduna Gecis
test('server: tarayici yokken /api/state browser.available=false ve mode=draft doner; NO_BROWSER hatasi isaretlenir', async (t) => {
  const dir = mkTmp();
  const app = createApp({
    dataDir: dir,
    token: 'TEST-agent',
    uiToken: 'TEST-ui',
    browserOpts: { env: { TUVAL_BROWSER: path.join(dir, 'olmayan-chrome') } },
    previewCapture: async () => { throw Object.assign(new Error('Tarayici bulunamadi (Edge/Chrome).'), { code: 'NO_BROWSER' }); },
  });
  const port = await app.listen(0);
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  await fetch(`${base}/api/plan`, {
    method: 'POST',
    headers: { 'x-tuval-token': 'TEST-agent', 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-nobrowser',
      summary: 'Taslak testi',
      items: [{ id: 'hero', kind: 'component', shape: 'heading', title: 'Baslik', text: 'Merhaba', files: ['index.html'] }],
      prototype: { pages: [{ id: 'ana', title: 'Ana', html: '<h1 data-tuval="hero">Merhaba</h1>' }] },
    }),
  });

  // Prototip yakalamayi tetikle -> NO_BROWSER hatasi yakalanmali
  await fetch(`${base}/api/sessions/s-nobrowser/prototype?vp=1440x900`, {
    headers: { 'x-tuval-token': 'TEST-ui' },
  });
  await new Promise((r) => setTimeout(r, 80));

  const protoRes = await (await fetch(`${base}/api/sessions/s-nobrowser/prototype?vp=1440x900`, {
    headers: { 'x-tuval-token': 'TEST-ui' },
  })).json();
  assert.equal(protoRes.errorCode, 'NO_BROWSER');

  const stateRes = await (await fetch(`${base}/api/state`, {
    headers: { 'x-tuval-token': 'TEST-ui' },
  })).json();
  assert.equal(stateRes.browser.available, false);
  assert.equal(stateRes.browser.mode, 'draft');
});

// 5. Detached Daemon, SIGHUP Bagisikligi ve Bootstrap Anahtarinin Log/Diske Yazilmamasi (Guvenlik Regresyonu)
test('servis: detached daemon SIGHUP ile kapanmaz ve bootstrap anahtari loglara veya diske ASLA yazilmaz', async (t) => {
  const dataDir = mkTmp('tuval-daemon-');
  // Rastgele bos port sec
  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const port = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));

  t.after(async () => {
    await servis.stopDaemon({ dataDir });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const started = await servis.startDaemon({ dataDir, port });
  assert.equal(started.backend, 'daemon');
  assert.equal(started.port, port);
  assert.ok(started.pid > 0);

  // Terminal kapanisini taklit et: SIGHUP gonder -> servis yasamaya devam etmeli!
  if (process.platform !== 'win32') {
    process.kill(started.pid, 'SIGHUP');
    await new Promise((r) => setTimeout(r, 200));
  }

  const st = await servis.requestControl(dataDir, 'status');
  assert.equal(st.ok, true);
  assert.equal(st.pid, started.pid);

  // IPC uzerinden bellek ici bootstrap baglantisi uret
  const boot = await servis.requestControl(dataDir, 'bootstrap');
  assert.equal(boot.ok, true);
  const key = new URL(boot.setupUrl).searchParams.get('key');
  assert.ok(key && key.length >= 32);

  // GUVENLIK KURALI: dataDir altindaki HICBIR dosyada (daemon.log, model.json, events.jsonl, tuval.pid) bootstrap key olmamali!
  for (const name of fs.readdirSync(dataDir)) {
    const p = path.join(dataDir, name);
    try {
      if (!fs.lstatSync(p).isFile()) continue;
      const content = fs.readFileSync(p, 'utf8');
      assert.ok(!content.includes(key), `Bootstrap anahtari diske sizdi: ${name}`);
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
    }
  }
  // daemon.log icinde ajan token degeri de olmamali
  const agentToken = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  const logRaw = fs.existsSync(started.logFile) ? fs.readFileSync(started.logFile, 'utf8') : '';
  assert.ok(!logRaw.includes(agentToken), 'Ajan token degeri daemon.log dosyasina sizmamali');

  // systemd unit dosyasi da sir icermemeli
  const unitText = servis.buildSystemdUnit({ port, dataDir, tailscale: false });
  assert.ok(!unitText.includes(key));
  assert.ok(!unitText.includes(agentToken));
  assert.doesNotMatch(unitText, /TUVAL_TOKEN/);

  // Bootstrap baglantisi gercekten tek kullanimlik calismali
  const bRes = await fetch(boot.setupUrl, { redirect: 'manual' });
  assert.equal(bRes.status, 200);
  const bRes2 = await fetch(boot.setupUrl, { redirect: 'manual' });
  assert.equal(bRes2.status, 403);

  const stopped = await servis.stopDaemon({ dataDir });
  assert.equal(stopped.stopped, true);
});

// 6. Guvenli SSH & Istege Bagli Tailscale Erisimi (Varsayilan Kapali, 0.0.0.0 Yasak)
test('uzak erisim: 0.0.0.0 dinlemesi engellenir; Tailscale varsayilan olarak KAPALIDIR, yalniz opt-in ile acilir', async (t) => {
  const dir1 = mkTmp();
  const appDefault = createApp({ dataDir: dir1, token: 'T1' });
  t.after(async () => {
    await appDefault.close();
    fs.rmSync(dir1, { recursive: true, force: true });
  });

  // 0.0.0.0 ve :: reddedilmeli
  await assert.rejects(() => appDefault.listen(0, '0.0.0.0'), /0\.0\.0\.0/);
  await assert.rejects(() => appDefault.listen(0, '::'), /0\.0\.0\.0|::/);

  const p1 = await appDefault.listen(0, '127.0.0.1');
  assert.equal(appDefault.tailscaleInfo().enabled, false);

  // Varsayilan modda Tailscale IP veya MagicDNS Host basligi 403 ile reddedilmeli
  for (const host of [`100.101.102.103:${p1}`, `node.tailnet.ts.net:${p1}`]) {
    const code = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${p1}/`, { headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(code, 403, `Varsayilan modda ${host} reddedilmeli`);
  }

  // Opt-in Tailscale modu: yalniz tanimli 100.64.0.0/10 IP ve MagicDNS kabul edilir, yabanci Host reddedilir
  const dir2 = mkTmp();
  const appTs = createApp({
    dataDir: dir2,
    token: 'T2',
    tailscale: { ip: '100.101.102.103', magicDns: 'node1.example-tailnet.ts.net', bindIp: '127.0.0.1' },
  });
  t.after(async () => {
    await appTs.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  });
  const p2 = await appTs.listen(0, '127.0.0.1');
  assert.equal(appTs.tailscaleInfo().enabled, true);

  const setup = appTs.getSetupUrl();
  const links = uzak.buildRemoteAccessLinks({
    port: p2,
    setupUrl: setup,
    env: { SSH_CONNECTION: '1.2.3.4 55555 203.0.113.10 2222', USER: 'kullanici' },
    tailscaleEnabled: true,
    tailscaleInfo: { available: true, ip: '100.101.102.103', magicDns: 'node1.example-tailnet.ts.net' },
  });
  assert.equal(links.sshCommand, `ssh -p 2222 -N -L ${p2}:127.0.0.1:${p2} kullanici@203.0.113.10`);
  assert.match(links.tailscaleDnsUrl, new RegExp(`^http://node1\\.example-tailnet\\.ts\\.net:${p2}/bootstrap\\?key=`));

  // MagicDNS Host basligi ile bootstrap oturum acma ve CSRF korumali API erisimi
  const tsHost = `node1.example-tailnet.ts.net:${p2}`;
  const bootPath = new URL(links.tailscaleDnsUrl).pathname + new URL(links.tailscaleDnsUrl).search;
  const bootResp = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${p2}${bootPath}`, { headers: { host: tsHost } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => { b += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: b }));
    }).on('error', reject);
  });
  assert.equal(bootResp.statusCode, 200);
  const uiKey = JSON.parse(bootResp.body.match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]);

  const stateCode = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${p2}/api/state`, { headers: { host: tsHost, 'x-tuval-ui': uiKey } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(stateCode, 200);

  // Yabanci Host basligi Tailscale acikken de reddedilmeli
  const evilCode = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${p2}/api/state`, { headers: { host: `evil.example:${p2}`, 'x-tuval-ui': uiKey } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(evilCode, 403);
});

// 7. Codex Kurulum ve apply_patch Kapsam Regresyonlari
test('codex: kopyalanan eklenti prototip.js dahil eksiksiz calisir, PreToolUse cikis-2 sarmalayicisi uretir ve apply_patch kapsamini denetler', async (t) => {
  const files = pluginFiles();
  assert.ok(files.includes('prototip.js'), 'prototip.js dinamik require grafiginden bulunmali');

  const cmds = hookCommands(true, '/usr/bin/node');
  assert.match(cmds.command, /exit 2/);
  assert.match(cmds.commandWindows, /exit 2/);

  const tmpCodex = mkTmp('tuval-codex-');
  const tmpProj = mkTmp('tuval-codex-proj-');
  const dataDir = mkTmp('tuval-codex-data-');
  const app = createApp({ dataDir, token: 'CODEX-agent', uiToken: 'CODEX-ui' });
  const port = await app.listen(0);

  t.after(async () => {
    await app.close();
    fs.rmSync(tmpCodex, { recursive: true, force: true });
    fs.rmSync(tmpProj, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  codexKur({
    codexHome: tmpCodex,
    run: (args) => (args[1] === 'marketplace' && args[2] === 'list' ? { marketplaces: [] } : { version: '0.1.0', installedPath: tmpCodex }),
  });

  // Proje yerel install-codex de var olan src/hook.js'e isaret etmeli
  const projInstall = installCodex(tmpProj);
  const projHooksRaw = fs.readFileSync(projInstall.hooksFile, 'utf8');
  assert.doesNotMatch(projHooksRaw, /codex-hook\.js/);
  assert.match(projHooksRaw, /hook\.js/);

  // Kopyalanan hook.js gercek surecte prototip hatasi vermeden calismali ve apply_patch kapsamini zorlamali
  fs.writeFileSync(path.join(tmpProj, '.tuval'), '1\n');
  const copiedHook = path.join(tmpCodex, 'tuval-marketplace', 'plugins', 'tuval', 'src', 'hook.js');
  const baseUrl = `http://127.0.0.1:${port}`;
  const hookEnv = { ...process.env, TUVAL_URL: baseUrl, TUVAL_DATA: dataDir, TUVAL_TOKEN: 'CODEX-agent' };

  await fetch(`${baseUrl}/api/plan`, {
    method: 'POST',
    headers: { 'x-tuval-token': 'CODEX-agent', 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 'codex-s1',
      cwd: tmpProj,
      items: [{ id: 'i1', title: 'Sayfa', text: 'Yalniz index.html', files: ['index.html'] }],
    }),
  });
  await fetch(`${baseUrl}/api/sessions/codex-s1/approve`, {
    method: 'POST',
    headers: { 'x-tuval-token': 'CODEX-ui', 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: 1 }),
  });
  await fetch(`${baseUrl}/api/wait`, {
    method: 'POST',
    headers: { 'x-tuval-token': 'CODEX-agent', 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 'codex-s1', wait_ms: 500 }),
  });

  const runPatch = (patchText) => new Promise((resolve) => {
    const child = spawn(process.execPath, [copiedHook, '--codex'], {
      cwd: tmpProj,
      env: hookEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'codex-s1',
      cwd: tmpProj,
      tool_name: 'apply_patch',
      tool_input: { input: patchText },
    }));
  });

  const okPatch = await runPatch('*** Begin Patch\n*** Add File: index.html\n+<h1>OK</h1>\n*** End Patch');
  assert.equal(okPatch.status, 0, okPatch.stderr);
  assert.equal(okPatch.stdout.trim(), '');

  const outPatch = await runPatch('*** Begin Patch\n*** Add File: gizli.txt\n+x\n*** End Patch');
  assert.equal(outPatch.status, 0);
  assert.equal(JSON.parse(outPatch.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');
});

// 8. Kapsamli Doctor Kontrolleri
test('doctor: ortam, tarayici, uzak-erisim ve AGY MCP eksiklerini dogru raporlar', async () => {
  const root = mkTmp();
  const dataDir = mkTmp();
  const home = mkTmp();
  try {
    fs.writeFileSync(path.join(dataDir, 'token'), 'GIZLI-DOCTOR-TOKEN-8888');
    fs.writeFileSync(path.join(root, '.tuval'), '1\n');
    fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify({
      'tuval-gate': {
        enabled: true,
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `"${process.execPath}" "${path.resolve(__dirname, '../agy-hook.js')}"` }] }],
      },
    }));

    const res = await doctor({
      root,
      dataDir,
      home,
      baseUrl: 'http://127.0.0.1:1',
      platform: 'linux',
      arch: 'x64',
      env: { SSH_CONNECTION: '1.1.1.1 1234 2.2.2.2 22' },
      browsersDir: path.join(home, 'bos-browsers'),
      execFileSync: () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); },
    });

    const ids = new Map(res.kontroller.map((k) => [k.id, k]));
    assert.equal(ids.get('ortam').durum, 'ok');
    assert.match(ids.get('ortam').mesaj, /headless/);
    assert.equal(ids.get('antigravity').durum, 'ok');
    assert.equal(ids.get('antigravity-mcp').durum, 'uyari');
    assert.ok(!JSON.stringify(res).includes('GIZLI-DOCTOR-TOKEN-8888'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 9. Gercek Tarayicida UI Testi: Sunucuda Tarayici Yokken Prototipli Planda Otomatik Temel Taslak Moduna Gecis
const discoveredUiBrowser = tarayici.browserPath();
test('ui (gercek tarayici): sunucuda tarayici yokken prototipli plan bile otomatik olarak temel taslak (wire-canvas) modunda acilir', { skip: !discoveredUiBrowser && 'UI testi icin tarayici yok' }, async (t) => {
  const scratch = mkTmp('tuval-ui-draft-fb-');
  const app = createApp({
    dataDir: path.join(scratch, 'data'),
    token: 'TEST-agent',
    uiToken: 'TEST-ui',
    previewCapture: async () => { throw Object.assign(new Error('Tarayici bulunamadi (Edge/Chrome).'), { code: 'NO_BROWSER' }); },
  });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;

  await fetch(`${base}/api/plan`, {
    method: 'POST',
    headers: { 'x-tuval-token': 'TEST-agent', 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-draft-fallback',
      summary: 'Taslak yedek modu testi',
      items: [
        { id: 'ekran', kind: 'screen', shape: 'screen', title: 'Ana Ekran', text: 'Ana ekran gorunur.', files: ['index.html'] },
        { id: 'baslik', kind: 'component', parent: 'ekran', shape: 'heading', sample: 'Merhaba VPS', title: 'Ana Baslik', text: 'Baslik gorunur.', files: ['index.html'] },
      ],
      prototype: { pages: [{ id: 'ana-sayfa', title: 'Ana Sayfa', html: '<h1 data-tuval="baslik">Merhaba VPS</h1>' }] },
    }),
  });
  // Sunucuda NO_BROWSER durumunu olustur
  await fetch(`${base}/api/sessions/s-draft-fallback/prototype?vp=1440x900`, { headers: { 'x-tuval-token': 'TEST-ui' } });
  await new Promise((r) => setTimeout(r, 80));

  const userData = path.join(scratch, 'browser-prof');
  const chrome = spawn(discoveredUiBrowser, browserArgs(userData, { cdp: 'port' }), {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });

  let ws;
  t.after(async () => {
    try { ws && ws.close(); } catch { /* yok */ }
    try { chrome.kill(); } catch { /* yok */ }
    if (process.platform !== 'win32') { try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* yok */ } }
    await app.close();
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  let debugPort;
  for (let i = 0; i < 100 && !debugPort; i++) {
    try { debugPort = fs.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch { await new Promise((r) => setTimeout(r, 80)); }
  }
  assert.ok(debugPort, 'DevToolsActivePort acilmali');

  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', no, { once: true }); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.no(new Error(m.error.message)) : p.ok(m.result);
    }
  });
  const send = (method, params = {}) => new Promise((ok, no) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); no(new Error('CDP timeout: ' + method)); }, 8000);
    pending.set(id, { ok: (r) => { clearTimeout(timer); ok(r); }, no: (err) => { clearTimeout(timer); no(err); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return r && r.result ? r.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: app.getSetupUrl() });

  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    const cur = await evalJs(`typeof state !== 'undefined' && !!state && state.sessions.length === 1 && view === 'draft' && !$('wire-canvas').hidden && $('design-view').hidden`);
    if (cur === true) { ready = true; break; }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(ready, true, 'Tarayici yokken prototipli plan bile otomatik olarak draft (wire-canvas) modunda acilmali');
  const notice = await evalJs(`$('draft-notice').textContent`);
  assert.match(notice, /Temel taslak modu/);
});
