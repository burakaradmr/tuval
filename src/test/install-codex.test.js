'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { install } = require('../install-codex');

const sandboxes = [];
test.after(() => { for (const dir of sandboxes) fs.rmSync(dir, { recursive: true, force: true }); });

// install() yalniz verilen proje klasorune yazar (.codex/); global ayara dokunmaz.
function sandbox(name = 'proje') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-install-codex-'));
  sandboxes.push(base);
  const project = path.join(base, name);
  fs.mkdirSync(project, { recursive: true });
  return { base, project, codex: path.join(project, '.codex') };
}

// install-codex.js ile ayni yorumlayici: TOML'u Python tomllib ile ayristirip JSON olarak dondurur.
function parseToml(source) {
  const script = 'import json, sys, tomllib\nprint(json.dumps(tomllib.loads(sys.stdin.buffer.read().decode("utf-8"))))';
  const candidates = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
  for (const [exe, ...args] of candidates) {
    const r = spawnSync(exe, [...args, '-I', '-c', script], { input: source, encoding: 'utf8', windowsHide: true });
    if (r.error?.code === 'ENOENT') continue;
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  throw new Error('Python 3.11+ gerekli');
}

const count = (text, needle) => text.split(needle).length - 1;

test('temiz projede config.toml ve hooks.json uretilir, kilit dosyasi kalmaz', () => {
  const { project, codex } = sandbox();
  const { configFile, hooksFile } = install(project);
  assert.equal(configFile, path.join(fs.realpathSync(project), '.codex', 'config.toml'));
  const server = parseToml(fs.readFileSync(configFile, 'utf8')).mcp_servers.tuval;
  assert.equal(server.command, process.execPath);
  assert.equal(server.cwd, fs.realpathSync(project));
  assert.deepEqual(server.env_vars, ['TUVAL_URL', 'TUVAL_DATA', 'TUVAL_TOKEN']);
  const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreToolUse', 'Stop', 'UserPromptSubmit']);
  assert.equal(hooks.PreToolUse[0].hooks[0].timeout, 300);
  assert.deepEqual(fs.readdirSync(codex).sort(), ['config.toml', 'hooks.json']);
});

test('TOML birlestirme: kullanicinin tablolari, yorumlari ve ust duzey model satiri korunur, Tuval bolumu bir kez eklenir', () => {
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const original = [
    '# Benim ayarlarim - dokunma',
    'model = "gpt-5"   # ust duzey model',
    '',
    '[features]',
    'hooks = true',
    '',
    '[mcp_servers.baska]',
    'command = "npx"',
    'args = ["-y", "baska-sunucu"]  # satir ici yorum',
    '',
  ].join('\n');
  const configFile = path.join(codex, 'config.toml');
  fs.writeFileSync(configFile, original);

  install(project);
  const first = fs.readFileSync(configFile, 'utf8');
  assert.ok(first.startsWith(original), 'mevcut icerik birebir baslangicta kalmali');
  assert.equal(count(first, '[mcp_servers.tuval]'), 1);
  const parsed = parseToml(first);
  assert.equal(parsed.model, 'gpt-5');
  assert.deepEqual(parsed.mcp_servers.baska.args, ['-y', 'baska-sunucu']);
  assert.equal(parsed.mcp_servers.tuval.tool_timeout_sec, 120);
  assert.equal(parsed.features.hooks, true);

  const hooksAfterFirst = fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8');
  install(project);
  assert.equal(fs.readFileSync(configFile, 'utf8'), first, 'ikinci kurulum config.toml icerigini degistirmemeli');
  assert.equal(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'), hooksAfterFirst);
  assert.equal(count(fs.readFileSync(configFile, 'utf8'), '[mcp_servers.tuval]'), 1);
});

test('idempotans: temiz projede iki kurulum birebir ayni dosyalari birakir, hook tekrarlanmaz', () => {
  const { project, codex } = sandbox();
  install(project);
  const snap = () => ['config.toml', 'hooks.json'].map(f => fs.readFileSync(path.join(codex, f), 'utf8'));
  const before = snap();
  install(project);
  assert.deepEqual(snap(), before);
  const hooks = JSON.parse(before[1]).hooks;
  for (const groups of Object.values(hooks)) assert.equal(groups.length, 1);
});

test('hooks.json birlestirme: kullanicinin kendi hook grubu korunur, BOM kabul edilir', () => {
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const mine = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'echo benim', timeout: 5 }] };
  fs.writeFileSync(path.join(codex, 'hooks.json'), '﻿' + JSON.stringify({ hooks: { PreToolUse: [mine] }, baska: 1 }));
  install(project);
  const data = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'));
  assert.equal(data.baska, 1);
  assert.deepEqual(data.hooks.PreToolUse[0], mine);
  assert.equal(data.hooks.PreToolUse.length, 2);
  assert.match(data.hooks.PreToolUse[1].hooks[0].command, /[\\/]hook\.js' --codex/);
});

