'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
  isEnabled,
  mapToolCall,
  validSid,
  translatePreDecision,
  handlePayload,
} = require('../agy-hook');
const { installAgy } = require('../install-agy');
// Surec ici handlePayload cagrilari kapi gozlemini servise bildirir; testler kullanicinin canli servisine (7788) gitmesin.
process.env.TUVAL_URL = 'http://127.0.0.1:1';

const AGY_HOOK_PATH = path.join(__dirname, '..', 'agy-hook.js');

function mkTempDir(withTuval = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-agy-test-'));
  if (withTuval) {
    fs.writeFileSync(path.join(dir, '.tuval'), '1\n', 'utf8');
  }
  return dir;
}

function runAgyCli(stdinText, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGY_HOOK_PATH], {
      env: Object.assign({}, process.env, envOverrides),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { /* yok */ }
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), json });
    });
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

test('1. write_file, create_file ve write_to_file araclari Claude Write aracina eslenir', () => {
  const m1 = mapToolCall({
    id: 'tc-1',
    name: 'write_file',
    args: { Path: 'src/app.js', Content: 'console.log(1);' },
  });
  assert.equal(m1.gated, true);
  assert.equal(m1.tool, 'Write');
  assert.deepEqual(m1.input, { file_path: 'src/app.js', content: 'console.log(1);' });

  const m2 = mapToolCall({
    id: 'tc-2',
    name: 'write_to_file',
    args: { TargetFile: 'index.html', CodeContent: '<h1>Merhaba</h1>' },
  });
  assert.equal(m2.gated, true);
  assert.equal(m2.tool, 'Write');
  assert.deepEqual(m2.input, { file_path: 'index.html', content: '<h1>Merhaba</h1>' });
});

test('2. edit_file ve replace_file_content araclari Claude Edit aracina eslenir', () => {
  const m1 = mapToolCall({
    id: 'tc-3',
    name: 'edit_file',
    args: { Path: 'src/a.js', Target: 'eski', Replacement: 'yeni' },
  });
  assert.equal(m1.gated, true);
  assert.equal(m1.tool, 'Edit');
  assert.deepEqual(m1.input, { file_path: 'src/a.js', old_string: 'eski', new_string: 'yeni' });

  const m2 = mapToolCall({
    id: 'tc-4',
    name: 'replace_file_content',
    args: { TargetFile: 'src/b.js', TargetContent: 'foo', ReplacementContent: 'bar' },
  });
  assert.equal(m2.gated, true);
  assert.equal(m2.tool, 'Edit');
  assert.deepEqual(m2.input, { file_path: 'src/b.js', old_string: 'foo', new_string: 'bar' });
});

test('3. multi_replace_file_content araci Claude MultiEdit aracina eslenir', () => {
  const m = mapToolCall({
    id: 'tc-5',
    name: 'multi_replace_file_content',
    args: {
      TargetFile: 'src/multi.js',
      ReplacementChunks: [
        { TargetContent: 'a', ReplacementContent: 'b' },
        { TargetContent: 'c', ReplacementContent: 'd' },
      ],
    },
  });
  assert.equal(m.gated, true);
  assert.equal(m.tool, 'MultiEdit');
  assert.deepEqual(m.input, {
    file_path: 'src/multi.js',
    edits: [
      { old_string: 'a', new_string: 'b' },
      { old_string: 'c', new_string: 'd' },
    ],
  });
});

test('4. run_command, bash ve powershell araclari Claude Bash aracina eslenir', () => {
  const m1 = mapToolCall({
    id: 'tc-6',
    name: 'run_command',
    args: { CommandLine: 'npm test' },
  });
  assert.equal(m1.gated, true);
  assert.equal(m1.tool, 'Bash');
  assert.deepEqual(m1.input, { command: 'npm test' });

  const m2 = mapToolCall({
    id: 'tc-7',
    name: 'powershell',
    args: { command: 'Get-ChildItem' },
  });
  assert.equal(m2.gated, true);
  assert.equal(m2.tool, 'Bash');
  assert.deepEqual(m2.input, { command: 'Get-ChildItem' });
});

