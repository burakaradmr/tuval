'use strict';
// tuval doctor testleri: gercek servis + gecici klasorler.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');
const { doctor, formatText } = require('../doctor');

const TOKEN = 'doctor-gizli-token-9f3a';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-doctor-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });
const get = (r, id) => r.kontroller.find((k) => k.id === id);

async function withApp(fn) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'token'), TOKEN);
  const app = createApp({ dataDir: dir, token: TOKEN, maxWaitMs: 500 });
  const port = await app.listen(0);
  try { await fn({ dir, baseUrl: 'http://127.0.0.1:' + port }); } finally {
    await app.close();
    rm(dir);
  }
}

test('doctor: servis kapali -> hata ve cozum', async () => {
  const dir = tmp(); const root = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'token'), TOKEN);
    const r = await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} });
    const s = get(r, 'servis');
    assert.equal(s.durum, 'hata');
    assert.match(s.cozum, /tuval/);
    assert.equal(r.exitCode, 1);
  } finally { rm(dir); rm(root); }
});

test('doctor: servis acik, dogru token -> ok', async () => {
  const root = tmp();
  try {
    await withApp(async ({ dir, baseUrl }) => {
      const r = await doctor({ root, dataDir: dir, baseUrl, env: {} });
      assert.equal(get(r, 'servis').durum, 'ok');
      assert.equal(get(r, 'token').durum, 'ok');
    });
  } finally { rm(root); }
});

test('doctor: yanlis token -> 401 mesaji', async () => {
  const root = tmp(); const kdir = tmp();
  try {
    fs.writeFileSync(path.join(kdir, 'token'), 'baska-token-123456');
    await withApp(async ({ baseUrl }) => {
      const r = await doctor({ root, dataDir: kdir, baseUrl, env: {} });
      const s = get(r, 'servis');
      assert.equal(s.durum, 'hata');
      assert.match(s.mesaj, /401/);
      assert.match(s.mesaj, /TUVAL_DATA/);
    });
  } finally { rm(root); rm(kdir); }
});

test('doctor: port baska uygulama (JSON degil) -> belirtir', async () => {
  const root = tmp(); const dir = tmp();
  const srv = http.createServer((q, s) => s.end('merhaba'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    fs.writeFileSync(path.join(dir, 'token'), TOKEN);
    const r = await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:' + srv.address().port, env: {} });
    assert.equal(get(r, 'servis').durum, 'hata');
    assert.match(get(r, 'servis').mesaj, /baska bir uygulama/);
  } finally { srv.close(); rm(root); rm(dir); }
});

test('doctor: .tuval yok -> uyari, var -> ok', async () => {
  const root = tmp(); const dir = tmp();
  try {
    const o = { root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} };
    assert.equal(get(await doctor(o), 'proje').durum, 'uyari');
    fs.writeFileSync(path.join(root, '.tuval'), '#');
    assert.equal(get(await doctor(o), 'proje').durum, 'ok');
  } finally { rm(root); rm(dir); }
});

test('doctor: settings.json var olmayan hook yolu -> hata; var olan -> ok', async () => {
  const root = tmp(); const dir = tmp();
  try {
    fs.mkdirSync(path.join(root, '.claude'));
    const yaz = (hook) => fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: '"node" "' + hook + '"', statusMessage: 'Tuval: PreToolUse' }] }] },
    }));
    const o = { root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} };
    yaz(path.join(root, 'yok', 'src', 'hook.js').replace(/\\/g, '/'));
    const k = get(await doctor(o), 'claude-hook');
    assert.equal(k.durum, 'hata');
    assert.match(k.mesaj, /yok/);
    yaz(path.resolve(__dirname, '..', 'hook.js').replace(/\\/g, '/'));
    assert.equal(get(await doctor(o), 'claude-hook').durum, 'ok');
  } finally { rm(root); rm(dir); }
});

test('doctor: bozuk .agents/hooks.json -> hata; eksik agy-hook.js -> hata', async () => {
  const root = tmp(); const dir = tmp();
  try {
    fs.mkdirSync(path.join(root, '.agents'));
    const f = path.join(root, '.agents', 'hooks.json');
    const o = { root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} };
    assert.equal(get(await doctor(o), 'antigravity').durum, 'bilgi');
    fs.writeFileSync(f, '{bozuk');
    assert.equal(get(await doctor(o), 'antigravity').durum, 'hata');
    fs.writeFileSync(f, JSON.stringify({ 'tuval-gate': { enabled: true, Stop: [{ type: 'command', command: 'node "' + path.join(root, 'yok', 'agy-hook.js') + '"' }] } }));
    assert.equal(get(await doctor(o), 'antigravity').durum, 'hata');
  } finally { rm(root); rm(dir); }
});

