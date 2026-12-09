'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let ext;
before(async () => { ext = (await import('../../omp/tuval.mjs'))._test; });

test('omp write girdisi Claude Write bicimine cevrilir', () => {
  assert.deepStrictEqual(ext.mapInput('Write', { path: 'src/a.js', content: 'x' }),
    { file_path: 'src/a.js', content: 'x' });
});

test('omp hashline yamasi kapiya butun olarak gider', () => {
  const patch = '[src/a.js#1A2B]\nPUT 1.=1:\n+x\n';
  assert.deepStrictEqual(ext.mapInput('Edit', { input: patch }),
    { file_path: '', old_string: patch, new_string: '' });
});

test('omp duzenlemesinde dosya yolu yama basligindan cikarilir', () => {
  const patch = '[src/stil/a.css#00FF]\nPUT >$:\n+x\n';
  const out = ext.mapEditInput({ input: patch });
  assert.strictEqual(out.file_path, 'src/stil/a.css');
  assert.strictEqual(out.old_string, patch);
});

test('birden cok yol alan geldiginde ilk yol kullanilir', () => {
  assert.strictEqual(ext.mapInput('Write', { paths: ['a.js', 'b.js'], content: '' }).file_path, 'a.js');
});

test('bash komutu oldugu gibi iletilir', () => {
  assert.deepStrictEqual(ext.mapInput('Bash', { command: 'rm -rf x' }), { command: 'rm -rf x' });
});

test('ret karari omp bloguna cevrilir', () => {
  const d = ext.decision({ json: { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'hayir' } } });
  assert.strictEqual(d.block, true);
  assert.strictEqual(d.reason, 'hayir');
});

test('ek baglam karar degil, baglam olarak gecer', () => {
  const d = ext.decision({ json: { hookSpecificOutput: { additionalContext: 'TUVAL bekle' } } });
  assert.strictEqual(d.block, undefined);
  assert.strictEqual(d.additionalContext, 'TUVAL bekle');
});

test('bos cikti kapi disi sayilir; kanca hatasi fail-closed olur', () => {
  assert.strictEqual(ext.decision({ empty: true }).empty, true);
  const d = ext.decision({ failed: 'zaman asimi' });
  assert.strictEqual(d.block, true);
  assert.match(d.reason, /fail-closed/);
});

test('plan MCP cihazi write yolu olsa da kapi disidir ve session_id kati dogrulanir (fail-closed)', () => {
  assert.ok(ext.planDevice('xd://mcp__tuval_plan'));
  assert.ok(ext.planDevice('xd://mcp__tuval_bekle'));
  assert.ok(!ext.planDevice('xd://mcp__rea_something'));
  assert.ok(!ext.planDevice('smoke.txt'));
  assert.strictEqual(ext.validPlanDeviceSession('{"session_id":"s1"}', 's1'), true);
  assert.strictEqual(ext.validPlanDeviceSession('{"params":{"session_id":"s1"}}', 's1'), true);
  assert.strictEqual(ext.validPlanDeviceSession('{"session_id":"s2"}', 's1'), false);
  assert.strictEqual(ext.validPlanDeviceSession('{"params":{"session_id":"s2"}}', 's1'), false);
  assert.strictEqual(ext.validPlanDeviceSession('session_id=s2', 's1'), false);
  assert.strictEqual(ext.validPlanDeviceSession('{"summary":"eksik"}', 's1'), false);
  assert.strictEqual(ext.validPlanDeviceSession('', 's1'), false);
  assert.strictEqual(ext.validPlanDeviceSession('{"session_id":"s1"}', ''), false);
});

test('coklu dosya yamasi ve taninmayan JSON ciktisi fail-closed isaretlenir', () => {
  const multiPatch = '[src/a.js#1A2B]\nPUT 1.=1:\n+x\n[src/b.js#3C4D]\nPUT 1.=1:\n+y\n';
  const out = ext.mapEditInput({ input: multiPatch });
  assert.strictEqual(out.multiFileError, true);

  assert.strictEqual(ext.decision({ json: {} }).block, true);
  assert.strictEqual(ext.decision({ json: { hookSpecificOutput: { permissionDecision: 'ask', additionalContext: 'x' } } }).block, true);
  assert.strictEqual(ext.TOOLS.ast_edit, 'Edit');
  assert.strictEqual(ext.TOOLS.eval, 'Bash');
});

test('hook-run.js alt surec hata kodunu yutmaz (fail-closed)', () => {
  const { spawnSync } = require('node:child_process');
  const runner = path.join(__dirname, '..', '..', 'omp', 'hook-run.js');
  // Gecersiz dosya verildiginde exit 2 donmeli
  const r = spawnSync(process.execPath, [runner, path.join(os.tmpdir(), 'olmayan-' + Date.now() + '.json')], { encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0);
});

test('plan araclari kapi disidir', () => {
  assert.ok(ext.PLAN_TOOL.test('mcp__tuval_plan'));
  assert.ok(ext.PLAN_TOOL.test('mcp__tuval_bekle'));
  assert.ok(!ext.PLAN_TOOL.test('mcp__tuval_other'));
  assert.ok(!ext.PLAN_TOOL.test('write'));
});

test('.tuval isareti olmayan projede etkin degil', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-omp-'));
  try {
    assert.strictEqual(ext.isEnabled(dir), false);
    fs.writeFileSync(path.join(dir, '.tuval'), '');
    assert.strictEqual(ext.isEnabled(dir), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