test('5. call_mcp_tool ve dogrudan mcp_* araclari dogru eslenir', () => {
  const planMcp = mapToolCall({
    id: 'tc-8',
    name: 'call_mcp_tool',
    args: {
      ServerName: 'tuval',
      ToolName: 'tuval_plan',
      Arguments: { session_id: 'conv-123', summary: 'Plan' },
    },
  });
  assert.equal(planMcp.gated, true);
  assert.equal(planMcp.isPlanTool, true);
  assert.equal(planMcp.planSessionId, 'conv-123');

  const otherMcp = mapToolCall({
    id: 'tc-9',
    name: 'call_mcp_tool',
    args: {
      ServerName: 'github',
      ToolName: 'create_issue',
      Arguments: { title: 'Bug' },
    },
  });
  assert.equal(otherMcp.gated, true);
  assert.equal(Boolean(otherMcp.isPlanTool), false);
  assert.equal(otherMcp.tool, 'mcp__github__create_issue');
  assert.deepEqual(otherMcp.input, { title: 'Bug' });

  const eagerPlan = mapToolCall({
    id: 'tc-10',
    name: 'mcp_tuval_tuval_bekle',
    args: { session_id: 'conv-456' },
  });
  assert.equal(eagerPlan.gated, true);
  assert.equal(eagerPlan.isPlanTool, true);
  assert.equal(eagerPlan.planSessionId, 'conv-456');

  const eagerOther = mapToolCall({
    id: 'tc-11',
    name: 'mcp_sqlite_query',
    args: { sql: 'SELECT 1' },
  });
  assert.equal(eagerOther.gated, true);
  assert.equal(Boolean(eagerOther.isPlanTool), false);
  assert.equal(eagerOther.tool, 'mcp__sqlite_query');
});