test('catisan veya bozuk mevcut ayarlar acik hatayla reddedilir ve dosyalar degismez', () => {
  const cases = [
    ['[mcp_servers.tuval]\ncommand = "baska"\nargs = []\n', /conflicts/],
    ['[features]\nhooks = false\n', /disables features\.hooks/],
  ];
  for (const [toml, pattern] of cases) {
    const { project, codex } = sandbox();
    fs.mkdirSync(codex);
    fs.writeFileSync(path.join(codex, 'config.toml'), toml);
    assert.throws(() => install(project), pattern);
    assert.equal(fs.readFileSync(path.join(codex, 'config.toml'), 'utf8'), toml);
    assert.equal(fs.existsSync(path.join(codex, 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(codex, '.tuval-install.lock')), false, 'hatadan sonra kilit serbest kalmali');
  }
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  fs.writeFileSync(path.join(codex, 'hooks.json'), '{ bozuk json');
  assert.throws(() => install(project));
  assert.equal(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'), '{ bozuk json');
});

test('kurulum kilidi: mevcut kilit dosyasi ikinci kurulumu EEXIST ile engeller ve kilidi silmez', () => {
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  fs.writeFileSync(lock, '');
  assert.throws(() => install(project), { code: 'EEXIST' });
  assert.equal(fs.existsSync(lock), true, 'baska kurulumun kilidi silinmemeli');
  assert.equal(fs.existsSync(path.join(codex, 'config.toml')), false, 'kilit varken hicbir sey yazilmamali');
  fs.unlinkSync(lock);
  install(project);
  assert.equal(fs.existsSync(path.join(codex, 'config.toml')), true);
});

test('kurulum kilidi: es zamanli iki process karsilikli dislanir (en az biri basarir, ikisi birden bozmaz)', () => {
  const { project, codex } = sandbox();
  const code = `try { require(${JSON.stringify(path.join(__dirname, '../install-codex'))}).install(${JSON.stringify(project)}); console.log('OK'); }
    catch (e) { console.log(e.code === 'EEXIST' ? 'LOCKED' : 'ERR ' + e.message); }`;
  const run = () => new Promise(resolve => {
    const p = require('node:child_process').spawn(process.execPath, ['-e', code]);
    let out = ''; p.stdout.on('data', d => { out += d; }); p.on('close', () => resolve(out.trim()));
  });
  return Promise.all([run(), run()]).then(results => {
    assert.ok(results.includes('OK'), 'sonuclar: ' + results);
    for (const r of results) assert.ok(r === 'OK' || r === 'LOCKED', 'beklenmeyen: ' + r);
    const config = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
    assert.equal(count(config, '[mcp_servers.tuval]'), 1);
    assert.equal(fs.existsSync(path.join(codex, '.tuval-install.lock')), false);
  });
});

test('eski (stale) kilit: 10 dakikadan eski ya da sahibi olmeyen kilit temizlenir, canli surecin kilidi korunur', () => {
  // Regresyon: install-codex.js eskiden yalniz openSync(lock,'wx') kullaniyordu; cokmus kurulumun
  // kilidi kalinca her kurulum kalici olarak EEXIST ile dusuyordu.
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  // 1) Sahipsiz, 1 gunluk kilit.
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(lock, old, old);
  install(project);
  assert.equal(fs.existsSync(path.join(codex, 'config.toml')), true);
  assert.equal(fs.existsSync(lock), false);
  // 2) Taze ama sahibi olmus surec (cikmis bir node sureci).
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lock, dead.stdout.trim());
  install(project);
  assert.equal(fs.existsSync(lock), false);
  // 3) Taze ve canli surecin kilidi korunur.
  fs.writeFileSync(lock, String(process.pid));
  assert.throws(() => install(project), (e) => e.code === 'EEXIST');
  assert.equal(fs.existsSync(lock), true);
  // 4) Canli surecin kilidi 10 dakikadan eski olsa da korunur (uzun suren kurulum). Yas, sistem
  //    acilisindan sonrasina sinirlanir: acilistan once yazilmis kilit bilerek bayat sayilir.
  const liveAge = Math.max(0, Math.min(11 * 60 * 1000, require('node:os').uptime() * 1000 - 60 * 1000));
  const liveOld = new Date(Date.now() - liveAge);
  fs.utimesSync(lock, liveOld, liveOld);
  assert.throws(() => install(project), (e) => e.code === 'EEXIST');
  assert.equal(fs.existsSync(lock), true);
  fs.unlinkSync(lock);
});

test('kilit: 10 dakikayi asan ama CANLI baska bir surecin kilidi kaybolmaz; surec olunce kilit temizlenir', async () => {
  // Ayri, uzun yasayan bir surec kilit sahibi gibi davranir (bu testin kendi PID'i degil).
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  const { spawn } = require('node:child_process');
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    assert.ok(Number.isInteger(owner.pid));
    fs.writeFileSync(lock, String(owner.pid));
    // 11 dakika once; makine 12 dakikadan kisa suredir aciksa acilis sinirinin icinde kal.
    const old = new Date(Date.now() - Math.min(11 * 60 * 1000, require('node:os').uptime() * 1000 - 60 * 1000));
    fs.utimesSync(lock, old, old);
    assert.throws(() => install(project), (e) => e.code === 'EEXIST', 'canli sahibin kilidi yasina ragmen korunmali');
    assert.equal(fs.readFileSync(lock, 'utf8'), String(owner.pid), 'kilit dosyasi degismemeli');
    assert.equal(fs.existsSync(path.join(codex, 'config.toml')), false, 'kurulum yazmamali');
  } finally {
    // Yalniz bu testin baslattigi, PID'i bilinen sureci kapat.
    owner.kill();
    await new Promise((ok) => (owner.exitCode !== null || owner.signalCode !== null) ? ok() : owner.once('exit', ok));
  }
  // Sahip oldu: ayni 11 dakikalik kilit artik temizlenir ve kurulum tamamlanir.
  install(project);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(path.join(codex, 'config.toml')), true);
});

