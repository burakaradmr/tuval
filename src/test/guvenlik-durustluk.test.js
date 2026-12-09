'use strict';
// Sprint 9 B: guvenlik durustlugu. Onaylar TEST SURUCUSU'dur (insan onayi degil).
// Kapsanan: yol normallestirme (buyuk/kucuk harf, symlink kacisi), Codex apply_patch kapsami,
// istege bagli siki Bash modu, onay sonrasi git ile plan disi degisiklik TESPITI (engelleme degil),
// onay olayi/model tutarsizliginin yuklemede fail-closed cozulmesi, "once" goruntusu icin kalici yazma isareti.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createApp } = require('../server');
const common = require('../common');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function kur(t, o = {}) {
  const dir = o.dataDir || tmp('tuval-s9b-');
  const app = createApp(Object.assign({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' }, o.app || {}));
  const port = await app.listen(0);
  let kapali = false;
  const kapat = async () => { if (!kapali) { kapali = true; await app.close(); } };
  t.after(kapat);
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: 'http://127.0.0.1:' + port, token: tok, timeoutMs: 5000 });
  return { dir, app, kapat, call, ui: (m, p, b) => call(m, p, b, 'arayuz') };
}
async function planVeOnay(k, sid, files, cwd, extra = {}) {
  const r = await k.call('POST', '/api/plan', { session_id: sid, cwd, summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files }] });
  assert.equal(r.status, 200);
  const a = await k.ui('POST', '/api/sessions/' + sid + '/approve', Object.assign({ expectedRevision: r.json.revision, actor: 'test-driver' }, extra));
  assert.equal(a.status, 200);
}
const gate = (k, sid, tool, extra, n) => k.call('POST', '/api/gate', Object.assign({ session_id: sid, tool_name: tool, tool_use_id: 'g' + n, wait_ms: 0 }, extra));

test('yol: harf duyarliligi platformdan bagimsiz tam eslesme (yalniz Windows surucu harfi/ayrac normallesir)', async (t) => {
  const proj = tmp('tuval-s9b-proj-');
  for (const platform of ['linux', 'darwin', 'win32']) {
    const k = await kur(t, { app: { platform } });
    await planVeOnay(k, 's-' + platform, ['src/a.js'], proj);
    assert.equal((await gate(k, 's-' + platform, 'Write', { file_path: path.join(proj, 'src/a.js'), cwd: proj }, 1)).json.action, 'pass', platform);
    const buyuk = await gate(k, 's-' + platform, 'Write', { file_path: path.join(proj, 'SRC/A.js'), cwd: proj }, 2);
    assert.equal(buyuk.json.action, 'deny', platform + ': SRC/A.js planla tam eslesmez (harf duyarli APFS/NTFS dizini olabilir)');
    assert.equal(buyuk.json.code, 'out_of_plan');
  }
  // Windows yolu: surucu harfi ve ters bolu farki kapsami bozmaz; proje ici harf farki yine plan disi.
  const w = await kur(t);
  await planVeOnay(w, 's-w', ['src/a.js'], 'C:\\Proje');
  assert.equal((await gate(w, 's-w', 'Write', { file_path: 'c:\\Proje\\src\\a.js', cwd: 'C:\\Proje' }, 1)).json.action, 'pass');
  assert.equal((await gate(w, 's-w', 'Write', { file_path: 'C:/Proje/src/A.js', cwd: 'C:/Proje' }, 2)).json.code, 'out_of_plan');
});

test('yol: proje icindeki symlink ile kok disina yazma path_escape ile reddedilir (yeni dosya ve sarkan link dahil)', async (t) => {
  const proj = tmp('tuval-s9b-proj-');
  const disari = tmp('tuval-s9b-disari-');
  fs.mkdirSync(path.join(proj, 'src'));
  fs.symlinkSync(disari, path.join(proj, 'link'), 'dir');
  fs.symlinkSync(path.join(disari, 'yeni.js'), path.join(proj, 'sarkan.js')); // hedef yok
  const k = await kur(t);
  await planVeOnay(k, 's-y', ['link/', 'sarkan.js', 'src/'], proj);
  assert.equal((await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'src/yeni.js'), cwd: proj }, 1)).json.action, 'pass', 'kok ici yeni dosya');
  const r1 = await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'link/x.js'), cwd: proj }, 2);
  assert.equal(r1.json.action, 'deny'); assert.equal(r1.json.code, 'path_escape');
  const r2 = await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'link/alt/derin.js'), cwd: proj }, 3);
  assert.equal(r2.json.action, 'deny'); assert.equal(r2.json.code, 'path_escape', 'henuz olmayan alt klasor: en yakin var olan atanin realpath\'i');
  const r3 = await gate(k, 's-y', 'Write', { file_path: path.join(proj, 'sarkan.js'), cwd: proj }, 4);
  assert.equal(r3.json.action, 'deny'); assert.equal(r3.json.code, 'path_escape', 'sarkan symlink kok disina dosya olusturur');
  assert.ok(!fs.existsSync(path.join(disari, 'yeni.js')));
});

