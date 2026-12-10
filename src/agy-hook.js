'use strict';
// Tuval Google Antigravity (agy CLI, Antigravity 2.0, Antigravity IDE) kanca koprusu.
// Antigravity hooks.json sozlesmesini (camelCase JSON) Tuval'in src/hook.js kapisiyla baglar.
// Kurallar: PreToolUse'ta ve gecersiz girdide HER hata -> decision: "deny" (fail-closed).
// Yalniz proje kokunde ".tuval" isareti varsa devreye girer.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { redact, request } = require('./common');

const HOOK_PATH = path.join(__dirname, 'hook.js');
const MARKER = '.tuval';
const SID_RE = /^[\w.\-:]{1,100}$/;
const BRIDGE_TIMEOUT_MS = Math.max(2000, Math.min(Number(process.env.TUVAL_BRIDGE_TIMEOUT_MS) || 290000, 290000));

// Muafiyet AD TEMELLIDIR: agy'nin hook verisi (toolCall.name/args.ServerName) sunucunun kaynagini (hangi eklenti/komut)
// tasimaz, bu yuzden ayni adla yuklenmis baska bir MCP sunucusu ayirt edilemez (bkz. docs/guvenlik-notlari.md).
// Tuval MCP sunucusunun agy'deki adlari, TAM eslesme (genel desen yok; S9 canli bulgusu B4):
//   "tuval"       : kullanicinin genel mcp_config.json kaydi (ad alanisiz);
//   "tuval_tuval" : `tuval init --agy` ile kurulan proje eklentisi (.agents/plugins/tuval): agy eklenti sunucusunu
//                   "<eklenti>_<sunucu>" olarak adlandirir.
const TUVAL_SERVERS = new Set(['tuval', 'tuval_tuval']);
const EAGER_PLAN_RE = /^mcp_(?:(?:plugin_tuval_)?tuval__?tuval_(?:plan|bekle|ek_oku|proje_baglami)|_tuval_(?:plan|bekle|ek_oku|proje_baglami))$/;

const READONLY_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'list_resources',
  'read_resource',
  'search_web',
  'read_url_content',
  'ask_question',
  'command_status',
  'manage_todo_list',
  'task_boundary',
  'notify_user',
  'Read',
  'Glob',
  'Grep',
  'LS',
  'TodoWrite',
]);

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function validSid(sid) {
  return typeof sid === 'string' && SID_RE.test(sid);
}

function findEnabledRoot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  // `tuval kafes` icinde kapi her zaman etkin (.tuval silinse de): kafesin verdigi proje koku.
  if (process.env.TUVAL_KAFES === '1' && process.env.TUVAL_KAFES_PROJE) return path.resolve(process.env.TUVAL_KAFES_PROJE);
  const roots = [
    process.env.TUVAL_PROJECT_DIR,
    payload.cwd,
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
  ].filter((r) => typeof r === 'string' && r.trim());

  for (const r of roots) {
    const dir = r.trim();
    try {
      if (fs.statSync(path.join(dir, MARKER)).isFile()) return dir;
    } catch {
      /* yok */
    }
  }
  return null;
}

function resolveCwd(payload) {
  const enabledRoot = findEnabledRoot(payload);
  if (enabledRoot) return enabledRoot;
  if (payload && typeof payload.cwd === 'string' && payload.cwd.trim()) {
    return payload.cwd.trim();
  }
  if (payload && Array.isArray(payload.workspacePaths)) {
    const first = payload.workspacePaths.find((p) => typeof p === 'string' && p.trim());
    if (first) return first.trim();
  }
  if (process.env.TUVAL_PROJECT_DIR) return process.env.TUVAL_PROJECT_DIR;
  return process.cwd();
}

function isEnabled(payload) {
  return Boolean(findEnabledRoot(payload));
}