test('kilit yarisi: eski kilit kontrolu ile sahiplenme arasinda baska surec taze kilit yazarsa o kilit silinmez', () => {
  // Codex denetimi: A ve B ayni olu PID'i gorur; A temizleyip kendi kilidini yazar; B eskiden
  // unlinkSync ile A'nin TAZE kilidini siliyordu. Araya giren sureci beforeClaim ile simule ediyoruz.
  const { acquireLock } = require('../install-codex');
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(lock, dead);
  const freshOwner = String(process.pid); // "A": canli surec, kilidi yeni aldi
  assert.throws(() => acquireLock(lock, { beforeClaim: () => { fs.unlinkSync(lock); fs.writeFileSync(lock, freshOwner); } }), (e) => e.code === 'EEXIST');
  assert.equal(fs.readFileSync(lock, 'utf8'), freshOwner, 'A sureci taze kilidi yerinde kalmali');
  assert.deepEqual(fs.readdirSync(codex).filter((f) => f.endsWith('.stale') || f.endsWith('.break')), [], 'gecici kirma dosyasi kalmamali');
  fs.unlinkSync(lock);
  // Yarissiz durumda ayni olu kilit temizlenir ve kilit alinir.
  fs.writeFileSync(lock, dead);
  const fd = acquireLock(lock);
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  fs.unlinkSync(lock);
  assert.ok(project);
});