test('Codex apply_patch: yama dosyalari kapsam denetimine girer; dosya yolu yoksa red', async (t) => {
  assert.deepEqual(common.patchParse({ command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: b/c.txt\n+z\n*** Update File: d.js\n*** Move to: e.js\n*** Delete File: f.js\n*** End Patch' }).paths,
    ['src/a.js', 'b/c.txt', 'd.js', 'e.js', 'f.js']);
  assert.deepEqual(common.patchParse({ input: '*** Begin Patch\r\n*** Add File: x.md\r\n+a\r\n*** End Patch' }).paths, ['x.md']);
  assert.ok(common.patchParse({ foo: 1 }).hata, 'yama yok: belirsiz');
  const proj = tmp('tuval-s9b-proj-');
  const k = await kur(t);
  await planVeOnay(k, 's-p', ['src/a.js'], proj);
  assert.equal((await gate(k, 's-p', 'apply_patch', { file_paths: [path.join(proj, 'src/a.js')], file_paths_total: 1, cwd: proj }, 1)).json.action, 'pass');
  const disi = await gate(k, 's-p', 'apply_patch', { file_paths: [path.join(proj, 'src/a.js'), path.join(proj, 'gizli.js')], file_paths_total: 2, cwd: proj }, 2);
  assert.equal(disi.json.action, 'deny'); assert.equal(disi.json.code, 'out_of_plan');
  const yok = await gate(k, 's-p', 'apply_patch', { cwd: proj }, 3);
  assert.equal(yok.json.action, 'deny'); assert.equal(yok.json.code, 'file_path_missing');
});

test('siki Bash modu (istege bagli): tam onayda da yalniz guvenli test komutu; varsayilan degismez', async (t) => {
  const siki = await kur(t, { app: { strictBash: true } });
  await planVeOnay(siki, 's-s', ['src/a.js'], '/proj');
  const rm = await gate(siki, 's-s', 'Bash', { command: 'rm -rf build', cwd: '/proj' }, 1);
  assert.equal(rm.json.action, 'deny'); assert.equal(rm.json.code, 'strict_bash');
  assert.equal((await gate(siki, 's-s', 'Bash', { command: 'npm test', cwd: '/proj' }, 2)).json.action, 'pass');
  assert.equal((await gate(siki, 's-s', 'Write', { file_path: '/proj/src/a.js', cwd: '/proj' }, 3)).json.action, 'pass');
  const st = await siki.ui('GET', '/api/state');
  assert.equal(st.json.settings.strictBash, true);

  const varsayilan = await kur(t);
  await planVeOnay(varsayilan, 's-v', ['src/a.js'], '/proj');
  assert.equal((await gate(varsayilan, 's-v', 'Bash', { command: 'rm -rf build', cwd: '/proj' }, 1)).json.action, 'pass', 'varsayilan: tam onayda Bash serbest (belgelenmis sinir)');
});

function git(cwd, ...a) { return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString(); }
async function bekle(fn, ms = 4000) {
  const son = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > son) return v; await sleep(50); }
}

