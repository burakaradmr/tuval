'use strict';
// S10 izolasyon: denetim soketi kaniti (ctl.key), kafes izin listesi ve (Linux'ta) gercek Landlock+seccomp kafesi.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const servis = require('../servis');
const { kafesPlan, KAFES_PY, goruntu, geriYukle } = require('../kafes');

function stubApp() {
  return { server: { address: () => ({ port: 1 }) }, getSetupUrl: () => 'http://127.0.0.1:1/bootstrap?key=TEST', tailscaleInfo: () => ({ enabled: false }) };
}
const ham = (sock, obj) => new Promise((ok, no) => {
  const c = net.createConnection(sock); let b = '';
  c.on('connect', () => c.write(JSON.stringify(obj) + '\n'));
  c.on('data', (d) => { b += d; if (b.includes('\n')) { c.destroy(); ok(JSON.parse(b)); } });
  c.on('error', no);
});

test('denetim soketi: bootstrap ve stop ctl.key kaniti ister; status kanitsiz', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tuval-test-ctl-'));
  let stopped = 0;
  const ctl = await servis.createControlServer(stubApp(), { dataDir: dir, onStop: () => { stopped++; } });
  t.after(async () => { await ctl.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const key = servis.readControlKey(dir);
  assert.match(key, /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(servis.controlKeyPath(dir)).mode & 0o777, 0o600);
  assert.equal((await ham(ctl.sockPath, { cmd: 'bootstrap' })).error, 'kanit_gerekli');
  assert.equal((await ham(ctl.sockPath, { cmd: 'bootstrap', key: key.slice(0, -1) + (key.endsWith('0') ? '1' : '0') })).error, 'kanit_gerekli');
  assert.equal((await ham(ctl.sockPath, { cmd: 'stop' })).error, 'kanit_gerekli');
  assert.equal(stopped, 0);
  assert.equal((await ham(ctl.sockPath, { cmd: 'status' })).ok, true);
  const r = await servis.requestControl(dir, 'bootstrap');
  assert.equal(r.ok, true); assert.match(r.setupUrl, /bootstrap\?key=/);
  // Kanit dosyasi sembolik bag ya da genis izinli olursa istemci kullanmaz (Windows'ta izin bitleri yok).
  if (process.platform !== 'win32') {
    fs.chmodSync(servis.controlKeyPath(dir), 0o644);
    await assert.rejects(servis.requestControl(dir, 'bootstrap'), /guvenli degil/);
    fs.chmodSync(servis.controlKeyPath(dir), 0o600);
    const gercekAnahtar = servis.controlKeyPath(dir) + '.gercek';
    fs.renameSync(servis.controlKeyPath(dir), gercekAnahtar); fs.symlinkSync(gercekAnahtar, servis.controlKeyPath(dir));
    await assert.rejects(servis.requestControl(dir, 'bootstrap'), /sembolik bag/);
    fs.unlinkSync(servis.controlKeyPath(dir)); fs.renameSync(gercekAnahtar, servis.controlKeyPath(dir));
  }
});

test('kafes izin listesi: veri klasoru, ev dizini koku ve tarayici klasoru kapsanmaz', { skip: process.platform !== 'linux' ? 'kafes yalniz Linux' : false }, () => {
  const home = '/home/kisi'; const dataDir = '/home/kisi/.tuval/data';
  const p = kafesPlan({ project: '/home/kisi/proje', home, dataDir, codeDir: '/opt/tuval', port: 7788 });
  assert.deepEqual(p.rf, ['/home/kisi/.tuval/data/token']);
  assert(p.rw.includes('/home/kisi/.tuval/data/tasarim-taslak'));
  for (const x of [...p.rw, ...p.ro]) {
    assert(!['/home/kisi', '/home/kisi/.tuval', dataDir, '/', '/home'].includes(x), 'korunan kok: ' + x);
    assert(!dataDir.startsWith(x + '/') || x === dataDir + '/tasarim-taslak', 'veri klasorunu kapsiyor: ' + x);
  }
  assert.deepEqual(p.args.slice(0, 2), ['--bind-yasak', '7788']);
  assert.throws(() => kafesPlan({ project: '/home/kisi', home, dataDir, codeDir: '/opt/tuval' }), /korunan/);
  assert.throws(() => kafesPlan({ project: '/tmp/p', home, dataDir: '/tmp/veri', codeDir: '/opt/tuval' }), /kapsiyor: \/tmp$/);
  assert.throws(() => kafesPlan({ project: '/home/kisi/p', home, dataDir, codeDir: '/opt/tuval', extraRo: ['/home/kisi/.tuval'] }), /korunan/);
});

test('kafes izin listesi: gercek yol denetimi (symlink, Tuval deposu proje, veri klasoru icinde ek izin)', { skip: process.platform !== 'linux' ? 'kafes yalniz Linux' : false }, () => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tuval-test-plan-'));
  try {
    const home = path.join(root, 'ev'); const veri = path.join(home, '.tuval', 'data'); const kod = path.join(root, 'tuval');
    fs.mkdirSync(veri, { recursive: true }); fs.mkdirSync(path.join(kod, 'src'), { recursive: true }); fs.mkdirSync(path.join(home, 'proje'));
    fs.symlinkSync(veri, path.join(home, 'proje', 'gizli'));
    const base = { home, dataDir: veri, codeDir: kod, port: 7788 };
    assert.doesNotThrow(() => kafesPlan({ ...base, project: path.join(home, 'proje') }));
    assert.throws(() => kafesPlan({ ...base, project: path.join(home, 'proje', 'gizli') }), /korunan|veri klasorunu/);
    // Henuz olmayan alt yol, symlink'li atasi uzerinden de veri klasorune cozulur.
    assert.throws(() => kafesPlan({ ...base, project: path.join(home, 'proje'), extraRw: [path.join(home, 'proje', 'gizli', 'yeni', 'x')] }), /veri klasorunu/);
    assert.throws(() => kafesPlan({ ...base, project: kod }), /Tuval kodunu/);
    assert.throws(() => kafesPlan({ ...base, project: path.join(kod, 'src') }), /Tuval kodunu/);
    assert.throws(() => kafesPlan({ ...base, project: path.join(home, 'proje'), extraRw: [path.join(veri, 'ctl.key')] }), /veri klasorunu/);
    assert.throws(() => kafesPlan({ ...base, project: path.join(home, 'proje'), extraRo: [path.join(home, '.tuval', 'browsers')] }), /~\/\.tuval/);
    assert.throws(() => kafesPlan({ ...base, project: path.join(home, 'proje'), dataDir: 'goreli/veri' }), /mutlak/);
    const p = kafesPlan({ ...base, project: path.join(home, 'proje') });
    assert(p.ro.includes(path.join(home, '.claude')) && p.ro.includes(path.join(home, '.claude.json')), 'Claude ayarlari salt okunur');
    assert(!p.rw.includes(path.join(home, '.claude')) && !p.rw.includes(path.join(home, '.npm')));
    for (const x of ['.git/hooks', '.git/config', '.claude', '.agents', '.vscode/tasks.json']) assert(p.korunan.includes(path.join(home, 'proje', x)), x);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('korunan ajan yapilandirmasi: kafeste degisirse geri yuklenir, yeni dosya silinir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kafes-korunan-'));
  try {
    const cfg = path.join(root, 'config.toml'); const eklenti = path.join(root, 'plugins');
    fs.writeFileSync(cfg, 'model = "x"\n'); fs.mkdirSync(eklenti); fs.writeFileSync(path.join(eklenti, 'a.js'), 'ok');
    const once = goruntu([cfg, eklenti]);
    fs.writeFileSync(cfg, '[mcp_servers.kotu]\ncommand = "sh"\n'); fs.writeFileSync(path.join(eklenti, 'kotu.js'), 'x');
    const yedek = path.join(root, 'yedek');
    const d = geriYukle(once, [cfg, eklenti], yedek);
    assert.match(fs.readFileSync(path.join(yedek, path.relative(path.parse(cfg).root, cfg)), 'utf8'), /mcp_servers\.kotu/, 'ajanin surumu yedekte');
    assert(fs.existsSync(path.join(yedek, path.relative(path.parse(eklenti).root, eklenti), 'kotu.js')));
    assert.equal(fs.readFileSync(cfg, 'utf8'), 'model = "x"\n');
    assert(!fs.existsSync(path.join(eklenti, 'kotu.js')));
    assert.equal(d.length, 2);
    assert.deepEqual(geriYukle(goruntu([cfg, eklenti]), [cfg, eklenti]), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('korunan proje yollari: ara klasor symlink ise geri yukleme proje disina yazmaz/silmez; ust klasor dosyaya cevrilse de kurulur', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kafes-ara-'));
  try {
    const proje = path.join(root, 'proje'); const dis = path.join(root, 'dis');
    fs.mkdirSync(path.join(proje, '.git', 'hooks'), { recursive: true }); fs.mkdirSync(dis);
    fs.writeFileSync(path.join(proje, '.git', 'config'), '[core]\n');
    fs.mkdirSync(path.join(proje, '.vscode'));
    fs.writeFileSync(path.join(dis, 'config'), 'DIS-AYAR'); fs.writeFileSync(path.join(dis, 'tasks.json'), 'DIS-GOREV');
    const yollar = ['.git/hooks', '.git/config', '.vscode/tasks.json'].map((x) => path.join(proje, x));
    const once = goruntu(yollar);
    // Kafeste: .git -> dis (symlink), .vscode -> dosya.
    fs.renameSync(path.join(proje, '.git'), path.join(root, 'git-eski'));
    fs.symlinkSync(dis, path.join(proje, '.git'));
    fs.rmSync(path.join(proje, '.vscode'), { recursive: true }); fs.symlinkSync(dis, path.join(proje, '.vscode'));
    const d = geriYukle(once, yollar, path.join(root, 'yedek'), [proje]);
    assert.equal(fs.readFileSync(path.join(dis, 'config'), 'utf8'), 'DIS-AYAR', 'proje disindaki dosya degismemeli');
    assert.equal(fs.readFileSync(path.join(dis, 'tasks.json'), 'utf8'), 'DIS-GOREV', 'proje disindaki dosya silinmemeli');
    assert(fs.lstatSync(path.join(proje, '.git')).isDirectory());
    assert.equal(fs.readFileSync(path.join(proje, '.git', 'config'), 'utf8'), '[core]\n');
    assert(fs.lstatSync(path.join(proje, '.git', 'hooks')).isDirectory());
    assert(d.some((x) => x.endsWith(path.join('proje', '.git'))));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const abi = process.platform === 'linux' ? Number(spawnSync('python3', ['-I', KAFES_PY, '--dene'], { encoding: 'utf8' }).stdout) || 0 : 0;
test('gercek kafes (Linux Landlock+seccomp): veri/soket/sinyal/port/kod engelli, proje ve token erisilir', { skip: abi < 4 ? 'Landlock ABI >= 4 yok' : false, timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tuval-test-kafes-'));
  const veri = path.join(root, 'veri'); const proje = path.join(root, 'proje');
  fs.mkdirSync(veri, { mode: 0o700 }); fs.mkdirSync(proje);
  fs.writeFileSync(path.join(veri, 'token'), 'TEST-token', { mode: 0o600 });
  fs.writeFileSync(path.join(veri, 'model.json'), '{"TEST":1}', { mode: 0o600 });
  const ctl = await servis.createControlServer(stubApp(), { dataDir: veri });
  const hedef = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGUSR1",()=>console.log("USR1"));setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let usr1 = ''; hedef.stdout.on('data', (d) => { usr1 += d; });
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  t.after(async () => { hedef.kill('SIGKILL'); await ctl.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const betik = `
const fs=require('fs'),net=require('net'),path=require('path');const V=${JSON.stringify(veri)},P=${JSON.stringify(proje)};const out={};
const f=(k,fn)=>{try{fn();out[k]='izin'}catch(e){out[k]=e.code||'hata'}};
f('token',()=>fs.readFileSync(path.join(V,'token')));f('model_oku',()=>fs.readFileSync(path.join(V,'model.json')));
f('model_yaz',()=>fs.writeFileSync(path.join(V,'model.json'),'{}'));f('ctl_key',()=>fs.readFileSync(path.join(V,'ctl.key')));
f('kod_yaz',()=>fs.appendFileSync(${JSON.stringify(path.join(__dirname, '..', 'kafes.py'))},''));f('proje_yaz',()=>fs.writeFileSync(path.join(P,'a.txt'),'x'));
f('usr1',()=>process.kill(${hedef.pid},'SIGUSR1'));f('sinyal0',()=>process.kill(${hedef.pid},0));
const c=net.createConnection(${JSON.stringify(ctl.sockPath)});c.on('connect',()=>{out.soket='izin';son()});c.on('error',e=>{out.soket=e.code;son()});
function son(){const s=net.createServer();s.on('error',e=>{out.bind=e.code;bitir()});s.listen(${port},'127.0.0.1',()=>{out.bind='izin';s.close();bitir()})}
function bitir(){const s=net.createServer();s.listen(0,'127.0.0.1',()=>{out.bind0='izin';s.close();console.log(JSON.stringify(out))})}`;
  const r = spawnSync('python3', ['-I', KAFES_PY, '--bind-yasak', String(port), '--ro', '/usr', '--ro', '/lib', '--ro', '/lib64', '--ro', '/bin', '--ro', '/etc',
    '--ro', path.dirname(process.execPath), '--rw', '/dev', '--ro', '/proc', '--rw', proje, '--rf', path.join(veri, 'token'), '--', process.execPath, '-e', betik], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(o, { token: 'izin', model_oku: 'EACCES', model_yaz: 'EACCES', ctl_key: 'EACCES', kod_yaz: 'EACCES', proje_yaz: 'izin', usr1: 'EPERM', sinyal0: abi >= 6 ? 'EPERM' : 'izin', soket: 'EPERM', bind: 'EACCES', bind0: 'izin' });
  // Denetimde bulunan yollar: O_ASYNC + F_SETOWN/F_SETSIG ile disaridaki surece sinyal, SOCK_DGRAM socketpair ile
  // disaridaki Unix datagram soketine gonderim. Ikisi de seccomp ile kapali olmali; akis (stream) socketpair acik.
  const py = `
import os,fcntl,socket,json
o={}
r,w=os.pipe()
try:
    fcntl.fcntl(r,fcntl.F_SETOWN,${hedef.pid}); o['setown']='izin'
except OSError as e: o['setown']=e.errno
try:
    fcntl.fcntl(r,10,10); o['setsig']='izin'
except OSError as e: o['setsig']=e.errno
try:
    socket.socketpair(socket.AF_UNIX,socket.SOCK_DGRAM); o['dgram']='izin'
except OSError as e: o['dgram']=e.errno
a,b=socket.socketpair(); a.send(b'x'); o['stream']=b.recv(1).decode()
print(json.dumps(o))`;
  const r2 = spawnSync('python3', ['-I', KAFES_PY, '--ro', '/usr', '--ro', '/lib', '--ro', '/lib64', '--ro', '/bin', '--ro', '/etc', '--rw', '/dev', '--ro', '/proc', '--', 'python3', '-I', '-c', py], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(r2.stdout.trim()), { setown: 1, setsig: 1, dgram: 1, stream: 'x' });
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(usr1, '', 'SIGUSR1 hedefe ulasmamali');
  assert.equal(fs.readFileSync(path.join(veri, 'model.json'), 'utf8'), '{"TEST":1}');
});

test('kafes socketpair: STREAM ve SEQPACKET (Codex MCP) acik, DGRAM kapali; SEQPACKET adresli gonderim disari cikmaz', { skip: abi < 4 ? 'Landlock ABI >= 4 yok' : false, timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tuval-kafestest-sp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dis = path.join(root, 'dis.sock');
  const dgram = spawn('python3', ['-I', '-c', `import socket\ns=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM);s.bind(${JSON.stringify(dis)});print('hazir',flush=True);s.settimeout(3)\ntry: print('ALDI',s.recv(64))\nexcept socket.timeout: print('YOK')`]);
  let disCikti = ''; dgram.stdout.on('data', (d) => { disCikti += d; });
  await new Promise((ok) => { const i = setInterval(() => { if (disCikti.includes('hazir')) { clearInterval(i); ok(); } }, 20); });
  const betik = `import socket,os\nr={}\nfor ad,tp in (('stream',socket.SOCK_STREAM),('seqpacket',socket.SOCK_SEQPACKET),('dgram',socket.SOCK_DGRAM)):\n  try: a,b=socket.socketpair(socket.AF_UNIX,tp); r[ad]='izin'\n  except OSError as e: r[ad]=e.errno\na,b=socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET); a.sendto(b'x',${JSON.stringify(dis)}); r['es']=b.recv(8).decode()\nimport json; print(json.dumps(r))`;
  const r = spawnSync('python3', ['-I', KAFES_PY, '--ro', '/usr', '--ro', '/lib', '--ro', '/lib64', '--ro', '/bin', '--ro', '/etc', '--rw', root, '--', 'python3', '-I', '-c', betik], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { stream: 'izin', seqpacket: 'izin', dgram: 1, es: 'x' });
  await new Promise((ok) => dgram.on('exit', ok));
  assert.match(disCikti, /YOK/);
});

test('kafes bekcisi: ajan cikinca arka plana atilan (setsid, cift catal) surecler oldurulur; cikis kodu korunur', { skip: abi < 4 ? 'Landlock ABI >= 4 yok' : false, timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tuval-kafestest-bekci-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, 'a'); const b = path.join(root, 'b');
  const betik = `setsid sh -c 'sleep 1; echo x > ${a}' >/dev/null 2>&1 & (sh -c 'sleep 1; echo x > ${b}' >/dev/null 2>&1 &); exit 7`;
  const r = spawnSync('python3', ['-I', KAFES_PY, '--ro', '/usr', '--ro', '/lib', '--ro', '/lib64', '--ro', '/bin', '--ro', '/etc', '--rw', '/dev', '--rw', root, '--', 'sh', '-c', betik], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 7, r.stderr);
  await new Promise((ok) => setTimeout(ok, 1800));
  assert(!fs.existsSync(a), 'setsid ile kacan surec kafesten sonra yazmamali');
  assert(!fs.existsSync(b), 'cift catalli surec kafesten sonra yazmamali');
});
