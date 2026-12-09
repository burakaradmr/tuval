'use strict';
// Codex bagimsiz denetiminin (2026-11-10) buldugu kacaklarin regresyon testleri.
// KATEGORI: bilesen (gercek hook.js, servis YOK). Servis kapaliyken kapiya giden her cagri "deny" doner;
// muaf sayilan cagri ise bos cikti (ya da plan.js icin allow) doner. Yani "deny" = artik muaf degil.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hook.js');
const PLAN = path.join(__dirname, '..', 'plan.js').replace(/\\/g, '/');

function hook(tool, input) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'denetim-1', cwd: process.cwd(), tool_name: tool, tool_use_id: 't', tool_input: input }),
    env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:9', TUVAL_TOKEN: 'x', TUVAL_GATE_WAIT_MS: '1000' }),
    encoding: 'utf8',
  });
  const out = r.stdout.trim();
  const dec = out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
  return dec; // 'deny' | 'allow' | null (karar yok = muaf)
}
const bash = (command) => hook('Bash', { command });
const ps = (command) => hook('PowerShell', { command });

test('ters egik cizgiyle tirnak kacisi muafiyet vermez (bulgu 1)', () => {
  assert.equal(bash("echo \\' ; touch escaped.txt ; echo \\'"), 'deny');
  assert.equal(bash("cat \\' ; node -e 1 ; cat \\'"), 'deny');
  assert.equal(bash('ls a\\ b'), 'deny');
});

test('echo artik muaf degil; yol iceren komut adi muaf degil (bulgu 3)', () => {
  assert.equal(bash('echo merhaba'), 'deny');
  assert.equal(bash('./ls'), 'deny');
  assert.equal(bash('C:/x/cat dosya.txt'), 'deny');
  assert.equal(bash(`./node "${PLAN}" --help`), 'deny');
  assert.equal(bash(`C:/sahte/node "${PLAN}" --wait --session s1`), 'deny');
});

test('git: diff/show ve bilinmeyen bayraklar muaf degil (bulgu 4)', () => {
  assert.equal(bash('git diff --no-index --ext-dif a b'), 'deny');
  assert.equal(bash('git show HEAD'), 'deny');
  assert.equal(bash('git log --output=x'), 'deny');
  assert.equal(bash('git status --short'), null);
  assert.equal(bash('git log --oneline -5'), null);
});

test('plan.js --url muaf degil (bulgu 8); gecerli plan cagrisi hala izinli', () => {
  assert.equal(bash(`node "${PLAN}" --session s1 --url http://127.0.0.1:9999 --wait`), 'deny');
  assert.equal(bash(`node "${PLAN}" --session denetim-1 --wait`), 'allow');
});

test('Tuval veri klasoru ve anahtar dosyasi salt-okunur muafiyetle okunamaz (bulgu 2)', () => {
  assert.equal(bash('cat src/data/token'), 'deny');
  assert.equal(ps('Get-Content C:/Users/kullanici/Desktop/tuval/src/data/token'), 'deny');
  assert.equal(bash('cat README.md'), null);
});

test('WebFetch kapida (yerel onay ucuna istek atilamasin)', () => {
  assert.equal(hook('WebFetch', { url: 'http://127.0.0.1:7788/', prompt: 'x' }), 'deny');
});

test('cok satirli plan JSON tek tirnak icinde muaf; tirnak disi satir sonu muaf degil (Burak gercek proje denemesi)', () => {
  const json = '{\n  "summary": "s",\n  "items": [{"id": "a", "kind": "feature", "title": "A", "text": "A olur."}]\n}';
  assert.equal(bash(`node "${PLAN}" --session denetim-1 --json '${json}'`), 'allow');
  assert.equal(bash(`node "${PLAN}" --session denetim-1 --wait\ntouch x`), 'deny');
  assert.equal(bash("cat 'a\nb'"), null, 'tek tirnak icindeki satir sonu duz metin');
  assert.equal(bash('cat a\nrm b'), 'deny');
});