test('git tespiti: onaydan sonra plan disinda degisen dosya olaya ve oturum gorunumune duser (engelleme degil)', async (t) => {
  const proj = tmp('tuval-s9b-git-');
  git(proj, 'init', '-q');
  fs.mkdirSync(path.join(proj, 'src'));
  fs.writeFileSync(path.join(proj, 'src/a.js'), '1');
  fs.writeFileSync(path.join(proj, 'kirli.txt'), 'onaydan once kirli');
  fs.writeFileSync(path.join(proj, 'temiz.txt'), 'x');
  git(proj, 'add', 'src/a.js', 'temiz.txt'); git(proj, 'commit', '-qm', 'ilk');
  const k = await kur(t);
  await planVeOnay(k, 's-g', ['src/a.js'], proj);
  // Ajanin Bash'i: plandaki dosya + plan disi yeni dosya + plan disi izlenen dosya; onceden kirli dosyaya dokunulmaz.
  fs.writeFileSync(path.join(proj, 'src/a.js'), '2');
  fs.writeFileSync(path.join(proj, 'yeni.txt'), 'y');
  fs.writeFileSync(path.join(proj, 'temiz.txt'), 'degisti');
  await k.call('POST', '/api/event', { session_id: 's-g', type: 'bash_done', tool: 'Bash', command: 'sh x.sh', tool_use_id: 'b1' });
  const v = await bekle(async () => { const r = await k.ui('GET', '/api/sessions/s-g'); return r.json.uygulama && r.json.uygulama.planDisi.length >= 2 ? r.json : null; });
  assert.ok(v, 'plan disi degisiklik tespit edilmeli');
  assert.deepEqual(v.uygulama.planDisi.map((f) => f.rel).sort(), ['temiz.txt', 'yeni.txt']);
  assert.ok(v.uygulama.planDisi.every((f) => f.kaynak === 'git'));
  assert.equal(v.uygulama.ogeler[0].durum, 'yapildi', 'plandaki dosyanin Bash ile degisimi de kanit sayilir');
  assert.equal(v.uygulama.gitTespiti, 'acik');
  const ev = await k.ui('GET', '/api/events');
  const pd = (ev.json.events || ev.json).filter((e) => e.type === 'plan_disi_degisiklik');
  assert.equal(pd.length, 1);
  assert.deepEqual(pd[0].files.slice().sort(), ['temiz.txt', 'yeni.txt']);
  // Bash ayni komutta commit etse de (calisma agaci temiz kalsa da) HEAD farkindan gorulur.
  fs.writeFileSync(path.join(proj, 'commitli.txt'), 'c');
  git(proj, 'add', 'commitli.txt'); git(proj, 'commit', '-qm', 'ajan');
  await k.call('POST', '/api/event', { session_id: 's-g', type: 'bash_done', tool: 'Bash', command: 'git commit', tool_use_id: 'b2' });
  const v2 = await bekle(async () => { const r = await k.ui('GET', '/api/sessions/s-g'); return r.json.uygulama.planDisi.some((f) => f.rel === 'commitli.txt') ? r.json : null; });
  assert.ok(v2, 'commit edilen plan disi dosya da gorunmeli');
  // Kapiya dokunmaz: plan disi tespit sonraki yazmayi reddetmez (bu tespit, engelleme degil).
  assert.equal((await gate(k, 's-g', 'Write', { file_path: path.join(proj, 'src/a.js'), cwd: proj }, 9)).json.action, 'pass');
});

test('git tespiti: git deposu degilse acikca "depo_degil" denir, sessizce "temiz" sayilmaz', async (t) => {
  const proj = tmp('tuval-s9b-nogit-');
  const k = await kur(t);
  await planVeOnay(k, 's-n', ['a.js'], proj);
  const v = await k.ui('GET', '/api/sessions/s-n');
  assert.equal(v.json.uygulama.gitTespiti, 'depo_degil');
});

test('kalicilik: onay olayi yazilip model kaydedilemediyse yuklemede onay sayilmaz ve kayda gecer (fail-closed)', async (t) => {
  const dir = tmp('tuval-s9b-cokme-');
  const k1 = await kur(t, { dataDir: dir });
  const r = await k1.call('POST', '/api/plan', { session_id: 's-c', summary: 's', items: [{ id: 'a', title: 'A', text: 'a' }] });
  await k1.kapat();
  // Cokme benzetimi: onay olayi diske dustu, model.json dusmedi.
  const evf = path.join(dir, 'events.jsonl');
  const seq = Math.max(...fs.readFileSync(evf, 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq)) + 1;
  fs.appendFileSync(evf, JSON.stringify({ seq, ts: new Date().toISOString(), session_id: 's-c', type: 'decision_approved', revision: r.json.revision, actor: 'ui' }) + '\n');
  const k2 = await kur(t, { dataDir: dir });
  const v = await k2.ui('GET', '/api/sessions/s-c');
  assert.equal(v.json.phase, 'awaiting_approval', 'model esastir: onay kaydedilmediyse kapi kapali');
  const ev = await k2.ui('GET', '/api/events');
  const kayit = (ev.json.events || ev.json).find((e) => e.type === 'approval_not_persisted');
  assert.ok(kayit, 'tutarsizlik olay gunlugune yazilmali');
  assert.equal(kayit.revision, r.json.revision);
  // Ikinci yuklemede ayni tutarsizlik tekrar yazilmaz.
  await k2.kapat();
  const k3 = await kur(t, { dataDir: dir });
  const ev3 = await k3.ui('GET', '/api/events');
  assert.equal((ev3.json.events || ev3.json).filter((e) => e.type === 'approval_not_persisted').length, 1);
});