function mapToolCall(toolCall) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const name = typeof tc.name === 'string' ? tc.name.trim() : '';
  const args = tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args) ? tc.args : {};

  if (!name) {
    return {
      gated: true,
      invalidTool: true,
      reason: 'TUVAL: Arac adi bos veya gecersiz; islem ENGELLENDI (fail-closed).',
      tool: '',
      input: args,
    };
  }

  if (READONLY_TOOLS.has(name)) {
    return { gated: false, tool: name, input: args };
  }

  if (name === 'write_file' || name === 'create_file' || name === 'write_to_file') {
    const fp = String(args.Path || args.TargetFile || args.file_path || args.path || '').trim();
    if (!fp) {
      return {
        gated: true,
        invalidTool: true,
        reason: 'TUVAL: Yazma aracinda dosya yolu (Path/file_path) bos; islem ENGELLENDI (fail-closed).',
        tool: 'Write',
        input: args,
      };
    }
    return {
      gated: true,
      tool: 'Write',
      input: {
        file_path: fp,
        content: String(args.Content ?? args.CodeContent ?? args.content ?? ''),
      },
    };
  }

  if (name === 'edit_file' || name === 'replace_file_content') {
    const fp = String(args.Path || args.TargetFile || args.file_path || args.path || '').trim();
    if (!fp) {
      return {
        gated: true,
        invalidTool: true,
        reason: 'TUVAL: Duzenleme aracinda dosya yolu (Path/file_path) bos; islem ENGELLENDI (fail-closed).',
        tool: 'Edit',
        input: args,
      };
    }
    return {
      gated: true,
      tool: 'Edit',
      input: {
        file_path: fp,
        old_string: String(args.Target ?? args.TargetContent ?? args.old_string ?? ''),
        new_string: String(args.Replacement ?? args.ReplacementContent ?? args.new_string ?? ''),
      },
    };
  }

  if (name === 'multi_replace_file_content') {
    const fp = String(args.Path || args.TargetFile || args.file_path || args.path || '').trim();
    if (!fp) {
      return {
        gated: true,
        invalidTool: true,
        reason: 'TUVAL: Coklu duzenleme aracinda dosya yolu (TargetFile/Path) bos; islem ENGELLENDI (fail-closed).',
        tool: 'MultiEdit',
        input: args,
      };
    }
    const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
    return {
      gated: true,
      tool: 'MultiEdit',
      input: {
        file_path: fp,
        edits: chunks.map((c) => ({
          old_string: String((c && c.TargetContent) ?? ''),
          new_string: String((c && c.ReplacementContent) ?? ''),
        })),
      },
    };
  }

  if (name === 'run_command' || name === 'bash' || name === 'powershell') {
    const cmd = String(args.CommandLine ?? args.command ?? '').trim();
    if (!cmd) {
      return {
        gated: true,
        invalidTool: true,
        reason: 'TUVAL: Komut aracinda komut (CommandLine/command) bos; islem ENGELLENDI (fail-closed).',
        tool: 'Bash',
        input: args,
      };
    }
    return {
      gated: true,
      tool: 'Bash',
      input: {
        command: cmd,
      },
    };
  }

  if (name === 'call_mcp_tool') {
    const server = String(args.ServerName || 'unknown');
    const toolName = String(args.ToolName || 'unknown');
    const mcpArgs = args.Arguments && typeof args.Arguments === 'object' && !Array.isArray(args.Arguments)
      ? args.Arguments
      : {};
    if (TUVAL_SERVERS.has(server) && (toolName === 'tuval_plan' || toolName === 'tuval_bekle' || toolName === 'tuval_ek_oku' || toolName === 'tuval_proje_baglami')) {
      return {
        gated: true,
        isPlanTool: true,
        tool: `mcp__plugin_tuval_tuval__${toolName}`,
        planSessionId: mcpArgs.session_id,
        input: mcpArgs,
      };
    }
    return {
      gated: true,
      tool: `mcp__${server}__${toolName}`,
      input: mcpArgs,
    };
  }

  if (EAGER_PLAN_RE.test(name)) {
    return {
      gated: true,
      isPlanTool: true,
      tool: name,
      planSessionId: args.session_id,
      input: args,
    };
  }

  if (name.startsWith('mcp_')) {
    return {
      gated: true,
      tool: 'mcp__' + name.replace(/^mcp_+/, ''),
      input: args,
    };
  }

  // Bilinmeyen ve READONLY_TOOLS disindaki araclar kapiya tabidir (fail-closed).
  return {
    gated: true,
    tool: 'mcp__agy__' + name,
    input: args,
  };
}

