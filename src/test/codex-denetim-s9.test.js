'use strict';
// Sprint 9 Codex (gpt-6.2-sol) denetim bulgularinin regresyon testleri. Onaylar TEST SURUCUSU'dur.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { createApp } = require('../server');
const common = require('../common');
const gitIz = require('../git-iz');
const { uygulamaOzeti } = require('../uygulama');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

async function kur(t, o = {}) {
  const dir = o.dataDir || tmp('tuval-cd-');
  const app = createApp(Object.assign({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' }, o.app || {}));
  const port = await app.listen(0);
  let kapali = false;
  const kapat = async () => { if (!kapali) { kapali = true; await app.close(); } };
  t.after(kapat);
  const call = (m, p, b, tok = 'ajan', ms = 5000) => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: ms });
  return { dir, app, kapat, call, ui: (m, p, b) => call(m, p, b, 'arayuz', 20000) };
}
async function plan(k, sid, files, cwd) {
  const r = await k.call('POST', '/api/plan', { session_id: sid, cwd, summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files }] });
  assert.equal(r.status, 200); return r.json.revision;
}
async function onay(k, sid, rev) {
  const a = await k.ui('POST', '/api/sessions/' + sid + '/approve', { expectedRevision: rev, actor: 'test-driver' });
  assert.equal(a.status, 200, JSON.stringify(a.json));
}
const gate = (k, sid, tool, extra, n, wait = 0) => k.call('POST', '/api/gate', Object.assign({ session_id: sid, tool_name: tool, tool_use_id: 'g' + n, wait_ms: wait }, extra), 'ajan', 20000);

// --- Bulgu 1: git filtre surucusu Tuval sureciyle calismamali ---
test('B1: depoda filtre surucusu tanimliysa git tespiti calismaz ("filtre_var") ve filtre komutu yurutulmez', async (t) => {
  const proj = tmp('tuval-cd-filtre-');
  git(proj, 'init', '-q');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'aaaa');
  git(proj, 'add', 'a.txt'); git(proj, 'commit', '-qm', 'ilk');
  const isaret = path.join(proj, '..', path.basename(proj) + '-FILTRE-CALISTI');
  git(proj, 'config', 'filter.kotu.clean', 'touch ' + JSON.stringify(isaret) + '; cat');
  fs.writeFileSync(path.join(proj, '.gitattributes'), '* filter=kotu\n');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'bbbb'); // ayni boy, farkli icerik: status icerigi filtreyle karsilastirir
  const k = await kur(t);
  const rev = await plan(k, 's-f', ['a.txt'], proj);
  await onay(k, 's-f', rev);
  await k.call('POST', '/api/event', { session_id: 's-f', type: 'bash_done', tool: 'Bash', command: 'x', tool_use_id: 'b1' });
  await sleep(400);
  assert.equal(fs.existsSync(isaret), false, 'filtre komutu Tuval sureciyle calismamali');
  const v = await k.ui('GET', '/api/sessions/s-f');
  assert.equal(v.json.uygulama.gitTespiti, 'filtre_var');
});