test('doctor: cikti token degerini icermez; --json parse edilir', async () => {
  const root = tmp();
  try {
    await withApp(async ({ dir, baseUrl }) => {
      const r = await doctor({ root, dataDir: dir, baseUrl, env: {} });
      const metin = formatText(r);
      assert.ok(!metin.includes(TOKEN));
      const json = JSON.stringify(r, null, 2);
      assert.ok(!json.includes(TOKEN));
      const back = JSON.parse(json);
      assert.ok(Array.isArray(back.kontroller));
      assert.ok(back.kontroller.every((k) => k.id && ['ok', 'uyari', 'hata', 'bilgi'].includes(k.durum) && k.mesaj));
      assert.match(metin, /\[OK\]/);
    });
  } finally { rm(root); }
});

test('doctor: eski Node surumu -> hata', async () => {
  const root = tmp(); const dir = tmp();
  try {
    const r = await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {}, nodeVersion: 'v20.1.0' });
    assert.equal(get(r, 'node').durum, 'hata');
  } finally { rm(root); rm(dir); }
});

test('doctor: goreli ve $CLAUDE_PROJECT_DIR hook yollari proje kokune gore cozulur', async () => {
  const dir = tmp(); const root = tmp();
  try {
    fs.mkdirSync(path.join(root, '.claude')); fs.mkdirSync(path.join(root, 'araclar', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'araclar', 'src', 'hook.js'), '');
    const ayar = (cmd) => fs.writeFileSync(path.join(root, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: cmd }] }] } }));
    // doctor baska bir klasorden calisirken de (process.cwd != root) proje kokune gore bulunmali.
    ayar('node araclar/src/hook.js');
    assert.equal(get(await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} }), 'claude-hook').durum, 'ok');
    ayar('node "$CLAUDE_PROJECT_DIR/araclar/src/hook.js"');
    assert.equal(get(await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} }), 'claude-hook').durum, 'ok');
    ayar('node eski-yer/src/hook.js'); // Tuval hook bicimi ama dosya yok
    assert.equal(get(await doctor({ root, dataDir: dir, baseUrl: 'http://127.0.0.1:1', env: {} }), 'claude-hook').durum, 'hata');
  } finally { rm(dir); rm(root); }
});