function runHook(hookPayload, cwd, opts = {}) {
  const hookScript = opts.hookPath || process.env.TUVAL_HOOK_PATH || HOOK_PATH;
  const timeoutMs = opts.timeoutMs || BRIDGE_TIMEOUT_MS;
  const workDir = cwd || process.cwd();
  const gateWaitMs = String(process.env.TUVAL_GATE_WAIT_MS || Math.max(1000, Math.min(260000, timeoutMs - 20000)));

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [hookScript, '--eklenti'], {
        cwd: workDir,
        env: Object.assign({}, process.env, {
          CLAUDE_PROJECT_DIR: workDir,
          TUVAL_AJAN: 'agy',
          TUVAL_GATE_WAIT_MS: gateWaitMs,
          // Kanca "karar yok" durumunu acikca bildirsin; bos cikti = arizali kanca sayilir.
          TUVAL_HOOK_MARKER: '1',
        }),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ failed: 'hook baslatilamadi: ' + (e && e.message) });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* yok */ }
      finish({ failed: 'Tuval kancasi zaman asimina ugradi.' });
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (stdout.length < 2 * 1024 * 1024) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 256 * 1024) stderr += d; });
    child.on('error', (e) => finish({ failed: 'hook surec hatasi: ' + (e && e.message) }));
    child.on('close', (code) => {
      if (code !== 0) {
        const errText = stderr.trim();
        finish({
          failed: 'Tuval kancasi cikis kodu ' + code + (errText ? ': ' + clip(errText, 400) : ''),
        });
        return;
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        finish({ empty: true, stderr: stderr.trim() });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        finish({ failed: 'Tuval kancasi gecersiz JSON dondurdu.' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ failed: 'Tuval kancasi nesne olmayan JSON dondurdu.' });
        return;
      }
      finish({ json: parsed, stderr: stderr.trim() });
    });

    try {
      child.stdin.write(JSON.stringify(hookPayload));
      child.stdin.end();
    } catch {
      /* broken pipe close'da yakalanir */
    }
  });
}

// Tuval yalniz ENGELLER, izin VERMEZ (hook.js ile ayni ilke; S9 canli bulgusu B6). agy sozlesmesi (agy 1.5.23 ikilisine
// gomulu hooks belgesi): PreToolUse "decision" = "allow" (araca OTOMATIK izin), "deny", "ask" (kullanicinin izin akisi;
// "Always Allow" onbellegine uyar), "force_ask". "Karar yok" secenegi YOKTUR: canli denemede (agy 1.5.23, -p) bos {}
// "tool call denied by pre-tool hook" ile REDDEDILDI. Bu yuzden engel disindaki her durumda "ask" doner: araci
// agy'nin kendi izin akisi belirler (izinli read_file sorgusuz gecti; izin isteyen run_command -p kipinde istem
// acilamadigi icin reddedildi, --dangerously-skip-permissions ile gecti). Acik "allow" kullaniciya ait izni atlayabilirdi.
const PASS = Object.freeze({ decision: 'ask' });