// Genel/sistem yapilandirmasindaki filtre (or. git-lfs; GitHub ubuntu imajinda genel kurulu) tespiti kapatmaz;
// ortamdan/komuttan gelen (command) ya da depoya ozgu tanim kapatir. (PR #18 CI bulgusu.)
async function filtreKapsamDurumu(t, env) {
  const proj = tmp('tuval-cd-kapsam-');
  git(proj, 'init', '-q');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'aaaa');
  git(proj, 'add', 'a.txt'); git(proj, 'commit', '-qm', 'ilk');
  const eski = {}; for (const a of Object.keys(env)) { eski[a] = process.env[a]; process.env[a] = env[a]; }
  t.after(() => { for (const a of Object.keys(env)) { if (eski[a] === undefined) delete process.env[a]; else process.env[a] = eski[a]; } });
  const k = await kur(t);
  const sid = 's-k-' + Object.keys(env).join('-').length;
  const rev = await plan(k, sid, ['a.txt'], proj);
  await onay(k, sid, rev);
  fs.writeFileSync(path.join(proj, 'b.txt'), 'plan disi');
  await k.call('POST', '/api/event', { session_id: sid, type: 'bash_done', tool: 'Bash', command: 'x', tool_use_id: 'bk' });
  await sleep(400);
  return (await k.ui('GET', '/api/sessions/' + sid)).json.uygulama.gitTespiti;
}
test('B1b: genel yapilandirmadaki filtre surucusu (git-lfs gibi) git tespitini kapatmaz', async (t) => {
  const g = path.join(tmp('tuval-cd-genel-'), 'gitconfig');
  fs.writeFileSync(g, '[filter "lfs"]\n\tclean = cat\n\tsmudge = cat\n\tprocess = false\n');
  assert.equal(await filtreKapsamDurumu(t, { GIT_CONFIG_GLOBAL: g }), 'acik');
});
test('B1c: ortamdan gelen (command kapsamli) filtre tanimi tespiti kapatir', async (t) => {
  assert.equal(await filtreKapsamDurumu(t, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'filter.x.clean', GIT_CONFIG_VALUE_0: 'cat' }), 'filtre_var');
});