// ---------------- Codex kanca guveni ve calisma (S9 canli bulgusu B2; lider karari) ----------------
const { codexHooksList, kancaListesiAyikla } = require('../doctor');
function codexKurulu() {
  const { codexKur } = require('../codex-kur');
  const codexHome = tmp();
  const marketplaces = [];
  const run = (args) => {
    if (args[2] === 'list') return { marketplaces };
    if (args[2] === 'add') marketplaces.push({ name: 'tuval-yerel', marketplaceSource: { source: args.at(-1) } });
    return { version: '0.0.0' };
  };
  const { marketplaceDir } = codexKur({ codexHome, run });
  const kurulu = path.join(codexHome, 'plugins', 'cache', 'tuval-yerel', 'tuval', '0.0.0');
  fs.cpSync(path.join(marketplaceDir, 'plugins', 'tuval'), kurulu, { recursive: true });
  const sourcePath = path.join(kurulu, 'hooks', 'hooks.json');
  const pre = JSON.parse(fs.readFileSync(sourcePath, 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const liste = (trustStatus, command = pre, extra = {}) => async () => ({ exe: '/sahte/codex', hooks: [Object.assign({ key: 'tuval@tuval-yerel:hooks/hooks.json:pre_tool_use:0:0', eventName: 'preToolUse',
    pluginId: 'tuval@tuval-yerel', source: 'plugin', command, sourcePath, enabled: true, trustStatus }, extra)] });
  return { codexHome, kurulu, pre, liste, sourcePath };
}
const codexDoctor = (codexHome, root, codexHooks, extra = {}) => doctor(Object.assign({ root, env: { CODEX_HOME: codexHome }, baseUrl: 'http://127.0.0.1:1', codexHooks }, extra));

test('doctor codex: guvenilmemis/kapali kanca -> HATA (guvenilmemis kanca = kapi yok); komut ve betik ayri satir', { skip: process.platform === 'win32' }, async () => {
  const { codexHome, liste } = codexKurulu(); const root = tmp();
  try {
    for (const [durum, extra] of [['untrusted', {}], ['modified', {}], ['trusted', { enabled: false }]]) {
      const r = await codexDoctor(codexHome, root, liste(durum, undefined, extra));
      const g = get(r, 'codex-eklenti-guven');
      assert.equal(g.durum, 'hata', durum);
      assert.match(g.mesaj, /kapi yok/);
      assert.match(g.cozum, /\/hooks/);
      assert.equal(get(r, 'codex-eklenti-komut').durum, 'ok');
      assert.equal(get(r, 'codex-eklenti-betik').durum, 'ok');
      assert.match(get(r, 'codex-cli').mesaj, /\/sahte\/codex/);
    }
  } finally { rm(codexHome); rm(root); }
});

test('doctor codex: listedeki komut ASLA calistirilmaz; farkli komut/kaynak -> HATA ve betik denenmez', { skip: process.platform === 'win32' }, async () => {
  const { codexHome, liste, pre } = codexKurulu(); const root = tmp();
  const isaret = path.join(root, 'CALISTI');
  let deneme = 0;
  const say = () => { deneme++; return { status: 0, karar: 'deny' }; };
  try {
    const kotu = 'touch ' + JSON.stringify(isaret) + ' ; ' + pre;
    let r = await codexDoctor(codexHome, root, liste('trusted', kotu), { codexKancaDene: say });
    assert.equal(get(r, 'codex-eklenti-komut').durum, 'hata');
    assert.match(get(r, 'codex-eklenti-komut').mesaj, /beklenenden farkli/);
    assert.equal(get(r, 'codex-eklenti-betik'), undefined);
    // Gercek deneme fonksiyonuyla da: kotu komut calismaz.
    r = await codexDoctor(codexHome, root, liste('trusted', kotu));
    assert.equal(fs.existsSync(isaret), false, 'listeden gelen komut calistirilmamali');
    // Eski (S9 oncesi, sarmalayicisiz) komut da reddedilir.
    r = await codexDoctor(codexHome, root, liste('trusted', pre.replace(/ \|\| \{.*\}$/, '')), { codexKancaDene: say });
    assert.equal(get(r, 'codex-eklenti-komut').durum, 'hata');
    // Kaynak eklenti onbelleginin disinda.
    const disari = path.join(root, 'hooks', 'hooks.json'); fs.mkdirSync(path.dirname(disari)); fs.writeFileSync(disari, '{}');
    r = await codexDoctor(codexHome, root, liste('trusted', pre, { sourcePath: disari }), { codexKancaDene: say });
    assert.match(get(r, 'codex-eklenti-komut').mesaj, /onbelleginde degil/);
    // Baska eklenti kimligi.
    r = await codexDoctor(codexHome, root, liste('trusted', pre, { pluginId: 'baska@x' }), { codexKancaDene: say });
    assert.equal(get(r, 'codex-eklenti-komut').durum, 'hata');
    assert.equal(deneme, 0);
  } finally { rm(codexHome); rm(root); }
});

test('doctor codex: dogrulanmis kopya betik denemesi deny -> ok; bozuk kopya -> HATA (betik), asgari ortam (sir devredilmez)', { skip: process.platform === 'win32' }, async () => {
  const { codexHome, kurulu, liste } = codexKurulu(); const root = tmp();
  const eski = process.env.TUVAL_TOKEN;
  process.env.TUVAL_TOKEN = 'doctor-sizmamali-anahtar';
  try {
    let r = await codexDoctor(codexHome, root, liste('trusted'));
    assert.equal(get(r, 'codex-eklenti-guven').durum, 'ok');
    assert.equal(get(r, 'codex-eklenti-komut').durum, 'ok');
    assert.equal(get(r, 'codex-eklenti-betik').durum, 'ok', get(r, 'codex-eklenti-betik').mesaj);
    // Asgari ortam: betik TUVAL_TOKEN gormez (gorseydi bu degerle istek atardi). Ortami yazdiran sahte betikle olc.
    const hook = path.join(kurulu, 'src', 'hook.js');
    const asil = fs.readFileSync(hook);
    fs.writeFileSync(hook, "process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision: process.env.TUVAL_TOKEN ? 'allow' : 'deny'}}))");
    r = await codexDoctor(codexHome, root, liste('trusted'));
    assert.equal(get(r, 'codex-eklenti-betik').durum, 'ok', 'TUVAL_TOKEN betige devredilmemeli');
    fs.writeFileSync(hook, asil);
    fs.rmSync(path.join(kurulu, 'src', 'common.js'));
    r = await codexDoctor(codexHome, root, liste('trusted'));
    assert.equal(get(r, 'codex-eklenti-betik').durum, 'hata');
    assert.match(get(r, 'codex-eklenti-betik').mesaj, /Cannot find module/);
  } finally {
    if (eski === undefined) delete process.env.TUVAL_TOKEN; else process.env.TUVAL_TOKEN = eski;
    rm(codexHome); rm(root);
  }
});

test('doctor codex: proje kipi (install-codex) ayri dogrulanir: beklenen komut ok, betik deny', { skip: process.platform === 'win32' }, async () => {
  const { install, hookCommand } = require('../install-codex');
  const root = tmp(); const codexHome = tmp();
  try {
    const { hooksFile } = install(root);
    const liste = (command) => async () => ({ exe: '/sahte/codex', hooks: [{ eventName: 'preToolUse', source: 'project', statusMessage: 'Tuval: PreToolUse', command,
      sourcePath: hooksFile, enabled: true, trustStatus: 'trusted' }] });
    let r = await codexDoctor(codexHome, root, liste(hookCommand('PreToolUse')));
    assert.equal(get(r, 'codex-proje-komut').durum, 'ok');
    assert.equal(get(r, 'codex-proje-betik').durum, 'ok', get(r, 'codex-proje-betik').mesaj);
    r = await codexDoctor(codexHome, root, liste(hookCommand('PreToolUse') + ' ; echo ek'));
    assert.equal(get(r, 'codex-proje-komut').durum, 'hata');
    assert.equal(get(r, 'codex-proje-betik'), undefined);
  } finally { rm(codexHome); rm(root); }
});

test('doctor codex: kanca listesi okunamazsa guven kaydi yoksa HATA, varsa uyari (dogrulanamadi)', async () => {
  const { codexHome } = codexKurulu(); const root = tmp();
  const hata = async () => { throw new Error('codex yok'); };
  try {
    let r = await codexDoctor(codexHome, root, hata);
    assert.equal(get(r, 'codex-kanca-guven').durum, 'hata');
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[hooks.state."tuval@tuval-yerel:hooks/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:x"\n');
    r = await codexDoctor(codexHome, root, hata);
    assert.equal(get(r, 'codex-kanca-guven').durum, 'uyari');
  } finally { rm(codexHome); rm(root); }
});

test('doctor codex: hooks/list yaniti dogrulanir (null/beklenmeyen bicim istisnasiz hata), cikti siniri ve zaman asiminda surec agaci olur', { skip: process.platform === 'win32' }, async () => {
  for (const bad of [null, {}, { data: null }, { data: [null] }, { data: [{ hooks: 'x' }] }]) assert.throws(() => kancaListesiAyikla(bad), /beklenen bicimde degil/);
  assert.deepEqual(kancaListesiAyikla({ data: [{ hooks: [null, { eventName: 'preToolUse', command: 5, enabled: 'evet' }] }] }), [{ key: null, eventName: 'preToolUse', pluginId: null, source: null, command: null, sourcePath: null, statusMessage: null, trustStatus: null, enabled: false }]);
  const dir = tmp();
  try {
    const sahte = (ad, govde) => { const f = path.join(dir, ad); fs.writeFileSync(f, '#!' + process.execPath + '\n' + govde); fs.chmodSync(f, 0o755); return f; };
    // null satiri, bozuk satir, sonra gecerli yanitlar.
    const iyi = sahte('iyi', "const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const j=JSON.parse(l);" +
      "if(j.id===1){console.log('null');console.log('{bozuk');console.log(JSON.stringify({id:1,result:{}}));}" +
      "if(j.id===2)console.log(JSON.stringify({id:2,result:{data:[{cwd:'/',hooks:[{eventName:'preToolUse',trustStatus:'trusted',enabled:true}]}]}}));});");
    const r = await codexHooksList(dir, dir, { exe: iyi, timeoutMs: 10000 });
    assert.equal(r.exe, iyi);
    assert.equal(r.hooks[0].trustStatus, 'trusted');
    const nullSonuc = sahte('null', "require('readline').createInterface({input:process.stdin}).on('line',l=>{const j=JSON.parse(l);console.log(JSON.stringify({id:j.id,result:null}));});");
    await assert.rejects(codexHooksList(dir, dir, { exe: nullSonuc, timeoutMs: 10000 }), /beklenen bicimde degil/);
    const buyuk = sahte('buyuk', "const s='x'.repeat(1<<20);for(let i=0;i<6;i++)process.stdout.write(s);setInterval(()=>{},1000);");
    await assert.rejects(codexHooksList(dir, dir, { exe: buyuk, timeoutMs: 10000 }), /siniri asti/);
    const pidDosya = path.join(dir, 'torun.pid');
    const asili = sahte('asili', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});" +
      "require('fs').writeFileSync(" + JSON.stringify(pidDosya) + ",String(c.pid));setInterval(()=>{},1000);");
    await assert.rejects(codexHooksList(dir, dir, { exe: asili, timeoutMs: 1500 }), /yanit vermedi/);
    const torun = Number(fs.readFileSync(pidDosya, 'utf8'));
    let yasiyor = true;
    for (let i = 0; i < 40 && yasiyor; i++) { try { process.kill(torun, 0); await new Promise((ok) => setTimeout(ok, 50)); } catch { yasiyor = false; } }
    assert.equal(yasiyor, false, 'zaman asiminda torun surec de olmeli');
    await assert.rejects(codexHooksList(dir, dir, { exe: null }), /bulunamadi/);
  } finally { rm(dir); }
});