function translatePreDecision(result) {
  if (!result || result.failed) {
    const why = (result && result.failed) || 'Bilinmeyen kanca hatasi.';
    return {
      decision: 'deny',
      reason: clip(redact(`TUVAL: ${why} Islem ENGELLENDI (fail-closed).`), 10000),
    };
  }
  if (result.json && result.json.tuval_pass === true) {
    // Kanca "engel yok, karar yok" dedi: agy'nin kendi izin akisi gecerli (PASS = ask).
    return PASS;
  }
  if (result.empty) {
    // Antigravity'de 'allow' ACIK izindir. Bos cikti = kanca karar uretmedi/arizalandi.
    // Fail-closed: islem engellenir.
    return {
      decision: 'deny',
      reason: clip(redact('TUVAL: Kapi karari uretmedi (bos cikti). Islem ENGELLENDI (fail-closed).'), 10000),
    };
  }
  const j = result.json;
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return {
      decision: 'deny',
      reason: 'TUVAL: Beklenmeyen kanca ciktisi; islem ENGELLENDI (fail-closed).',
    };
  }
  const h = j.hookSpecificOutput;
  if (h && h.permissionDecision === 'deny') {
    return {
      decision: 'deny',
      reason: clip(redact(h.permissionDecisionReason || 'TUVAL: Islem engellendi (fail-closed).'), 10000),
    };
  }
  if (j.decision === 'block' || j.decision === 'deny') {
    return {
      decision: 'deny',
      reason: clip(redact(j.reason || 'TUVAL: Islem engellendi (fail-closed).'), 10000),
    };
  }
  if (h && (h.permissionDecision === 'allow' || (h.permissionDecision === undefined && typeof h.additionalContext === 'string'))) {
    // hook.js'in plan.js / taslak icin verdigi "allow" Claude Code'a ozgudur; agy'de acik izne CEVRILMEZ.
    return PASS;
  }
  if (j.decision === 'allow') {
    return PASS;
  }
  return {
    decision: 'deny',
    reason: 'TUVAL: Beklenmeyen kanca ciktisi; islem ENGELLENDI (fail-closed).',
  };
}

async function preGoruldu(sid, tool) {
  try {
    await request('POST', '/api/event', { session_id: sid, type: 'pretool_seen', tool: clip(String(tool || ''), 80) }, { timeoutMs: 2500 });
  } catch { /* olay kaydi basarisizsa akisi bozma */ }
}

function agyContextSuffix(sid) {
  const session = validSid(sid) ? sid : '<conversationId>';
  return [
    `Antigravity (agy) arac kurallari (conversationId: ${session}):`,
    '- Salt-okunur araclar (read_file, view_file, grep_search, find_by_name, list_dir, list_resources, read_resource) kapi disidir.',
    '- Yazma ve komut araclari (write_file, edit_file, multi_replace_file_content, run_command, call_mcp_tool) kullanici onayina kadar KAPALIDIR.',
    `- Plani gondermek icin call_mcp_tool aracini ServerName: "tuval_tuval" (tuval init --agy ile kurulan eklenti; genel mcp_config kaydinda "tuval"), ToolName: "tuval_plan", Arguments: { session_id: "${session}", ... } ile cagir. tuval_plan onay baglantisini (varsa Tailscale adresini) hemen dondurur; ONCE bu baglantiyi kullaniciya sohbet ekraninda yaz, ARDINDAN hemen ToolName: "tuval_bekle" ile onayi bekle.`,
  ].join('\n');
}