test('Tuval MCP plan araclari: yalniz tam ad ve kendi oturumu icin izin', () => {
  const mcp = (tool, input) => hook(tool, input);
  assert.equal(mcp('mcp__plugin_tuval_tuval__tuval_plan', { session_id: 'denetim-1', items: [] }), 'allow');
  assert.equal(mcp('mcp__tuval__tuval_bekle', { session_id: 'denetim-1' }), 'allow');
  assert.equal(mcp('mcp__plugin_tuval_tuval__tuval_plan', { session_id: 'baska-oturum', items: [] }), 'deny');
  assert.equal(mcp('mcp__plugin_tuval_tuval__tuval_plan', { items: [] }), 'deny');
  assert.equal(mcp('mcp__plugin_tuval_tuval__tuval_planX', { session_id: 'denetim-1' }), 'deny', 'benzer ad muaf degil');
  assert.equal(mcp('mcp__sahte__tuval_plan', { session_id: 'denetim-1' }), 'deny', 'baska sunucunun ayni adli araci muaf degil');
});

// Gemini 4 Argon bagimsiz denetimi (2026-11-11) regresyonlari
// Eklenti yalniz .tuval isaretli projede calisir: testler icin isaretli gecici proje.
const ISARETLI = (() => { const d = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'tuval-eklenti-')); require('fs').writeFileSync(path.join(d, '.tuval'), ''); return d; })();
function hookEklenti(tool, input) {
  const r = spawnSync(process.execPath, [HOOK, '--eklenti'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'denetim-1', cwd: ISARETLI, tool_name: tool, tool_use_id: 't', tool_input: input }),
    env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:9', TUVAL_TOKEN: 'x', TUVAL_GATE_WAIT_MS: '1000', CLAUDE_PROJECT_DIR: ISARETLI }),
    encoding: 'utf8',
  });
  const out = r.stdout.trim();
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
}

test('veri klasoru: goreli yol, .tuval klasoru ve sonda nokta ile okunamaz (Gemini 1)', () => {
  assert.equal(bash('cat ../../.tuval/data/model.json'), 'deny');
  assert.equal(bash('cat ~/.tuval/data/token'), 'deny', 'tilde zaten muaf degil');
  assert.equal(ps(String.raw`type ..\..\.tuval\data\token.`), 'deny');
  assert.equal(bash('cat notlar.txt'), null);
});

test('eklenti kipinde yalniz eklentinin ad alani muaf (Gemini 4)', () => {
  assert.equal(hookEklenti('mcp__plugin_tuval_tuval__tuval_plan', { session_id: 'denetim-1', items: [] }), 'allow');
  assert.equal(hookEklenti('mcp__tuval__tuval_plan', { session_id: 'denetim-1', items: [] }), 'deny', 'projedeki tuval adli baska sunucu');
  assert.equal(hook('mcp__tuval__tuval_plan', { session_id: 'denetim-1', items: [] }), 'allow', 'proje kurulumunda (eklentisiz) gecerli');
});

test('eklenti yalniz .tuval isaretli projede calisir; isaret yoksa karar vermez', () => {
  const os = require('os'); const fs = require('fs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-isaret-'));
  const run = (cwd) => {
    const r = spawnSync(process.execPath, [HOOK, '--eklenti'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'denetim-1', cwd, tool_name: 'Write', tool_use_id: 't', tool_input: { file_path: path.join(cwd, 'a.txt'), content: 'x' } }),
      env: Object.assign({}, process.env, { TUVAL_URL: 'http://127.0.0.1:9', TUVAL_TOKEN: 'x', TUVAL_GATE_WAIT_MS: '1000', CLAUDE_PROJECT_DIR: cwd }), encoding: 'utf8' });
    const o = r.stdout.trim(); return o ? JSON.parse(o).hookSpecificOutput.permissionDecision : null;
  };
  try {
    assert.equal(run(d), null, 'isaretsiz projede eklenti hicbir sey yapmaz');
    fs.writeFileSync(path.join(d, '.tuval'), '');
    assert.equal(run(d), 'deny', 'isaretli projede kapi calisir (servis yok -> kapali-basarisiz)');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('Windows cmd %VAR% genisletmesi muafiyet vermez (guvenlik-kapisi duzeltmesi)', () => {
  assert.equal(bash('type %USERPROFILE%\\.tuval\\data\\token'), 'deny');
  assert.equal(bash('dir %APPDATA%'), 'deny');
  assert.equal(ps('type $env:USERPROFILE\\.tuval\\data\\token'), 'deny');
});