test('kilit: canli sahibin kilidi ne kadar eski olursa olsun korunur; hata mesaji silinecek dosyayi soyler', () => {
  // DeepSeek denetimi: acilis zamani sezgisi saat sicramasinda canli kilidi bayat sayiyordu; kaldirildi.
  const { project, codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  fs.writeFileSync(lock, String(process.pid));
  const veryOld = new Date(Date.now() - 30 * 24 * 3600 * 1000); // 30 gun (acilistan da eski)
  fs.utimesSync(lock, veryOld, veryOld);
  assert.throws(() => install(project), (e) => e.code === 'EEXIST' && e.message.includes(lock) && e.message.includes('PID ' + process.pid));
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  fs.unlinkSync(lock);
});

test('kilit kirma: canli (askida olabilir) kiricinin .break kilidi yasindan bagimsiz korunur; sahibi olmus .break temizlenir', () => {
  const { acquireLock } = require('../install-codex');
  const { codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  const brk = lock + '.break';
  const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim();
  const dead = deadPid();
  fs.writeFileSync(lock, dead);
  // Canli kirici (bu surec), 1 saattir askida gibi: korunmali.
  fs.writeFileSync(brk, String(process.pid));
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(brk, old, old);
  assert.throws(() => acquireLock(lock), (e) => e.code === 'EEXIST' && e.message.includes(brk));
  assert.equal(fs.readFileSync(lock, 'utf8'), dead, 'kirici askidayken eski kilit yerinde');
  assert.equal(fs.readFileSync(brk, 'utf8'), String(process.pid), 'canli kiricinin .break kilidi silinmedi');
  // Kirici oldu: .break temizlenir, sonraki deneme eski kilidi kirar.
  fs.writeFileSync(brk, deadPid());
  assert.throws(() => acquireLock(lock), (e) => e.code === 'EEXIST');
  assert.equal(fs.existsSync(brk), false);
  const fd = acquireLock(lock);
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  fs.unlinkSync(lock);
});

test('kilit: kurulum biterken kilit baska surece gecmisse onu silmez', () => {
  const { acquireLock } = require('../install-codex');
  const { codex } = sandbox();
  fs.mkdirSync(codex);
  const lock = path.join(codex, '.tuval-install.lock');
  const fd = acquireLock(lock);
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  fs.unlinkSync(lock);
});

test('bosluklu ve Turkce karakterli proje yolu: TOML geri ayristirildiginda cwd orijinal yola esit', () => {
  const { project } = sandbox('Tuval Proje Klasörü');
  const { configFile, hooksFile } = install(project);
  const real = fs.realpathSync(project);
  const server = parseToml(fs.readFileSync(configFile, 'utf8')).mcp_servers.tuval;
  assert.equal(server.cwd, real);
  assert.equal(path.basename(server.cwd), 'Tuval Proje Klasörü');
  assert.equal(server.args[0], path.join(__dirname, '..', 'mcp.js'));
  // Ayni yol mevcut kullanici TOML'u uzerine birlestirildiginde de korunur.
  fs.writeFileSync(configFile, '# yorum\nmodel = "x"\n');
  install(project);
  assert.equal(parseToml(fs.readFileSync(configFile, 'utf8')).mcp_servers.tuval.cwd, real);
  assert.ok(fs.existsSync(hooksFile));
});

test('ozel karakterli yol (tirnak/ters egik cizgi/#/[) TOML dizgesinde dogru kacislanir ve geri esit cikar', () => {
  // Windows dosya adinda " ve \ kullanilamaz; orada ' # [ ] = kullanilir, POSIX'te " ve \ da denenir.
  const name = process.platform === 'win32' ? "o'zel #1 [x] = y" : 'oz"el \\ #1 [x] = y';
  const { project } = sandbox(name);
  const { configFile } = install(project);
  const text = fs.readFileSync(configFile, 'utf8');
  assert.equal(parseToml(text).mcp_servers.tuval.cwd, fs.realpathSync(project));
  fs.writeFileSync(configFile, '[baska]\nx = 1\n');
  install(project); // python tomllib ile dogrulanan birlestirme yolu
  assert.equal(parseToml(fs.readFileSync(configFile, 'utf8')).mcp_servers.tuval.cwd, fs.realpathSync(project));
});

test('Windows ters egik cizgili yollar: command, args ve cwd TOML icinde cift ters egik cizgiyle kacislanir', { skip: process.platform !== 'win32' && 'yalniz Windows yol bicimi' }, () => {
  const { project } = sandbox('Tuval Proje Klasörü');
  const { configFile } = install(project);
  const text = fs.readFileSync(configFile, 'utf8');
  assert.match(text, /^cwd = ".*\\\\.*"$/m, 'ham metinde \\\\ olmali');
  const server = parseToml(text).mcp_servers.tuval;
  assert.ok(server.cwd.includes('\\') && server.command.includes('\\'));
  assert.equal(server.cwd, fs.realpathSync(project));
  assert.equal(server.command, process.execPath);
});

test('hook komutu var olan src/hook.js --codex yolunu icerir; PreToolUse kanca calisamazsa cikis 2 (B10)', () => {
  const { project } = sandbox();
  const { hooksFile } = install(project);
  const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks;
  const command = hooks.Stop[0].hooks[0].command;
  const script = path.join(__dirname, '..', 'hook.js');
  assert.ok(fs.existsSync(script), 'kanca dosyasi diskte olmali');
  if (process.platform === 'win32') { assert.ok(command.startsWith('powershell.exe')); return; }
  assert.equal(command, "'" + process.execPath + "' '" + script + "' --codex");
  const pre = hooks.PreToolUse[0].hooks[0].command;
  assert.ok(pre.startsWith(command + ' || {'), pre);
  // Gercek kabukla: .tuval isaretli projede servis yokken PreToolUse -> deny JSON (cikis 0).
  fs.writeFileSync(path.join(project, '.tuval'), '# test');
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'kur-test', cwd: project, tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' } });
  const env = { ...process.env, TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: path.join(project, 'veri') };
  const r = spawnSync('sh', ['-c', pre], { input, encoding: 'utf8', env, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  // Kanca hic calisamazsa (betik yok): Codex'in tek engel sinyali cikis 2 + stderr gerekcesi.
  const broken = pre.replace(script, path.join(project, 'yok', 'hook.js'));
  const b = spawnSync('sh', ['-c', broken], { input, encoding: 'utf8', env, timeout: 15000 });
  assert.equal(b.status, 2);
  assert.match(b.stderr, /ENGELLENDI \(fail-closed\)/);
});

test('proje kokunu bulma yok: install verilen klasore yazar, git kokune/ust klasore yukselmez, olmayan yol ve dosya reddedilir', () => {
  const { project } = sandbox();
  fs.mkdirSync(path.join(project, '.git')); // sahte depo kokunun altinda alt klasor
  const sub = path.join(project, 'paketler', 'uygulama');
  fs.mkdirSync(sub, { recursive: true });
  install(sub);
  assert.equal(fs.existsSync(path.join(sub, '.codex', 'config.toml')), true);
  assert.equal(fs.existsSync(path.join(project, '.codex')), false, 'git kokune yazilmamali');
  assert.throws(() => install(path.join(project, 'yok')), { code: 'ENOENT' });
  assert.throws(() => install(path.join(sub, '.codex', 'config.toml')), /Expected a project directory/);
});