test('kalicilik: ret olayi yazilip model kaydedilemediyse yuklemede ret uygulanir (kapi acik kalmaz)', async (t) => {
  const dir = tmp('tuval-s9b-ret-');
  const k1 = await kur(t, { dataDir: dir });
  await planVeOnay(k1, 's-r', ['a.js'], '/proj');
  await k1.kapat();
  const evf = path.join(dir, 'events.jsonl');
  const seq = Math.max(...fs.readFileSync(evf, 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq)) + 1;
  fs.appendFileSync(evf, JSON.stringify({ seq, ts: new Date().toISOString(), session_id: 's-r', type: 'decision_rejected', revision: 1, actor: 'ui' }) + '\n');
  const k2 = await kur(t, { dataDir: dir });
  const g = await gate(k2, 's-r', 'Write', { file_path: '/proj/a.js', cwd: '/proj' }, 1);
  assert.equal(g.json.action, 'deny');
  assert.equal(g.json.code, 'rejected');
  const ev = await k2.ui('GET', '/api/events');
  assert.ok((ev.json.events || ev.json).some((e) => e.type === 'rejection_recovered'));
});

test('once goruntusu: yazma isareti modelde kalici; son 500 olay disina dussede kaybolmaz', async (t) => {
  const dir = tmp('tuval-s9b-yaz-');
  const k1 = await kur(t, { dataDir: dir });
  await k1.call('POST', '/api/event', { session_id: 's-w', type: 'write_done', tool: 'Write', file: '/p/a.js' });
  for (let i = 0; i < 520; i++) await k1.call('POST', '/api/event', { session_id: 's-diger', type: 'stop' });
  await k1.kapat();
  const k2 = await kur(t, { dataDir: dir });
  const v = await k2.ui('GET', '/api/sessions/s-w');
  assert.equal(v.json.written, true, 'yeniden baslatmadan sonra da "bu oturumda yazildi" bilinmeli');
});

test('CLI: --siki-bash ya da TUVAL_SIKI_BASH=1 servisi siki Bash moduyla baslatir; varsayilan kapali', () => {
  const cli = require('../cli');
  assert.match(cli.helpText(), /--siki-bash/);
  assert.equal(cli.appOptions(new Set(['--siki-bash']), {}).strictBash, true);
  assert.equal(cli.appOptions(new Set(), { TUVAL_SIKI_BASH: '1' }).strictBash, true);
  assert.equal(cli.appOptions(new Set(), {}).strictBash, false);
});

test('hook: Codex apply_patch yamasindaki yollar ajanin klasorune gore mutlak file_paths olarak kapiya gider', async () => {
  const http = require('http');
  const { spawn } = require('child_process');
  let govde = null;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/api/gate') govde = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ action: 'deny', code: 'out_of_plan', reason: 'test' }));
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const cwd = tmp('tuval-s9b-hook-');
  try {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'hook.js')], {
      env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:' + srv.address().port, TUVAL_TOKEN: 't', TUVAL_DATA: tmp('tuval-s9b-hd-') }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's-h', cwd, tool_name: 'apply_patch', tool_use_id: 'u1',
      tool_input: { command: '*** Begin Patch\n*** Update File: web/a.js\n@@\n-a\n+b\n*** Add File: ' + path.join(cwd, 'mutlak.txt') + '\n+x\n*** End Patch' } }));
    await new Promise((ok) => child.on('close', ok));
    assert.ok(govde, 'kapiya istek gitmeli; cikti: ' + out);
    assert.equal(govde.tool_name, 'apply_patch');
    assert.deepEqual(govde.file_paths, [path.join(cwd, 'web/a.js'), path.join(cwd, 'mutlak.txt')]);
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny');
  } finally { await new Promise((ok) => srv.close(ok)); }
});