async function handlePayload(payload, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      decision: 'deny',
      reason: 'TUVAL: Hook girdisi gecersiz JSON (fail-closed).',
    };
  }

  const event = typeof payload.hookEventName === 'string' ? payload.hookEventName : '';
  const sid = payload.conversationId;
  const cwd = resolveCwd(payload);
  const run = opts.runHook || ((hp, dir) => runHook(hp, dir, opts));

  if (!isEnabled(payload)) {
    return event === 'PreToolUse' ? PASS : {}; // Tuval etkin degil: agy'nin izin akisi
  }

  if (event === 'SessionStart' || event === 'PreInvocation') {
    if (event === 'PreInvocation' && Number(payload.invocationNum) > 1) {
      // Sonraki mesajlarda kullanici acikca "Tuval'de goster / ac" derse pasif moddan cikabilsin.
      let hasIntent = false;
      try {
        const niyet = require('./niyet');
        hasIntent = niyet.detectTuvalIntent(String(payload.lastUserInput || '')).intent !== 'none';
      } catch { /* yok */ }
      if (!hasIntent) return {};
    }
    const r = await run({
      hook_event_name: 'UserPromptSubmit',
      session_id: sid,
      cwd,
      prompt: String(payload.lastUserInput || ''),
    }, cwd);

    const h = r && r.json && r.json.hookSpecificOutput;
    const baseCtx = h && typeof h.additionalContext === 'string' ? h.additionalContext : '';
    const isPassiveCtx = baseCtx.includes('pasif (cagri uzerine)');
    const fullCtx = isPassiveCtx ? baseCtx : [baseCtx, agyContextSuffix(sid)].filter(Boolean).join('\n');
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: clip(redact(fullCtx), 9000),
          },
        },
      ],
    };
  }

  if (event === 'PreToolUse') {
    const tc = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
    const mapped = mapToolCall(tc);

    if (!mapped.gated) {
      return PASS; // salt-okunur arac: kapi disi, karar yok
    }

    if (mapped.invalidTool) {
      return {
        decision: 'deny',
        reason: clip(redact(mapped.reason || 'TUVAL: Gecersiz arac cagrisi (fail-closed).'), 10000),
      };
    }

    if (!validSid(sid)) {
      return {
        decision: 'deny',
        reason: 'TUVAL: gecerli conversationId yok; islem ENGELLENDI (fail-closed).',
      };
    }

    if (mapped.isPlanTool) {
      if (mapped.planSessionId !== sid) {
        return {
          decision: 'deny',
          reason: `TUVAL: tuval_plan/tuval_bekle yalniz bu oturumun conversationId degeriyle cagrilabilir (${sid}).`,
        };
      }
      // Plan araci kapi disi (yalniz bu oturum) ama acik izin verilmez: agy'nin MCP izin akisi gecerli (ask).
      // Kapi gozlemi servise bildirilir (kanca uyarisi yalniz gercek PreToolUse gozlemiyle kalkar).
      await (opts.preGoruldu || preGoruldu)(sid, mapped.tool);
      return PASS;
    }

    const r = await run({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      cwd,
      tool_name: mapped.tool,
      tool_input: mapped.input,
      tool_use_id: String(tc.id || ''),
    }, cwd);

    return translatePreDecision(r);
  }

  if (event === 'PostToolUse') {
    const tc = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
    const mapped = mapToolCall(tc);
    if (!mapped.gated || mapped.invalidTool || mapped.isPlanTool) {
      return {};
    }
    await run({
      hook_event_name: 'PostToolUse',
      session_id: sid,
      cwd,
      tool_name: mapped.tool,
      tool_input: mapped.input,
      tool_use_id: String(tc.id || ''),
      tool_response: { isError: Boolean(payload.error) },
    }, cwd);
    return {};
  }

  if (event === 'Stop') {
    if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
      return {};
    }
    const r = await run({
      hook_event_name: 'Stop',
      session_id: sid,
      cwd,
      stop_hook_active: Boolean(payload.stopHookActive || payload.stop_hook_active),
    }, cwd);
    if (r && r.json && r.json.decision === 'block') {
      return {
        decision: 'continue',
        reason: clip(redact(r.json.reason || 'TUVAL: Kullanici onayi bekleniyor.'), 2000),
      };
    }
    return {};
  }

  return {};
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch { /* yok */ }
      resolve(buf);
    };
    const timer = setTimeout(() => {
      try { process.stdin.destroy(); } catch { /* yok */ }
      finish();
    }, timeoutMs || 5000);
    if (timer.unref) timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { if (buf.length < 16 * 1024 * 1024) buf += c; });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

let emitted = false;
function emitJson(obj) {
  if (emitted) return;
  emitted = true;
  const s = JSON.stringify(obj) + '\n';
  try {
    fs.writeSync(1, s);
  } catch {
    try { process.stdout.write(s); } catch { process.exitCode = 2; }
  }
}

async function main() {
  const raw = await readStdin(5000);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    emitJson({
      decision: 'deny',
      reason: 'TUVAL: Hook girdisi gecersiz JSON (fail-closed).',
    });
    return;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    emitJson({
      decision: 'deny',
      reason: 'TUVAL: Hook girdisi gecersiz JSON (fail-closed).',
    });
    return;
  }

  try {
    const res = await handlePayload(payload);
    emitJson(res || {});
  } catch {
    emitJson({
      decision: 'deny',
      reason: 'TUVAL: Hook ic hatasi; islem ENGELLENDI (fail-closed).',
    });
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  findEnabledRoot,
  isEnabled,
  mapToolCall,
  validSid,
  resolveCwd,
  runHook,
  translatePreDecision,
  handlePayload,
  TUVAL_SERVERS,
  PASS,
};
