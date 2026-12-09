'use strict';
// Tasarim taslagi kapi istisnasi: ajan onaydan ONCE yalniz Tuval veri klasorundeki oturuma ozel taslak klasorune
// <sayfa-id>.html / ortak.css yazabilir. Proje dosyasi, alt klasor, symlink, baska oturum ve Tuval anahtari kapida kalir.
// Sahte servis gate isteginde "beklet/ret" doner: istisna disindaki her yazma reddedilmeli.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const prototip = require('../prototip');
const { normalize } = require('../plan-core');

const HOOK = path.join(__dirname, '..', 'hook.js');
const TOKEN = 'test-token-only';
const SID = 'tasarim-sess-1';

async function fakeService() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      // Kapi: plan onayli degil -> ret (bekletmeden).
      if (req.url === '/api/gate') return res.end(JSON.stringify({ action: 'deny', reason: 'TUVAL: plan onayli degil (test)' }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: 'http://127.0.0.1:' + server.address().port, calls, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
}
function runHook(payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK], { env: Object.assign({}, process.env, { TUVAL_TOKEN: TOKEN, TUVAL_GATE_WAIT_MS: '1000' }, env), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('hook zaman asimi')); }, 20000);
    child.on('close', () => { clearTimeout(timer); resolve(out ? JSON.parse(out) : null); });
    child.stdin.end(JSON.stringify(payload));
  });
}
const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;

test('taslak klasorune yazma kapi disi; digerleri kapida kalir', async (t) => {
  if (process.platform === 'win32') return t.skip('symlink izni gerektirir');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-taslak-veri-'));
  const proje = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-taslak-proje-'));
  const svc = await fakeService();
  t.after(async () => { await svc.close(); fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(proje, { recursive: true, force: true }); });
  const env = { TUVAL_DATA: data, TUVAL_URL: svc.url };
  fs.writeFileSync(path.join(data, 'token'), TOKEN);

  // UserPromptSubmit klasoru olusturur ve yolu ajana bildirir.
  const pr = await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: proje, prompt: 'portfolyo yap' }, env);
  const draft = prototip.draftDirFor(data, SID);
  assert.ok(fs.statSync(draft).isDirectory());
  assert.ok(pr.hookSpecificOutput.additionalContext.includes(draft.replace(/\\/g, '/') + '/ortak.css'), 'taslak yolu baglamda');

  const pre = (tool, file, sid = SID) => runHook({ hook_event_name: 'PreToolUse', session_id: sid, cwd: proje, tool_name: tool, tool_input: { file_path: file, content: '<h1>x</h1>' } }, env);
  for (const [tool, f] of [['Write', 'ana-sayfa.html'], ['Write', 'ortak.css'], ['Edit', 'hakkimda.html'], ['MultiEdit', 'iletisim.html']]) {
    assert.equal(decision(await pre(tool, path.join(draft, f))), 'allow', tool + ' ' + f + ' izinli olmali');
  }
  const gateBefore = svc.calls.filter((c) => c.url === '/api/gate').length;
  assert.equal(gateBefore, 0, 'taslak yazimi kapiya hic gitmez');

  fs.mkdirSync(path.join(draft, 'alt'));
  fs.symlinkSync(path.join(proje, 'index.html'), path.join(draft, 'bag.html'));
  fs.writeFileSync(path.join(proje, 'gercek.html'), 'x');
  fs.linkSync(path.join(proje, 'gercek.html'), path.join(draft, 'sert.html'));
  const otherDraft = prototip.ensureDraftDir(data, 'baska-oturum');
  const denied = [
    ['proje dosyasi', 'Write', path.join(proje, 'index.html')],
    ['alt klasor', 'Write', path.join(draft, 'alt', 'x.html')],
    ['symlink', 'Write', path.join(draft, 'bag.html')],
    ['sert baglanti', 'Write', path.join(draft, 'sert.html')],
    ['izinsiz ad', 'Write', path.join(draft, 'betik.js')],
    ['buyuk harf', 'Write', path.join(draft, 'Ana.html')],
    ['ust dizin', 'Write', draft + '/../' + path.basename(draft) + '/ana.html'],
    ['goreli yol', 'Write', 'ana-sayfa.html'],
    ['Tuval anahtari', 'Write', path.join(data, 'token')],
    ['baska oturumun taslagi', 'Write', path.join(otherDraft, 'ana.html')],
    ['Bash araci', 'Bash', path.join(draft, 'ana.html')],
  ];
  for (const [why, tool, f] of denied) {
    const r = await pre(tool, f);
    assert.notEqual(decision(r), 'allow', why + ' izinli OLMAMALI');
  }
  assert.ok(svc.calls.filter((c) => c.url === '/api/gate').length >= denied.length - 1, 'istisna disi yazmalar kapiya gider');

  // PostToolUse: taslak yazimi uygulama yazimi (write_done) sayilmaz; proje yazimi sayilir.
  const n0 = svc.calls.filter((c) => c.body && c.body.type === 'write_done').length;
  await runHook({ hook_event_name: 'PostToolUse', session_id: SID, cwd: proje, tool_name: 'Write', tool_input: { file_path: path.join(draft, 'ana-sayfa.html') } }, env);
  assert.equal(svc.calls.filter((c) => c.body && c.body.type === 'write_done').length, n0);
  await runHook({ hook_event_name: 'PostToolUse', session_id: SID, cwd: proje, tool_name: 'Write', tool_input: { file_path: path.join(proje, 'gercek.html') } }, env);
  assert.equal(svc.calls.filter((c) => c.body && c.body.type === 'write_done').length, n0 + 1);
});