// --- Bulgu 9: taban alma servisi bloke etmez, toplam butceyle sinirli, alinana dek kapi bekler ---
function sahteGit(gecikmeSn) {
  const bin = tmp('tuval-cd-bin-');
  const gercek = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep ${gecikmeSn}\nexec ${gercek} "$@"\n`, { mode: 0o755 });
  return bin;
}
test('B9: yavas git onay sirasinda servisi bloke etmez; kapi taban alinana dek bekler, sonra gecer', async (t) => {
  const proj = tmp('tuval-cd-yavas-');
  git(proj, 'init', '-q');
  const k = await kur(t);
  const rev = await plan(k, 's-y', ['a.txt'], proj);
  const eskiPath = process.env.PATH;
  process.env.PATH = sahteGit(1) + path.delimiter + eskiPath;
  t.after(() => { process.env.PATH = eskiPath; });
  const onayP = k.ui('POST', '/api/sessions/s-y/approve', { expectedRevision: rev, actor: 'test-driver' });
  await sleep(150);
  const t0 = Date.now();
  const st = await k.call('GET', '/api/state', undefined, 'arayuz');
  assert.equal(st.status, 200);
  assert.ok(Date.now() - t0 < 500, 'servis git beklerken baska istege yanit vermeli (' + (Date.now() - t0) + ' ms)');
  const g = await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'a.txt'), cwd: proj }, 1, 0);
  assert.notEqual(g.json.action, 'pass', 'taban alinmadan kapi acilmaz (yaris yok)');
  const a = await onayP;
  assert.equal(a.status, 200);
  process.env.PATH = eskiPath;
  const g2 = await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'a.txt'), cwd: proj }, 2, 0);
  assert.equal(g2.json.action, 'pass');
  const v = await k.ui('GET', '/api/sessions/s-y');
  assert.equal(v.json.uygulama.gitTespiti, 'acik');
});

test('B9: taban toplam sure butcesini asarsa git sureci oldurulur, tespit "zaman_asimi" der ve kapi acilir', async (t) => {
  const proj = tmp('tuval-cd-asim-');
  git(proj, 'init', '-q');
  const k = await kur(t, { app: { izButceMs: 600 } });
  const rev = await plan(k, 's-z', ['a.txt'], proj);
  const eskiPath = process.env.PATH;
  process.env.PATH = sahteGit(20) + path.delimiter + eskiPath;
  t.after(() => { process.env.PATH = eskiPath; });
  const t0 = Date.now();
  await onay(k, 's-z', rev);
  assert.ok(Date.now() - t0 < 3000, 'butce kesin sinir olmali (' + (Date.now() - t0) + ' ms)');
  process.env.PATH = eskiPath;
  assert.equal((await gate(k, 's-z', 'Write', { file_path: path.join(proj, 'a.txt'), cwd: proj }, 1)).json.action, 'pass');
  assert.equal((await k.ui('GET', '/api/sessions/s-z')).json.uygulama.gitTespiti, 'zaman_asimi');
});

// --- Bulgu 10: kismi sonuc "acik" gorunmez ---
test('B10: HEAD farki alinamazsa ya da tasarsa sonuc kismi olarak bildirilir', async () => {
  const proj = tmp('tuval-cd-kismi-');
  git(proj, 'init', '-q');
  fs.writeFileSync(path.join(proj, 'a.txt'), '1'); git(proj, 'add', '.'); git(proj, 'commit', '-qm', '1');
  const taban = await gitIz.taban(proj);
  assert.equal(taban.durum, 'acik');
  const r = await gitIz.degisenler(proj, Object.assign({}, taban, { head: 'f'.repeat(40) }));
  assert.equal(r.durum, 'acik');
  assert.equal(r.eksik, 'head_farki_alinamadi');
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(proj, 'y' + i), 'x');
  git(proj, 'add', '.'); git(proj, 'commit', '-qm', '2');
  const r2 = await gitIz.degisenler(proj, taban, { max: 3 });
  assert.equal(r2.eksik, 'tasma');
});

// --- Bulgu 2, 3: apply_patch ---
test('B2/B3: yama ayristirmasi belirsizlikte hata verir; sinir asimi, bilinmeyen baslik, .. ve cift yama reddedilir', () => {
  const P = (body) => common.patchParse({ command: '*** Begin Patch\n' + body + '\n*** End Patch' });
  assert.ok(P('*** Frobnicate File: x.js').hata, 'bilinmeyen *** basligi');
  assert.ok(P('*** Add File: ').hata, 'bos yol');
  assert.deepEqual(P('*** Add File:  bosluklu.js ').paths, [' bosluklu.js '], 'yol kirpilmaz');
  assert.ok(common.patchParse({ command: '*** Begin Patch\n*** Add File: a\n*** End Patch', input: '*** Begin Patch\n*** Add File: b\n*** End Patch' }).hata, 'iki alanda yama');
  assert.ok(common.patchParse({ command: '*** Add File: a' }).hata, 'Begin Patch yok');
  assert.ok(common.patchParse({ command: '*** Begin Patch\n*** Add File: a' }).hata, 'End Patch yok');
});

async function hookCalistir(payload) {
  let govde = null;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/api/gate') govde = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ action: 'deny', code: 'x', reason: 'test' }));
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'hook.js')], {
      env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:' + srv.address().port, TUVAL_TOKEN: 't', TUVAL_DATA: tmp('tuval-cd-hd-') }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(JSON.stringify(payload));
    await new Promise((ok) => child.on('close', ok));
    return govde;
  } finally { await new Promise((ok) => srv.close(ok)); }
}
test('B2/B3: hook 60\'tan fazla yolu, ".." yolunu ve ayristirma hatasini servise bildirir; servis tum yamayi reddeder', async (t) => {
  const cwd = tmp('tuval-cd-hk-');
  const cok = Array.from({ length: 65 }, (_, i) => '*** Add File: f' + i + '.js\n+x').join('\n');
  const g1 = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n' + cok + '\n*** End Patch' } });
  assert.equal(g1.file_paths_total, 65);
  const g2 = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a/../../disari.js\n+x\n*** End Patch' } });
  assert.ok(g2.file_paths[0].includes('..'), '.. kaybolmamali: ' + g2.file_paths[0]);
  const g3 = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Rename File: a\n*** End Patch' } });
  assert.ok(g3.file_paths_error);

  const k = await kur(t);
  const rev = await plan(k, 's-p', ['f*.js', 'a/'], cwd);
  await onay(k, 's-p', rev);
  const tum = Array.from({ length: 60 }, (_, i) => path.join(cwd, 'f' + i + '.js'));
  assert.equal((await gate(k, 's-p', 'apply_patch', { file_paths: tum, file_paths_total: 60, cwd }, 1)).json.action, 'pass');
  const asim = await gate(k, 's-p', 'apply_patch', { file_paths: tum, file_paths_total: 65, cwd }, 2);
  assert.equal(asim.json.action, 'deny'); assert.equal(asim.json.code, 'file_path_missing');
  const hata = await gate(k, 's-p', 'apply_patch', { file_paths: [path.join(cwd, 'f1.js')], file_paths_error: 'bilinmeyen baslik', cwd }, 3);
  assert.equal(hata.json.action, 'deny'); assert.equal(hata.json.code, 'file_path_missing');
  const ust = await gate(k, 's-p', 'apply_patch', { file_paths: [cwd + '/a/../../disari.js'], file_paths_total: 1, cwd }, 4);
  assert.equal(ust.json.action, 'deny');
});

// --- Bulgu 4: kok ici symlink ve ajanin goreli yolu ---
test('B4: planli yol kok icindeki plan disi dosyaya symlink ise reddedilir; hedef de plandaysa gecer', async (t) => {
  const proj = tmp('tuval-cd-sym-');
  fs.mkdirSync(path.join(proj, 'src'));
  fs.writeFileSync(path.join(proj, 'gizli.js'), 'g');
  fs.writeFileSync(path.join(proj, 'ortak.js'), 'o');
  fs.symlinkSync('../gizli.js', path.join(proj, 'src/a.js'));
  fs.symlinkSync('../ortak.js', path.join(proj, 'src/b.js'));
  const k = await kur(t);
  const rev = await plan(k, 's-s', ['src/a.js', 'src/b.js', 'ortak.js'], proj);
  await onay(k, 's-s', rev);
  const r = await gate(k, 's-s', 'Write', { file_path: path.join(proj, 'src/a.js'), cwd: proj }, 1);
  assert.equal(r.json.action, 'deny'); assert.equal(r.json.code, 'path_escape');
  assert.equal((await gate(k, 's-s', 'Write', { file_path: path.join(proj, 'src/b.js'), cwd: proj }, 2)).json.action, 'pass', 'hedef de planda');
});

test('B4: goreli dosya yolu ajanin o anki klasorune gore cozulur (oturum kokune gore degil)', async (t) => {
  const proj = tmp('tuval-cd-rel-');
  fs.mkdirSync(path.join(proj, 'web/src'), { recursive: true });
  const k = await kur(t);
  const rev = await plan(k, 's-r', ['src/a.js'], proj);
  await onay(k, 's-r', rev);
  const r = await gate(k, 's-r', 'Write', { file_path: 'src/a.js', cwd: path.join(proj, 'web') }, 1);
  assert.equal(r.json.action, 'deny', 'gercek hedef web/src/a.js, plan disi');
  assert.equal((await gate(k, 's-r', 'Write', { file_path: 'src/a.js', cwd: proj }, 2)).json.action, 'pass');
});

// --- Bulgu 6: kurtarma tekrar calistirilabilir, pencereye bagli degil ---
function sonSeq(evf) { return Math.max(...fs.readFileSync(evf, 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq)); }
function ekle(evf, ev) { fs.appendFileSync(evf, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, ev)) + '\n'); }
test('B6: kurtarma isaretcisi yazilip model kaydedilmeden ikinci kez cokulse de ret yeniden uygulanir', async (t) => {
  const dir = tmp('tuval-cd-kurt-');
  const k1 = await kur(t, { dataDir: dir });
  const rev = await plan(k1, 's-k', ['a.js'], '/proj'); await onay(k1, 's-k', rev); await k1.kapat();
  const evf = path.join(dir, 'events.jsonl');
  let n = sonSeq(evf);
  ekle(evf, { seq: ++n, session_id: 's-k', type: 'decision_rejected', revision: rev, actor: 'ui' });
  ekle(evf, { seq: ++n, session_id: 's-k', type: 'rejection_recovered', revision: rev, event_seq: n - 1 }); // ilk kurtarma: isaretci var, model yok
  const k2 = await kur(t, { dataDir: dir });
  const g = await gate(k2, 's-k', 'Write', { file_path: '/proj/a.js', cwd: '/proj' }, 1);
  assert.equal(g.json.code, 'rejected');
});
test('B6: kurtarma son 500 olay penceresine bagli degil', async (t) => {
  const dir = tmp('tuval-cd-pen-');
  const k1 = await kur(t, { dataDir: dir });
  const rev = await plan(k1, 's-p', ['a.js'], '/proj'); await onay(k1, 's-p', rev); await k1.kapat();
  const evf = path.join(dir, 'events.jsonl');
  let n = sonSeq(evf);
  ekle(evf, { seq: ++n, session_id: 's-p', type: 'decision_rejected', revision: rev, actor: 'ui' });
  for (let i = 0; i < 600; i++) ekle(evf, { seq: ++n, session_id: 's-diger', type: 'gate_held', tool: 'Write' });
  const k2 = await kur(t, { dataDir: dir });
  assert.equal((await gate(k2, 's-p', 'Write', { file_path: '/proj/a.js', cwd: '/proj' }, 1)).json.code, 'rejected');
  await k2.kapat();
  const k3 = await kur(t, { dataDir: dir });
  const ev = await k3.ui('GET', '/api/events');
  assert.equal(ev.json.events.filter((e) => e.type === 'rejection_recovered').length, 1, 'model kaydedildikten sonra tekrar kurtarma yok');
});

// --- Bulgu 7: guvenli komut karari tam (redakte/kirpilmamis) komutla ---
test('B7: siki/dar mod komut karari kirpilmis ya da maskelenmis ozetle degil tam komutla verilir', async (t) => {
  const k = await kur(t, { app: { strictBash: true } });
  const rev = await plan(k, 's-c', ['a.js'], '/proj'); await onay(k, 's-c', rev);
  assert.equal((await gate(k, 's-c', 'Bash', { command: 'npm test', command_exact: true, cwd: '/proj' }, 0)).json.action, 'pass');
  const r = await gate(k, 's-c', 'Bash', { command: 'npm test', command_exact: false, cwd: '/proj' }, 1);
  assert.equal(r.json.action, 'deny'); assert.equal(r.json.code, 'strict_bash', 'ozet tam komut degilse guvenli sayilmaz');
  const uzun = 'npm test ' + 'a/'.repeat(200);
  const r2 = await gate(k, 's-c', 'Bash', { command: uzun, cwd: '/proj' }, 2);
  assert.equal(r2.json.code, 'strict_bash', '300 karakteri asan komut kirpilip guvenli sayilmaz');
});
test('B7: hook sir gondermeden "ozet = tam komut" bilgisini gonderir', async () => {
  const cwd = tmp('tuval-cd-cmd-');
  const g = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'Bash', tool_input: { command: 'npm test ' + 'x'.repeat(400) } });
  assert.equal(g.command_exact, false);
  const g2 = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'Bash', tool_input: { command: 'npm test --token=sk-abcdefgh12345678' } });
  assert.equal(g2.command_exact, false);
  assert.ok(!JSON.stringify(g2).includes('sk-abcdefgh12345678'));
  const g3 = await hookCalistir({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(g3.command_exact, true);
});

// --- Bulgu 11: uygulama ozeti ---
test('B11: plan disi git olayi ozette yeniden "Yapildi" sayilmaz; dosyasiz yazma sayaci negatife dusmez', () => {
  const decisions = [{ id: 'd1', targetId: 'a', draw: { files: ['src/a.js'] } }, { id: 'd2', targetId: 'b', draw: { files: ['src/b.js'] } }];
  const events = [
    { seq: 1, type: 'plan_disi_degisiklik', files: ['src/b.js'] }, // d2 onaylanmamis: kapi icin plan disi
    { seq: 2, type: 'git_degisiklik', files: ['src/a.js'] },
  ];
  const r = uygulamaOzeti({ cwd: '/p', decisions, events, fileMatches: (p, rel) => p === rel });
  assert.equal(r.ogeler.find((o) => o.id === 'd2').durum, 'dokunulmadi');
  assert.deepEqual(r.planDisi.map((f) => f.rel), ['src/b.js']);
  assert.equal(r.ogeler.find((o) => o.id === 'd1').durum, 'yapildi');
  assert.ok(r.dogrulanamayan >= 0);
  assert.equal(r.dogrulanamayan, 0);
});
