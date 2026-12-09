'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createApp } = require('../server');
const { codexKur, pluginFiles } = require('../codex-kur');
const { setupProject, disableProject } = require('../cli');

test('hook.js --codex kipi tuval_plan icin permissionDecision:allow yerine bos {} doner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-codex-hook-'));
  try {
    fs.writeFileSync(path.join(dir, '.tuval'), '# test');
    const r = spawnSync(process.execPath, [path.join(__dirname, '../hook.js'), '--codex'], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'codex-hook-test',
        cwd: dir,
        tool_name: 'mcp__tuval__tuval_plan',
        tool_input: { session_id: 'codex-hook-test', items: [{ id: 'a', kind: 'component', title: 'A', text: 'B', files: ['index.html'] }] },
      }),
      encoding: 'utf8',
      env: { ...process.env, TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: dir },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '{}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp oturum klasorundeki index.html icin localhost sormadan otomatik statik onizleme sunar ve traversal engeller', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-data-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-st-proj-'));
  fs.writeFileSync(path.join(projDir, 'index.html'), '<!doctype html><h1>Statik</h1>');
  let capturedUrl = null;
  const app = createApp({
    dataDir,
    maxWaitMs: 5000,
    previewCapture: async ({ url, auth }) => {
      capturedUrl = url;
      const res = await fetch(url, { headers: { [auth.header]: auth.key } });
      assert.equal(res.status, 200);
      const travStatus = await new Promise((ok, bad) => {
        const u = new URL(url);
        require('node:http').get({ host: u.hostname, port: u.port, path: '/../package.json', headers: { [auth.header]: auth.key } }, (r) => { r.resume(); ok(r.statusCode); }).on('error', bad);
      });
      assert.equal(travStatus, 403);
      return { png: Buffer.from('PNG'), boxes: {}, width: 800, height: 600, url, title: 'Statik' };
    },
  });
  const port = await app.listen(0);
  try {
    const key = new URL(app.getSetupUrl()).searchParams.get('key');
    const setupRes = await fetch(`http://127.0.0.1:${port}/bootstrap?key=${key}`, { redirect: 'manual' });
    const uiKey = JSON.parse((await setupRes.text()).match(/setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]);

    await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tuval-token': app.token },
      body: JSON.stringify({ session_id: 'st-1', cwd: projDir, prompt: 'test' }),
    });
    await fetch(`http://127.0.0.1:${port}/api/sessions/st-1/preview`, { headers: { 'x-tuval-ui': uiKey } });

    let meta = {};
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 60));
      meta = await (await fetch(`http://127.0.0.1:${port}/api/sessions/st-1/preview`, { headers: { 'x-tuval-ui': uiKey } })).json();
      if (meta.live) break;
    }
    assert.ok(capturedUrl && capturedUrl.startsWith('http://127.0.0.1:'));
    assert.equal(meta.live.width, 800);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('codexKur gecerli marketplace ve platforma uygun kancalar olusturur, kaydi Codex CLI yapar', () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval codex '));
  const calls = [];
  const marketplaces = [];
  const run = args => {
    calls.push(args);
    if (args[2] === 'list') return { marketplaces };
    if (args[2] === 'add') marketplaces.push({ name: 'tuval-yerel', marketplaceSource: { sourceType: 'local', source: args.at(-1) } });
    return { version: '0.3.0' };
  };
  try {
    const configPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(configPath, 'model_reasoning_effort = "medium"\n');
    const first = codexKur({ codexHome, run });
    assert.deepEqual(codexKur({ codexHome, run }), first);
    const { marketplaceDir, pluginId } = first;
    assert.deepEqual(calls, [
      ['plugin', 'marketplace', 'list', '--json'],
      ['plugin', 'marketplace', 'add', '--json', marketplaceDir],
      ['plugin', 'add', '--json', 'tuval@tuval-yerel'],
      ['plugin', 'marketplace', 'list', '--json'],
      ['plugin', 'add', '--json', 'tuval@tuval-yerel'],
    ]);
    // Farkli metinsel yollar ayni fiziksel klasore isaret edebilir (macOS /var -> /private/var).
    // Gercek dizin alias'i ayni marketplace sayilmali ve ikinci kurulum engellenmemeli.
    if (process.platform !== 'win32') {
      const alias = path.join(codexHome, 'marketplace-alias');
      fs.symlinkSync(marketplaceDir, alias, 'dir');
      marketplaces[0].marketplaceSource = { sourceType: 'local', source: alias };
      assert.deepEqual(codexKur({ codexHome, run }), first);
      fs.unlinkSync(alias);
    }
    // Codex CLI bazen source yerine root doner. Ayni yerel kok yeniden kurulabilir.
    marketplaces[0] = { name: 'tuval-yerel', root: marketplaceDir, marketplaceSource: { sourceType: 'LocalPath' } };
    assert.deepEqual(codexKur({ codexHome, run }), first);
    marketplaces[0] = { name: 'tuval-yerel', marketplaceSource: { sourceType: 'local', source: marketplaceDir } };
    for (const source of [{sourceType:'local', source:path.join(codexHome,'old')}, {sourceType:'git', source:'https://example.org/other'}]) {
      marketplaces[0].marketplaceSource = source;
      assert.throws(() => codexKur({codexHome, run}), err => err.message.includes(source.source) && err.message.includes('marketplace remove'));
      assert.equal(calls.at(-1)[2], 'list');
    }
    marketplaces[0].marketplaceSource = { sourceType:'local', source:marketplaceDir };
    const peer = path.join(marketplaceDir,'.tuval-install-pid-' + process.ppid);
    fs.writeFileSync(peer,'');
    assert.throws(() => codexKur({codexHome,run}), /PID/);
    fs.unlinkSync(peer);
    const {stdout} = spawnSync(process.execPath,['-p','process.pid'],{encoding:'utf8'});
    fs.writeFileSync(path.join(marketplaceDir,'.tuval-install-pid-' + stdout.trim()),'');
    assert.deepEqual(codexKur({codexHome,run}), first);
    assert.equal(pluginId, 'tuval@tuval-yerel');
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'model_reasoning_effort = "medium"\n');
    const read = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
    const marketplace = read(marketplaceDir, '.agents', 'plugins', 'marketplace.json');
    assert.equal(marketplace.plugins.length, 1);
    const pluginDir = path.resolve(marketplaceDir, marketplace.plugins[0].source.path);
    const manifest = read(pluginDir, '.codex-plugin', 'plugin.json');
    assert.equal(manifest.name, 'tuval');
    const { hooks } = read(pluginDir, 'hooks', 'hooks.json');
    const hook = hooks.PreToolUse[0].hooks[0];
    assert.match(hook.command, /"\$PLUGIN_ROOT\/src\/hook\.js" --codex \|\| \{ echo '[^']+' >&2; exit 2; \}$/);
    assert.match(hooks.Stop[0].hooks[0].command, /"\$PLUGIN_ROOT\/src\/hook\.js" --codex$/);
    assert.match(hook.commandWindows, /\$env:PLUGIN_ROOT 'src\/hook\.js'\) --codex/);
    assert.match(hooks.PostToolUse[0].matcher, /apply_patch/);
    const { tuval } = read(pluginDir, manifest.mcpServers).mcpServers;
    assert.equal(tuval.command, process.execPath);
    assert.deepEqual(tuval.args, [path.join(pluginDir, 'src', 'mcp.js')]);
    assert.ok(fs.existsSync(tuval.args[0]));
    assert.ok(fs.existsSync(path.join(pluginDir, 'skills', 'tuval-plan', 'SKILL.md')));
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('Codex kancasi yalniz .tuval isaretli projede calisir ve tuval off ile susar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-codex-scope-'));
  let eventDir = dir;
  const call = (event, tool, session = 'codex-test') => {
    const result = spawnSync(process.execPath, [path.join(__dirname, '../hook.js'), '--codex'], {
      cwd: dir,
      input: JSON.stringify({
        hook_event_name: event,
        session_id: session,
        cwd: eventDir,
        tool_name: tool,
        tool_input: { session_id: session },
      }),
      encoding: 'utf8',
      env: { ...process.env, TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: dir },
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    const checkOff = () => {
      assert.equal(call('UserPromptSubmit'), '');
      assert.equal(call('PreToolUse', 'apply_patch', ''), '');
      assert.equal(call('PostToolUse', 'apply_patch'), '');
      assert.equal(call('Stop'), '');
    };
    checkOff();
    setupProject(dir);
    const prompt = JSON.parse(call('UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(prompt, /tuval_plan/);
    assert.match(prompt, /tuval_bekle/);
    assert.equal(JSON.parse(call('PreToolUse', 'apply_patch', '')).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(call('PreToolUse', 'mcp__tuval__tuval_plan'), '{}');
    assert.equal(call('PreToolUse', 'mcp__tuval__tuval_bekle'), '{}');
    eventDir = path.join(dir,'src','nested');
    fs.mkdirSync(eventDir,{recursive:true});
    assert.match(call('UserPromptSubmit'), /tuval_plan/);
    fs.writeFileSync(path.join(eventDir,'.git'),'gitdir: elsewhere');
    checkOff();
    fs.unlinkSync(path.join(eventDir,'.git'));
    assert.equal(disableProject(dir).removed, true);
    checkOff();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// S9 canli bulgusu B1: codex-kur eklentiye prototip.js'i kopyalamiyordu; kanca her cagrida "Cannot find module" ile
// cikis 1 verdi ve Codex 1'i engel saymadigi icin apply_patch/Bash plansiz gecti (fail-open).
test('B1: codex-kur kopyasindaki her goreli require kopyada var (require grafiginden)', () => {
  const files = pluginFiles();
  for (const f of ['hook.js', 'mcp.js', 'plan.js', 'plan-core.js', 'common.js', 'prototip.js']) assert.ok(files.includes(f), f);
  for (const f of files) {
    for (const m of fs.readFileSync(path.join(__dirname, '..', f), 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const dep = m[1].replace(/^\.\//, '');
      assert.ok(files.includes(path.extname(dep) ? dep : dep + '.js'), f + ' -> ' + m[1]);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-graf-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), "require('./b'); require('../disari');");
    fs.writeFileSync(path.join(dir, 'b.js'), '');
    assert.throws(() => pluginFiles(dir, ['a.js']), /src\/ disindaki/);
    fs.writeFileSync(path.join(dir, 'a.js'), "require('./yok');");
    assert.throws(() => pluginFiles(dir, ['a.js']), /gereken modul yok: src\/yok\.js/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('B1: codex-kur kurdugu eklenti kopyasinda PreToolUse komutu deny uretir; modul eksik/cokmede cikis 2', { skip: process.platform === 'win32' ? 'POSIX kabuk komutu' : false }, () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kurulu-'));
  const proje = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-kurulu-proje-'));
  const marketplaces = [];
  const run = (args) => {
    if (args[2] === 'list') return { marketplaces };
    if (args[2] === 'add') marketplaces.push({ name: 'tuval-yerel', marketplaceSource: { source: args.at(-1) } });
    return { version: '0.0.0' };
  };
  try {
    const { marketplaceDir } = codexKur({ codexHome, run });
    const pluginDir = path.join(marketplaceDir, 'plugins', 'tuval');
    // Codex kurulumu eklentiyi oldugu gibi onbellege kopyalar; testte ayni kopyayi bagimsiz bir klasore aliriz.
    const kurulu = path.join(codexHome, 'plugins', 'cache', 'tuval-yerel', 'tuval', '0.0.0');
    fs.cpSync(pluginDir, kurulu, { recursive: true });
    const pre = JSON.parse(fs.readFileSync(path.join(kurulu, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command;
    fs.writeFileSync(path.join(proje, '.tuval'), '# test');
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'kurulu-1', cwd: proje, tool_name: 'apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Add File: index.html\n+x\n*** End Patch' } });
    const calistir = () => spawnSync('sh', ['-c', pre], { cwd: kurulu, input, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PLUGIN_ROOT: kurulu, TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: path.join(proje, 'veri') } });
    let r = calistir();
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /Cannot find module/);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
    // Taslak dalina ozgu yardimci (prototip.js) eksik olsa bile kapi yasar: tembel yukleme, deny.
    fs.rmSync(path.join(kurulu, 'src', 'prototip.js'));
    r = calistir();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
    // Cekirdek modul eksik (ust duzey require cokmesi): Codex'in tek engel sinyali olan cikis 2 + stderr gerekcesi.
    fs.rmSync(path.join(kurulu, 'src', 'common.js'));
    r = calistir();
    assert.equal(r.status, 2);
    assert.match(r.stderr, /ENGELLENDI \(fail-closed\)/);
    // Sozdizimi hatasi ile cokme de engeldir.
    fs.writeFileSync(path.join(kurulu, 'src', 'hook.js'), 'bozuk(');
    r = calistir();
    assert.equal(r.status, 2);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(proje, { recursive: true, force: true });
  }
});

// ---------------- S9 lider karari: alintilama ve PowerShell sarmalayicisi ----------------
const ZOR_AD = "zor ad 'tirnak' $HOME `ters` $(echo x)";
test('alintilama: posixQuote/psQuote bosluk, tek tirnak, $ ve ters tirnakli yolu tek argumana cevirir (dize duzeyi)', () => {
  const { posixQuote, psQuote } = require('../codex-kur');
  assert.equal(posixQuote(ZOR_AD), "'zor ad '\\''tirnak'\\'' $HOME `ters` $(echo x)'");
  // PowerShell tek tirnakli dizede yalniz ' ozeldir ('' ile kacar); $ ve ` olduğu gibi kalir (genisletme yok).
  assert.equal(psQuote(ZOR_AD), "'zor ad ''tirnak'' $HOME `ters` $(echo x)'");
  assert.equal(psQuote("'"), "''''");
});

test('alintilama: zor adli klasordeki node ve eklenti kokuyle gercek sh komutu calisir (genisletme yok); bozuk kopya cikis 2', { skip: process.platform === 'win32' ? 'POSIX kabuk' : false }, () => {
  const { hookCommands, FAIL_REASON } = require('../codex-kur');
  const { hookCommand } = require('../install-codex');
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-alinti-'));
  const proje = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-alinti-proje-'));
  try {
    const zor = path.join(kok, ZOR_AD);
    fs.mkdirSync(path.join(zor, 'src'), { recursive: true });
    const node = path.join(zor, 'node');
    fs.symlinkSync(process.execPath, node);
    for (const f of fs.readdirSync(path.join(__dirname, '..'))) if (f.endsWith('.js')) fs.copyFileSync(path.join(__dirname, '..', f), path.join(zor, 'src', f));
    fs.writeFileSync(path.join(proje, '.tuval'), '# test');
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'alinti-1', cwd: proje, tool_name: 'apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Add File: index.html\n+x\n*** End Patch' } });
    const env = { ...process.env, PLUGIN_ROOT: zor, TUVAL_URL: 'http://127.0.0.1:1', TUVAL_DATA: path.join(proje, 'veri') };
    const sh = (cmd) => spawnSync('sh', ['-c', cmd], { cwd: proje, input, encoding: 'utf8', timeout: 15000, env });
    for (const cmd of [hookCommands(true, node).command, hookCommand('PreToolUse', { node, script: path.join(zor, 'src', 'hook.js'), platform: 'linux' })]) {
      const r = sh(cmd);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
    }
    assert.equal(fs.existsSync(path.join(proje, 'x')), false);
    fs.rmSync(path.join(zor, 'src', 'common.js'));
    for (const cmd of [hookCommands(true, node).command, hookCommand('PreToolUse', { node, script: path.join(zor, 'src', 'hook.js'), platform: 'linux' })]) {
      const r = sh(cmd);
      assert.equal(r.status, 2);
      assert.ok(r.stderr.includes(FAIL_REASON));
    }
    // node hic yok: yine 2.
    const r = sh(hookCommands(true, path.join(zor, 'yok-node')).command);
    assert.equal(r.status, 2);
  } finally {
    fs.rmSync(kok, { recursive: true, force: true });
    fs.rmSync(proje, { recursive: true, force: true });
  }
});

test('PowerShell sarmalayicisi: catch icinde dogrudan stderr + exit 2 ($LASTEXITCODE\'a guvenmez); proje kipi EncodedCommand ayni yapida', () => {
  const { hookCommands, psFailClosed, FAIL_REASON } = require('../codex-kur');
  const { hookCommand } = require('../install-codex');
  const reason = "[Console]::Error.WriteLine('" + FAIL_REASON + "'); exit 2";
  const w = hookCommands(true, 'C:\\Program Files\\node\\node.exe').commandWindows;
  assert.ok(w.includes('catch { ' + reason + ' }'), w);
  assert.ok(w.includes('if ($LASTEXITCODE -ne 0) { ' + reason + ' }'));
  assert.ok(w.endsWith('exit 0'));
  assert.ok(!/catch \{\s*\}/.test(w), 'bos catch yok');
  assert.equal(psFailClosed('X', 'R'), "try { X } catch { [Console]::Error.WriteLine('R'); exit 2 }; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('R'); exit 2 }; exit 0");
  const enc = hookCommand('PreToolUse', { node: "C:\\a b\\o'k\\node.exe", script: 'C:\\x\\hook.js', platform: 'win32' });
  const ps = Buffer.from(enc.split(' ').pop(), 'base64').toString('utf16le');
  assert.ok(ps.startsWith("try { & 'C:\\a b\\o''k\\node.exe' 'C:\\x\\hook.js' --codex } catch { " + reason + ' }'), ps);
  assert.ok(ps.endsWith('exit 0'));
});

test('codex-kur ciktisi: guncellemeden sonra kancalar "modified" olur, kapi calismaz, tuval doctor ile dogrula', () => {
  const { HOOK_REVIEW } = require('../codex-kur');
  assert.match(HOOK_REVIEW, /"modified"/);
  assert.match(HOOK_REVIEW, /kapi CALISMAZ/);
  assert.match(HOOK_REVIEW, /tuval doctor/);
});