test('plan taslak klasorundeki sayfalari ve ortak CSS\'i okur; eksik sayfa acik hata', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-taslak-yukle-'));
  try {
    const d = prototip.ensureDraftDir(data, SID);
    fs.writeFileSync(path.join(d, 'ana-sayfa.html'), '<h1 data-tuval="hero">Elif\'in işleri</h1>');
    fs.writeFileSync(path.join(d, 'ortak.css'), 'h1{color:#c2410c}');
    const plan = normalize({ summary: 's', items: [{ id: 'hero', title: 't', text: 'x' }], prototype: { pages: [{ id: 'ana-sayfa', title: 'Ana Sayfa' }] } });
    const full = prototip.loadDraft(data, SID, plan.prototype);
    assert.equal(full.pages[0].html, '<h1 data-tuval="hero">Elif\'in işleri</h1>');
    assert.equal(full.css, 'h1{color:#c2410c}');
    assert.equal(prototip.validate(full), null);
    // Satir ici html verilen sayfa dosyadan okunmaz (MCP yolu).
    assert.equal(prototip.loadDraft(data, SID, { pages: [{ id: 'ana-sayfa', title: 'A', html: '<p>satir ici</p>' }] }).pages[0].html, '<p>satir ici</p>');
    assert.throws(() => prototip.loadDraft(data, SID, { pages: [{ id: 'yok', title: 'Y' }] }), /Tasarim sayfasi bulunamadi: .*yok\.html/);
    assert.throws(() => prototip.loadDraft(data, 'baska', { pages: [{ id: 'ana-sayfa', title: 'A' }] }), /bulunamadi|yok ya da gecersiz/, 'baska oturumun taslagi okunmaz');
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test('plan.json taslaktan gonderilir: Turkce kesme isareti bozulmaz; --from-draft yalniz bu oturum icin kapi disi', async (t) => {
  if (process.platform === 'win32') return t.skip('symlink izni gerektirir');
  const { createApp } = require('../server');
  const { request } = require('../common');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-plan-json-'));
  const app = createApp({ dataDir: data, token: TOKEN, uiToken: 'TEST-ONLY-ui' });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(data, { recursive: true, force: true }); });
  const env = { TUVAL_DATA: data, TUVAL_URL: base };
  const draft = prototip.ensureDraftDir(data, SID);
  const PLAN = path.join(__dirname, '..', 'plan.js');

  // Hook: plan.json Write izinli; --from-draft ile plan.js cagrisi bu oturum icin kapi disi, baska oturum icin degil.
  const pre = (tool, input, sid = SID) => runHook({ hook_event_name: 'PreToolUse', session_id: sid, cwd: data, tool_name: tool, tool_input: input }, env);
  assert.equal(decision(await pre('Write', { file_path: path.join(draft, 'plan.json'), content: '{}' })), 'allow');
  assert.equal(decision(await pre('Bash', { command: `node ${PLAN} --session ${SID} --from-draft` })), 'allow');
  assert.notEqual(decision(await pre('Bash', { command: `node ${PLAN} --session baska-oturum --from-draft` })), 'allow');

  fs.writeFileSync(path.join(draft, 'plan.json'), JSON.stringify({ summary: "Kadıköy'deki dükkân için site", items: [{ id: 'baslik', kind: 'component', title: "Kuytu Kahve'ye hoş geldiniz", text: "Başlık: 'Kadıköy'ün kuytusunda'", files: ['index.html'] }] }));
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [PLAN, '--session', SID, '--cwd', data, '--from-draft'], { env: Object.assign({}, process.env, env, { TUVAL_TOKEN: TOKEN, TUVAL_PLAN_WAIT_MS: '1000' }), stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; child.stdout.on('data', (d) => { o += d; }); child.stderr.on('data', (d) => { o += d; });
    child.on('close', () => resolve(o));
  });
  assert.match(out, /Henuz onay yok|onay/i, out);
  const st = await request('GET', '/api/sessions/' + SID, undefined, { baseUrl: base, token: 'TEST-ONLY-ui', timeoutMs: 5000 });
  assert.equal(st.json.summary, "Kadıköy'deki dükkân için site");
  assert.equal(st.json.decisions[0].title, "Kuytu Kahve'ye hoş geldiniz");
  // Taslak yoksa acik hata, plan gonderilmez.
  const other = await new Promise((resolve) => {
    const child = spawn(process.execPath, [PLAN, '--session', 'taslaksiz-1', '--from-draft'], { env: Object.assign({}, process.env, env, { TUVAL_TOKEN: TOKEN }), stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; child.stderr.on('data', (d) => { o += d; }); child.on('close', (code) => resolve({ code, o }));
  });
  assert.equal(other.code, 1);
  assert.match(other.o, /plan\.json okunamadi/);
});
