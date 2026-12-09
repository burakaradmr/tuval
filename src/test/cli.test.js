'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setupProject, disableProject, createDemoSession, main } = require('../cli');
const { createApp } = require('../server');

test('tuval --help temiz yardim metni basar ve 0 ile cikar', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '../cli.js'), '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('tuval [start]'));
  assert.ok(r.stdout.includes('tuval init'));
  assert.ok(r.stdout.includes('tuval off'));
});

test('setupProject ve disableProject .tuval isaretini ve istege bagli --claude/--agy hooklarini yonetir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-proj-'));
  try {
    const res = setupProject(dir, { claude: true, agy: true });
    assert.ok(fs.existsSync(path.join(dir, '.tuval')));
    assert.ok(fs.existsSync(path.join(dir, '.claude/settings.json')));
    assert.ok(fs.existsSync(path.join(dir, '.agents/hooks.json')));
    assert.ok(res.configured.includes('marker'));
    assert.ok(res.configured.includes('claude-hooks'));
    assert.ok(res.configured.includes('agy'));

    const off = disableProject(dir);
    assert.equal(off.removed, true);
    assert.equal(fs.existsSync(path.join(dir, '.tuval')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createDemoSession ornek 5 parcali plan ve statik index.html olusturur', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-demo-data-'));
  const demoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-demo-proj-'));
  const app = createApp({ dataDir, maxWaitMs: 5000 });
  const port = await app.listen(0);
  try {
    const demo = await createDemoSession(app, port, demoDir);
    assert.equal(demo.sessionId, 'demo-studio');
    assert.ok(fs.existsSync(path.join(demoDir, 'index.html')));
    const st = await (await fetch(`http://127.0.0.1:${port}/api/sessions/demo-studio`, { headers: { 'x-tuval-token': app.token } })).json();
    assert.equal(st.phase, 'awaiting_approval');
    assert.equal(st.decisions.length, 5);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(demoDir, { recursive: true, force: true });
  }
});

async function runMain(argv, { cwd, env }) {
  const prevCwd = process.cwd();
  const prevExitCode = process.exitCode;
  const prevLog = console.log;
  const prevErr = console.error;
  const keys = ['TUVAL_DATA', 'TUVAL_PORT', 'TUVAL_TOKEN', 'TUVAL_URL', 'TUVAL_MAX_WAIT_MS'];
  const prevEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const out = [];
  const err = [];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  process.exitCode = undefined;
  for (const k of keys) {
    if (env && env[k] !== undefined) process.env[k] = String(env[k]);
    else delete process.env[k];
  }
  process.chdir(cwd);
  try {
    await main(argv);
    return { exitCode: process.exitCode ?? 0, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    process.chdir(prevCwd);
    console.log = prevLog;
    console.error = prevErr;
    process.exitCode = prevExitCode;
    for (const k of keys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }
}

test('tuval start EADDRINUSE: ayni TUVAL_DATA ile Tuval zaten calisiyorsa 0 ile bilgi verir ve .tuval kurar', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-eaddr-data-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-eaddr-proj-'));
  const app = createApp({ dataDir, maxWaitMs: 5000 });
  const port = await app.listen(0);
  try {
    const res = await runMain(['start', '--no-open'], {
      cwd: projDir,
      env: { TUVAL_DATA: dataDir, TUVAL_PORT: port },
    });
    assert.equal(res.exitCode, 0);
    assert.ok(fs.existsSync(path.join(projDir, '.tuval')));
    assert.ok(res.stdout.includes(`Tuval zaten calisiyor: http://127.0.0.1:${port}/ .`));
    assert.ok(res.stdout.includes('Tarayici baglantisi suresi dolduysa'));
    assert.ok(res.stdout.includes('yeni servis baslatilmadi'));
    assert.equal(res.stderr, '');
    assert.ok(!res.stdout.includes(app.token));
    assert.ok(!res.stderr.includes(app.token));
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('tuval start EADDRINUSE: baska TUVAL_DATA ile calisan Tuval da "calisiyor" sayilir, doctor onerilir; anahtar gonderilmez', async () => {
  // Anahtarsiz tani ayni/farkli TUVAL_DATA'yi ayiramaz (bilincli: port sahibine anahtar gitmez); kullanici doctor'a yonlendirilir.
  const srvDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-401-srv-'));
  const cliDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-401-cli-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-401-proj-'));
  const cliToken = 'cli-baska-gizli-token-9f3a1b2c';
  fs.writeFileSync(path.join(cliDataDir, 'token'), cliToken, 'utf8');
  const app = createApp({ dataDir: srvDataDir, maxWaitMs: 5000 });
  const port = await app.listen(0);
  try {
    const res = await runMain(['start', '--no-open'], {
      cwd: projDir,
      env: { TUVAL_DATA: cliDataDir, TUVAL_PORT: port },
    });
    assert.equal(res.exitCode, 0);
    assert.ok(fs.existsSync(path.join(projDir, '.tuval')));
    assert.ok(res.stdout.includes('Tuval zaten calisiyor'));
    assert.ok(res.stdout.includes('tuval doctor'));
    for (const t of [app.token, cliToken]) {
      assert.ok(!res.stdout.includes(t));
      assert.ok(!res.stderr.includes(t));
    }
  } finally {
    await app.close();
    fs.rmSync(srvDataDir, { recursive: true, force: true });
    fs.rmSync(cliDataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('tuval start EADDRINUSE: port baska uygulamadaysa TUVAL_PORT=7790 onerir ve 1 ile cikar', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-other-data-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-cli-other-proj-'));
  const cliToken = 'yabanci-test-gizli-token-4d8e2a';
  fs.writeFileSync(path.join(dataDir, 'token'), cliToken, 'utf8');
  const gelenAnahtarlar = [];
  const srv = http.createServer((req, res) => {
    gelenAnahtarlar.push(req.headers['x-tuval-token'] || '');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('merhaba');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const res = await runMain(['start', '--no-open'], {
      cwd: projDir,
      env: { TUVAL_DATA: dataDir, TUVAL_PORT: port },
    });
    assert.equal(res.exitCode, 1);
    assert.ok(res.stderr.includes(`Port ${port} baska bir uygulama tarafindan kullaniliyor; TUVAL_PORT=7790 tuval`));
    // Port sahibine ajan anahtari GITMEMELI (Codex denetimi): tani istegi anahtarsiz.
    assert.ok(gelenAnahtarlar.length >= 1, 'tani istegi yapilmali');
    assert.ok(gelenAnahtarlar.every((h) => h === ''), 'yabanci uygulama anahtar aldi: ' + JSON.stringify(gelenAnahtarlar));
    assert.ok(!res.stdout.includes(cliToken));
    assert.ok(!res.stderr.includes(cliToken));
  } finally {
    if (srv.closeAllConnections) srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