test('6. Salt-okunur Antigravity araclari kapi disidir (gated: false -> ask)', async () => {
  const dir = mkTempDir(true);
  try {
    for (const roTool of ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'list_resources', 'read_resource', 'ask_question']) {
      const mapped = mapToolCall({ id: 'ro-1', name: roTool, args: {} });
      assert.equal(mapped.gated, false, `${roTool} gated:false olmali`);

      const res = await handlePayload({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-ro-1',
        cwd: dir,
        toolCall: { id: 'ro-1', name: roTool, args: { Path: 'README.md' } },
      }, {
        runHook: async () => { throw new Error('Salt-okunur aracta hook cagrilmamali'); },
      });
      assert.deepEqual(res, { decision: 'ask' });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('7. tuval_plan / tuval_bekle conversationId dogrulamasi: dogru kimlik -> ask (acik izin yok), yanlis kimlik -> deny', async () => {
  const dir = mkTempDir(true);
  try {
    const okRes = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: '8531c780-cd57-4bcd-b8ed-7dfb554f46e6',
      cwd: dir,
      toolCall: {
        id: 'plan-1',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'tuval',
          ToolName: 'tuval_plan',
          Arguments: { session_id: '8531c780-cd57-4bcd-b8ed-7dfb554f46e6', summary: 'Test' },
        },
      },
    });
    assert.equal(okRes.decision, 'ask');

    const badRes = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: '8531c780-cd57-4bcd-b8ed-7dfb554f46e6',
      cwd: dir,
      toolCall: {
        id: 'plan-2',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'tuval',
          ToolName: 'tuval_bekle',
          Arguments: { session_id: 'baska-oturum-kimligi' },
        },
      },
    });
    assert.equal(badRes.decision, 'deny');
    assert.match(badRes.reason, /conversationId/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('8. .tuval olmayan dizinde PreToolUse ask doner ve diger olaylar pasif ({}) kalir', async () => {
  const dir = mkTempDir(false);
  try {
    assert.equal(isEnabled({ cwd: dir }), false);

    const preRes = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-no-tuval',
      cwd: dir,
      toolCall: { id: 'w-1', name: 'write_file', args: { Path: 'a.txt', Content: 'x' } },
    });
    assert.deepEqual(preRes, { decision: 'ask' });

    const invRes = await handlePayload({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-no-tuval',
      cwd: dir,
      lastUserInput: 'Merhaba',
    });
    assert.deepEqual(invRes, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('9. .tuval olan dizinde servis kapaliyken write_file -> decision: "deny" (fail-closed gercek surec testi)', async () => {
  const dir = mkTempDir(true);
  try {
    const res = await runAgyCli(JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-closed-service-1',
      cwd: dir,
      toolCall: {
        id: 'tc-write-1',
        name: 'write_file',
        args: { Path: path.join(dir, 'deneme.js'), Content: 'alert(1);' },
      },
    }), {
      // Dinlenmeyen yerel port: servis kapali senaryosu
      TUVAL_URL: 'http://127.0.0.1:59999',
      TUVAL_PROJECT_DIR: '',
    });

    assert.equal(res.code, 0);
    assert.ok(res.json, 'Cikti gecerli JSON olmali');
    assert.equal(res.json.decision, 'deny');
    assert.match(res.json.reason, /TUVAL:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10. Bozuk stdin JSON veya nesne olmayan girdi -> decision: "deny" (fail-closed)', async () => {
  const badJson = await runAgyCli('{ bozuk json ', { TUVAL_PROJECT_DIR: '' });
  assert.equal(badJson.code, 0);
  assert.deepEqual(badJson.json, {
    decision: 'deny',
    reason: 'TUVAL: Hook girdisi gecersiz JSON (fail-closed).',
  });

  const arrayJson = await runAgyCli('[1, 2, 3]', { TUVAL_PROJECT_DIR: '' });
  assert.equal(arrayJson.code, 0);
  assert.deepEqual(arrayJson.json, {
    decision: 'deny',
    reason: 'TUVAL: Hook girdisi gecersiz JSON (fail-closed).',
  });
});

test('11. PreInvocation -> injectSteps icinde systemMessage.systemMessage ve conversationId uretir; invocationNum > 1 ise {} doner', async () => {
  const dir = mkTempDir(true);
  try {
    const sid = 'conv-preinv-999';
    const res1 = await handlePayload({
      hookEventName: 'PreInvocation',
      conversationId: sid,
      cwd: dir,
      invocationNum: 1,
      lastUserInput: 'Bana bir sayac yap',
    }, {
      runHook: async (hp) => {
        assert.equal(hp.hook_event_name, 'UserPromptSubmit');
        assert.equal(hp.session_id, sid);
        assert.equal(hp.prompt, 'Bana bir sayac yap');
        return {
          json: {
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: `TUVAL karar kapisi bu oturumda etkin.\nOturum kimligi: ${sid}`,
            },
          },
        };
      },
    });

    assert.ok(Array.isArray(res1.injectSteps));
    assert.equal(res1.injectSteps.length, 1);
    const msg = res1.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, new RegExp(sid));
    assert.match(msg, /read_file/);
    assert.match(msg, /tuval_plan/);

    const res2 = await handlePayload({
      hookEventName: 'PreInvocation',
      conversationId: sid,
      cwd: dir,
      invocationNum: 2,
      lastUserInput: 'Bana bir sayac yap',
    }, {
      runHook: async () => {
        throw new Error('invocationNum > 1 durumunda hook.js cagrilmamali');
      },
    });
    assert.deepEqual(res2, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('12. Stop -> block kararini { decision: "continue", reason } olarak cevirir ve USER_CANCELED durumunda {} doner', async () => {
  const dir = mkTempDir(true);
  try {
    const canceled = await handlePayload({
      hookEventName: 'Stop',
      conversationId: 'conv-stop-1',
      cwd: dir,
      terminationReason: 'USER_CANCELED',
    }, {
      runHook: async () => {
        throw new Error('USER_CANCELED durumunda hook cagrilmamali');
      },
    });
    assert.deepEqual(canceled, {});

    const blocked = await handlePayload({
      hookEventName: 'Stop',
      conversationId: 'conv-stop-1',
      cwd: dir,
      terminationReason: 'NO_TOOL_CALL',
    }, {
      runHook: async (hp) => {
        assert.equal(hp.hook_event_name, 'Stop');
        return {
          json: {
            decision: 'block',
            reason: 'TUVAL: Kullanici onayi henuz gelmedi, tuval_bekle cagir.',
          },
        };
      },
    });
    assert.deepEqual(blocked, {
      decision: 'continue',
      reason: 'TUVAL: Kullanici onayi henuz gelmedi, tuval_bekle cagir.',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('13. Eksik/gecersiz conversationId veya beklenmeyen hook ciktisinda PreToolUse fail-closed (deny) doner', async () => {
  const dir = mkTempDir(true);
  try {
    assert.equal(validSid(''), false);
    assert.equal(validSid('gecersiz bosluklu id'), false);
    assert.equal(validSid('valid-id_123:abc.def'), true);

    const noSid = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: '',
      cwd: dir,
      toolCall: { id: 'tc-1', name: 'write_file', args: { Path: 'x.js', Content: '1' } },
    });
    assert.equal(noSid.decision, 'deny');

    assert.equal(translatePreDecision({ failed: 'zaman asimi' }).decision, 'deny');
    assert.equal(translatePreDecision({ json: { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Engel' } } }).decision, 'deny');
    // Fail-closed: bos cikti = kanca karar uretmedi -> deny.
    assert.equal(translatePreDecision({ empty: true }).decision, 'deny');
    // Kanca "karar yok" isaretcisini acikca gonderirse normal akis (allow).
    assert.equal(translatePreDecision({ json: { tuval_pass: true } }).decision, 'ask');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('14. installAgy proje kurulumu (.tuval, .agents/hooks.json, .agents/skills/tuval-plan/SKILL.md), --kapat temizligi ve bozuk hooks.json atomikligi', () => {
  const dir = mkTempDir(false);
  try {
    installAgy(dir, false);
    assert.equal(fs.existsSync(path.join(dir, '.tuval')), true);
    assert.equal(fs.existsSync(path.join(dir, '.agents', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(dir, '.agents', 'skills', 'tuval-plan', 'SKILL.md')), true);
    const hooksObj = JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'));
    assert.ok(hooksObj['tuval-gate']);
    assert.ok(Array.isArray(hooksObj['tuval-gate'].PreToolUse));
    assert.ok(Array.isArray(hooksObj['tuval-gate'].PreInvocation));

    installAgy(dir, true);
    assert.equal(fs.existsSync(path.join(dir, '.tuval')), false);
    assert.equal(fs.existsSync(path.join(dir, '.agents', 'hooks.json')), false);

    // Bozuk hooks.json varken enable firlatmali ve .tuval OLUSMAMALI
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'hooks.json'), '{ bozuk json', 'utf8');
    assert.throws(() => installAgy(dir, false));
    assert.equal(fs.existsSync(path.join(dir, '.tuval')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('15. Denetim regresyonlari: alt klasor cwd + workspacePaths .tuval eslesmesi, bilinmeyen arac kapisi, bos arguman/JSON fail-closed', async () => {
  const root = mkTempDir(true);
  const subDir = path.join(root, 'packages', 'alt');
  fs.mkdirSync(subDir, { recursive: true });
  try {
    // Bulgu 1: cwd alt klasor (.tuval yok), workspacePaths[0] kok (.tuval var) -> resolveCwd koku secmeli
    const { resolveCwd } = require('../agy-hook');
    const resolved = resolveCwd({ cwd: subDir, workspacePaths: [root] });
    assert.equal(resolved, root);

    // Bulgu 2: Bilinmeyen mutant arac (apply_patch / generate_image) gated:true olmali
    const unk = mapToolCall({ id: 'u-1', name: 'apply_patch', args: { patch: 'x' } });
    assert.equal(unk.gated, true);
    assert.equal(unk.tool, 'mcp__agy__apply_patch');

    // Bos arac adi veya bos file_path/command -> invalidTool -> deny
    const emptyName = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-reg-1',
      cwd: root,
      toolCall: { id: 'e-1', name: '', args: {} },
    });
    assert.equal(emptyName.decision, 'deny');

    const emptyPath = await handlePayload({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-reg-1',
      cwd: root,
      toolCall: { id: 'e-2', name: 'write_file', args: { Content: 'merhaba' } },
    });
    assert.equal(emptyPath.decision, 'deny');

    // Bulgu 3/4: translatePreDecision taninmayan JSON veya permissionDecision:'ask' durumunda deny donmeli
    assert.equal(translatePreDecision({ json: {} }).decision, 'deny');
    assert.equal(translatePreDecision({ json: { hookSpecificOutput: { permissionDecision: 'ask', additionalContext: 'x' } } }).decision, 'deny');
    assert.equal(translatePreDecision({ json: { hookSpecificOutput: { additionalContext: 'baglam' } } }).decision, 'ask');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('16. Gercek createApp HTTP servisi + agy-hook.js alt sureci uctan uca yasam dongusu (onay oncesi deny, sentetik onay sonrasi kapsam ici ask, kapsam disi deny)', async (t) => {
  const { createApp } = require('../server');
  const { request } = require('../common');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-agy-e2e-data-'));
  const projDir = mkTempDir(true);
  const AGENT = 'TEST-ONLY-AGY-agent';
  const UI = 'TEST-ONLY-AGY-human-driver';
  const app = createApp({ dataDir, token: AGENT, uiToken: UI, maxWaitMs: 1500 });
  const port = await app.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const sid = 'conv-e2e-agy-100';
  const env = {
    TUVAL_URL: url,
    TUVAL_DATA: dataDir,
    TUVAL_TOKEN: AGENT,
    TUVAL_PROJECT_DIR: '',
    TUVAL_GATE_WAIT_MS: '1000',
  };

  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  // 1) PreInvocation oturumu servise kaydeder ve systemMessage uretir
  const preInv = await runAgyCli(JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: sid,
    cwd: projDir,
    invocationNum: 1,
    lastUserInput: 'Kart bileseni yaz',
  }), env);
  assert.equal(preInv.code, 0);
  assert.ok(Array.isArray(preInv.json.injectSteps));
  assert.match(preInv.json.injectSteps[0].systemMessage.systemMessage, new RegExp(sid));

  // 2) Onaydan once write_file -> deny
  const beforeApprove = await runAgyCli(JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    cwd: projDir,
    toolCall: {
      id: 'tc-pre-1',
      name: 'write_file',
      args: { Path: 'src/card.js', Content: 'export const card = 1;' },
    },
  }), env);
  assert.equal(beforeApprove.code, 0);
  assert.equal(beforeApprove.json.decision, 'deny');

  // 3) Plan gonderilir, sentetik UI token ile onaylanir ve /api/wait ile teslim alinir
  const planRes = await request('POST', '/api/plan', {
    session_id: sid,
    cwd: projDir,
    summary: 'Kart bileseni plani',
    items: [
      {
        id: 'card',
        kind: 'component',
        title: 'Kart',
        text: 'Kart gorunur.',
        shape: 'card',
        sample: 'Ornek',
        state: 'visible',
        files: ['src/card.js'],
        links: [],
      },
    ],
  }, { baseUrl: url, token: AGENT, timeoutMs: 5000 });
  assert.equal(planRes.status, 200);

  const approveRes = await request('POST', `/api/sessions/${encodeURIComponent(sid)}/approve`, {
    expectedRevision: planRes.json.revision,
    actor: 'TEST-ONLY-human-driver',
  }, { baseUrl: url, token: UI, timeoutMs: 5000 });
  assert.equal(approveRes.status, 200);

  const waitRes = await request('POST', '/api/wait', {
    session_id: sid,
    wait_ms: 1000,
  }, { baseUrl: url, token: AGENT, timeoutMs: 5000 });
  assert.equal(waitRes.status, 200);
  assert.equal(waitRes.json.status, 'approved');

  // 4) Onaydan sonra kapsam icindeki dosyaya (src/card.js) write_file -> allow
  const inScope = await runAgyCli(JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    cwd: projDir,
    toolCall: {
      id: 'tc-post-1',
      name: 'write_file',
      args: { Path: 'src/card.js', Content: 'export const card = 1;' },
    },
  }), env);
  assert.equal(inScope.code, 0);
  assert.equal(inScope.json.decision, 'ask');

  // 5) Onaydan sonra kapsam disindaki dosyaya (src/gizli.js) write_file -> deny
  const outScope = await runAgyCli(JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    cwd: projDir,
    toolCall: {
      id: 'tc-post-2',
      name: 'write_file',
      args: { Path: 'src/gizli.js', Content: 'export const x = 2;' },
    },
  }), env);
  assert.equal(outScope.code, 0);
  assert.equal(outScope.json.decision, 'deny');
});


// ---------------- S9 canli bulgulari B4 / B6 ----------------
test('B4: plan araci yalniz "tuval" ve "tuval_tuval" sunucu adlariyla (tam eslesme) kapi disi; benzer adlar kapida', async () => {
  const dir = mkTempDir(true);
  const sid = '8531c780-cd57-4bcd-b8ed-7dfb554f46e6';
  const calls = [];
  const runHook = async (hp) => { calls.push(hp.tool_name); return { json: { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'TUVAL: no_plan' } } }; };
  const pre = (server, session = sid) => handlePayload({ hookEventName: 'PreToolUse', conversationId: sid, cwd: dir,
    toolCall: { id: 'p', name: 'call_mcp_tool', args: { ServerName: server, ToolName: 'tuval_plan', Arguments: { session_id: session } } } }, { runHook, preGoruldu });
  const goruldu = [];
  const preGoruldu = async (s, tool) => { goruldu.push([s, tool]); };
  try {
    for (const server of ['tuval', 'tuval_tuval']) {
      assert.deepEqual(await pre(server), { decision: 'ask' }, server);
      assert.equal((await pre(server, 'baska-oturum')).decision, 'deny', server + ' yabanci oturum');
    }
    assert.equal(calls.length, 0, 'plan araci kancaya gitmez');
    // Kapi gozlemi (kanca uyarisi yalniz gercek PreToolUse ile kalkar): yalniz kabul edilen plan araci cagrisi bildirir.
    assert.equal(goruldu.length, 2);
    assert.ok(goruldu.every(([s]) => s === sid));
    for (const server of ['tuval_tuval_tuval', 'xtuval', 'tuval_', 'Tuval', 'tuval_tuvalx', 'plugin_tuval']) {
      assert.equal((await pre(server)).decision, 'deny', server + ' kapiya girmeli');
    }
    assert.equal(calls.length, 6);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('B6: agy koprusu hicbir yolda acik "allow" donmez (engel disinda "ask"); bos {} kullanilmaz (agy 1.5.23 bos karari reddeder)', async () => {
  const dir = mkTempDir(true);
  const off = mkTempDir(false);
  const sid = '8531c780-cd57-4bcd-b8ed-7dfb554f46e6';
  const pass = async () => ({ json: { tuval_pass: true } });
  const allowJson = async () => ({ json: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } } });
  try {
    const cases = [
      [{ hookEventName: 'PreToolUse', conversationId: sid, cwd: off, toolCall: { name: 'write_to_file', args: { TargetFile: off + '/a' } } }, {}],
      [{ hookEventName: 'PreToolUse', conversationId: sid, cwd: dir, toolCall: { name: 'read_file', args: {} } }, {}],
      [{ hookEventName: 'PreToolUse', conversationId: sid, cwd: dir, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'tuval_tuval', ToolName: 'tuval_bekle', Arguments: { session_id: sid } } } }, {}],
      [{ hookEventName: 'PreToolUse', conversationId: sid, cwd: dir, toolCall: { name: 'write_to_file', args: { TargetFile: dir + '/a' } } }, { runHook: pass }],
      [{ hookEventName: 'PreToolUse', conversationId: sid, cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'node plan.js' } } }, { runHook: allowJson }],
    ];
    for (const [payload, opts] of cases) {
      const r = await handlePayload(payload, opts);
      assert.deepEqual(r, { decision: 'ask' }, JSON.stringify(payload.toolCall));
    }
    assert.equal(translatePreDecision({ json: { decision: 'allow' } }).decision, 'ask');
    assert.equal(translatePreDecision({ empty: true }).decision, 'deny');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(off, { recursive: true, force: true }); }
});

test('B4: tuval init --agy proje-yerel agy eklentisini (plugin.json + mcp_config.json) mutlak yolla, sirsiz yazar; --kapat siler', () => {
  const dir = mkTempDir(false);
  try {
    const res = installAgy(dir, { env: { TUVAL_TOKEN: 'cok-gizli-anahtar-123', TUVAL_DATA: '/veri/klasoru' } });
    const pd = path.join(dir, '.agents', 'plugins', 'tuval');
    assert.equal(res.pluginDir, pd);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pd, 'plugin.json'), 'utf8')).name, 'tuval');
    const raw = fs.readFileSync(path.join(pd, 'mcp_config.json'), 'utf8');
    const srv = JSON.parse(raw).mcpServers.tuval;
    assert.equal(srv.command, process.execPath);
    assert.ok(path.isAbsolute(srv.args[0]) && fs.existsSync(srv.args[0]) && /mcp\.js$/.test(srv.args[0]));
    assert.deepEqual(srv.env, { TUVAL_DATA: '/veri/klasoru' });
    assert.doesNotMatch(raw, /cok-gizli|TUVAL_TOKEN/);
    installAgy(dir, { env: {} });
    assert.equal(JSON.parse(fs.readFileSync(path.join(pd, 'mcp_config.json'), 'utf8')).mcpServers.tuval.env, undefined);
    installAgy(dir, { disable: true });
    assert.equal(fs.existsSync(pd), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install-agy (S9 lider karari): TUVAL_URL yalniz tam http://127.0.0.1:<port> ise yazilir; kullanici bilgisi/sorgu/yol/baska host yazilmaz', () => {
  const { buildPluginFiles } = require('../install-agy');
  const env = (u) => buildPluginFiles({ TUVAL_URL: u })['mcp_config.json'].mcpServers.tuval.env;
  assert.deepEqual(env('http://127.0.0.1:7788'), { TUVAL_URL: 'http://127.0.0.1:7788' });
  assert.deepEqual(env('http://127.0.0.1:7788/'), { TUVAL_URL: 'http://127.0.0.1:7788/' });
  for (const u of ['http://kullanici:parola@127.0.0.1:7788', 'http://127.0.0.1:7788/?anahtar=gizli', 'http://127.0.0.1:7788/yol',
    'https://127.0.0.1:7788', 'http://localhost:7788', 'http://10.0.0.5:7788', 'http://127.0.0.1:7788#x', ' http://127.0.0.1:7788', 'http://127.0.0.1:7788\n']) {
    assert.equal(env(u), undefined, u);
  }
});

test('install-agy (S9 lider karari): eklenti klasoru yerel .git/info/exclude ile disarida birakilir; .gitignore\'a ASLA yazilmaz; tekrarda cogaltmaz', () => {
  const dir = mkTempDir(false);
  try {
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# mevcut');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    const res = installAgy(dir, { env: {} });
    assert.equal(res.gitExcluded, true);
    installAgy(dir, { env: {} });
    const ex = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(ex, /^# mevcut\n/);
    assert.equal(ex.split('\n').filter((l) => l === '/.agents/plugins/tuval/').length, 1);
    assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\n');
    // Gercek git: dosya izlenmeyen listede gorunmez.
    const { spawnSync } = require('child_process');
    if (spawnSync('git', ['--version']).status === 0) {
      fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
      spawnSync('git', ['init', '-q', dir]);
      installAgy(dir, { env: {} });
      const st = spawnSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout;
      assert.doesNotMatch(st, /plugins\/tuval/);
    }
    // .git yoksa / dosyaysa dokunulmaz.
    const d2 = mkTempDir(false);
    try {
      fs.writeFileSync(path.join(d2, '.git'), 'gitdir: /baska/yer');
      assert.equal(installAgy(d2, { env: {} }).gitExcluded, false);
      assert.equal(fs.readFileSync(path.join(d2, '.git'), 'utf8'), 'gitdir: /baska/yer');
      assert.equal(fs.existsSync(path.join(d2, '.gitignore')), false);
    } finally { fs.rmSync(d2, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install-agy: kanca komutu node\'un mutlak yolunu kullanir (PATH\'te node olmayan VPS/nvm kurulumlari)', () => {
  const { buildHooksObject } = require('../install-agy');
  const cmdOf = (o) => o['tuval-gate'].PreToolUse[0].hooks[0].command;
  const exe = process.execPath.replace(/\\/g, '/');
  assert.ok(cmdOf(buildHooksObject({})).startsWith('"' + exe + '" "'), cmdOf(buildHooksObject({})));
  assert.match(cmdOf(buildHooksObject({}, { nodeExe: '/opt/node/bin/node' })), /^"\/opt\/node\/bin\/node" ".*agy-hook\.js"$/);
});
