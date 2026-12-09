// Tuval'in Claude Code kancalarini omp olaylarina baglar.
// Kapi mantigi yeniden yazilmaz: src/hook.js ayni girdiyle calistirilir, karar cevrilir.
// Yalniz proje kokunde ".tuval" isareti varsa devreye girer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_RUNNER = path.join(DIR, 'hook-run.js');
const MARKER = '.tuval';
const BRIDGE_TIMEOUT_MS = 280000;
const GATE_WAIT_MS = 240000;

// omp araci -> Claude Code araci. Yalniz kapiya giren araclar.
const TOOLS = {
  write: 'Write',
  edit: 'Edit',
  multiedit: 'MultiEdit',
  ast_edit: 'Edit',
  patch: 'Edit',
  apply_patch: 'Edit',
  bash: 'Bash',
  powershell: 'PowerShell',
  eval: 'Bash',
  python: 'Bash',
};
const READONLY_TOOLS = new Set([
  'read', 'glob', 'grep', 'find', 'ls', 'todo', 'wait', 'lsp', 'web_search', 'ask', 'view',
]);
// Tuval'in kendi plan araclari (mcp__tuval_plan / mcp__tuval_bekle) kapi disi (oturum kimligi dogrulanarak).
const PLAN_TOOL = /^mcp__tuval_(?:plan|bekle|ek_oku|proje_baglami)$/;

// omp, MCP araclarini write araciyla xd://<arac> yazarak cagirir; Tuval'in kendi plan araci kapi disi.
const PLAN_DEVICE = /^xd:\/\/mcp__tuval_(?:plan|bekle|ek_oku|proje_baglami)$/;
function planDevice(file) { return typeof file === 'string' && PLAN_DEVICE.test(file); }
function validPlanDeviceSession(content, sid) {
  if (!sid || typeof sid !== 'string' || !/^[\w.\-:]{1,100}$/.test(sid)) return false;
  const s = String(content == null ? '' : content).trim();
  if (!s) return false;
  try {
    const j = JSON.parse(s);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
    const target = typeof j.session_id === 'string'
      ? j.session_id
      : (j.params && typeof j.params.session_id === 'string'
        ? j.params.session_id
        : (j.arguments && typeof j.arguments.session_id === 'string' ? j.arguments.session_id : ''));
    return target === sid;
  } catch {
    return false;
  }
}

function isEnabled(cwd) {
  try { return fs.statSync(path.join(cwd || '.', MARKER)).isFile(); } catch { return false; }
}

function sessionId(ctx) {
  try {
    const id = ctx.sessionManager.getSessionId();
    return typeof id === 'string' && /^[\w.\-:]{1,100}$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

function firstPath(input) {
  if (typeof input.path === 'string' && input.path) return input.path;
  if (Array.isArray(input.paths) && typeof input.paths[0] === 'string') return input.paths[0];
  if (typeof input.file_path === 'string') return input.file_path;
  return '';
}

// omp arac girdisini Tuval'in bekledigi Claude bicimine cevir.
function mapInput(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (tool === 'Write') return { file_path: firstPath(i), content: String(i.content == null ? '' : i.content) };
  if (tool === 'Edit') {
    // omp varsayilan "hashline" duzenlemesi tek "input" yamasi tasir; kapi butun yamayi gorur.
    const patch = typeof i.input === 'string'
      ? i.input
      : (typeof i.patch === 'string' ? i.patch : (typeof i.replacement === 'string' ? i.replacement : ''));
    return { file_path: firstPath(i), old_string: String(i.pattern || patch), new_string: String(i.replacement || '') };
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = i.command ?? i.code ?? i.script ?? '';
    return { command: String(cmd == null ? '' : cmd) };
  }
  return i;
}

// Edit yamasi dosya bolumundeki [yol#ETIKET] basligini tasir.
function mapEditInput(input) {
  const out = mapInput('Edit', input);
  if (input && typeof input.input === 'string') {
    const re = /\[([^#\]\r\n]+)#[0-9A-Fa-f]{4}\]/g;
    const files = new Set();
    let m;
    while ((m = re.exec(input.input)) !== null) {
      files.add(m[1].trim());
    }
    if (files.size > 1) {
      out.multiFileError = true;
    } else if (!out.file_path && files.size === 1) {
      out.file_path = Array.from(files)[0];
    }
  }
  return out;
}

// pi.exec kullanilmaz: omp'nin kendi calistirilabilirini (omp.exe) baslatir. Gercek node gerekir.
function spawnNode(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('node', args, {
      cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish({ failed: 'node baslatilamadi: ' + e.message }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* yok */ }
      finish({ failed: 'Tuval kancasi zaman asimina ugradi.' });
    }, BRIDGE_TIMEOUT_MS);
  });
}

async function runHook(payload, cwd) {
  const file = path.join(os.tmpdir(), 'tuval-omp-' + crypto.randomUUID() + '.json');
  fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  try {
    const result = await spawnNode([HOOK_RUNNER, file, cwd, String(GATE_WAIT_MS)], cwd);
    const stdout = String((result && result.stdout) || '').trim();
    if (result.failed) return { failed: result.failed };
    const stderr = String(result.stderr || '').trim();
    if (result.code !== 0) return { failed: 'Tuval kancasi cikis kodu ' + result.code + (stderr ? ': ' + stderr.slice(0, 500) : '') };
    if (!stdout) return { empty: true, stderr };
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { return { failed: 'Tuval kancasi gecersiz JSON dondurdu.' }; }
    return { json: parsed, stderr };
  } catch (e) {
    return { failed: 'Tuval kancasi calistirilamadi: ' + (e && e.message) };
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* yok */ }
  }
}

function decision(result) {
  if (!result || result.failed) {
    const why = (result && result.failed) || 'Bilinmeyen kanca hatasi.';
    return { block: true, reason: 'TUVAL: ' + why + ' Islem ENGELLENDI (fail-closed).' };
  }
  if (result.empty) return { empty: true };
  const out = result.json;
  if (!out || typeof out !== 'object' || Array.isArray(out)) {
    return { block: true, reason: 'TUVAL: Beklenmeyen kanca ciktisi (fail-closed).' };
  }
  const h = out.hookSpecificOutput;
  if (h && h.permissionDecision === 'deny') {
    return { block: true, reason: h.permissionDecisionReason || 'TUVAL: islem engellendi.' };
  }
  if (out.decision === 'block' || out.decision === 'deny') {
    return { block: true, reason: out.reason || 'TUVAL: islem engellendi.' };
  }
  if (h && (h.permissionDecision === 'allow' || (h.permissionDecision === undefined && typeof h.additionalContext === 'string'))) {
    return h.additionalContext ? { additionalContext: h.additionalContext } : {};
  }
  if (out.decision === 'allow') return {};
  return { block: true, reason: 'TUVAL: Beklenmeyen kanca ciktisi (fail-closed).' };
}

export default function create(pi) {
  pi.setLabel('Tuval karar kapisi');

  pi.on('before_agent_start', async (event, ctx) => {
    if (!isEnabled(ctx.cwd) || event.reason === 'revive') return;
    const sid = sessionId(ctx);
    const r = await runHook({
      hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: ctx.cwd, prompt: String(event.prompt || ''),
    }, ctx.cwd);
    const d = decision(r);
    if (!d.additionalContext) return;
    return { message: { customType: 'tuval', content: d.additionalContext, display: false } };
  });

  pi.on('tool_call', async (event, ctx) => {
    if (!isEnabled(ctx.cwd)) return;
    const rawName = typeof event.toolName === 'string' ? event.toolName.trim() : '';
    if (!rawName) {
      return { block: true, reason: 'TUVAL: Arac adi bos; islem ENGELLENDI (fail-closed).' };
    }
    if (READONLY_TOOLS.has(rawName)) return;

    const sid = sessionId(ctx);
    if (!sid) {
      return { block: true, reason: 'TUVAL: oturum kimligi alinamadi; islem ENGELLENDI (fail-closed).' };
    }

    if (PLAN_TOOL.test(rawName)) {
      const targetSid = event.input && typeof event.input === 'object' ? event.input.session_id : undefined;
      if (targetSid !== sid) {
        return { block: true, reason: `TUVAL: ${rawName} yalniz bu oturumun kimligiyle cagrilabilir (session_id: ${sid}).` };
      }
      return undefined;
    }

    if (event.input && Array.isArray(event.input.paths) && event.input.paths.length > 1) {
      return { block: true, reason: 'TUVAL: Tek aracta birden fazla dosya yolu (paths) desteklenmez (fail-closed).' };
    }

    const tool = TOOLS[rawName] || ('mcp__omp__' + rawName);
    const input = tool === 'Edit' ? mapEditInput(event.input) : mapInput(tool, event.input);
    if (input && input.multiFileError) {
      return { block: true, reason: 'TUVAL: Tek duzenleme yamasinda birden fazla dosya desteklenmez (fail-closed).' };
    }
    if (tool === 'Write' && planDevice(input.file_path)) {
      if (!validPlanDeviceSession(input.content, sid)) {
        return { block: true, reason: `TUVAL: plan MCP cihazi yalniz bu oturumun kimligiyle cagrilabilir (session_id: ${sid}).` };
      }
      return undefined; // kendi plan MCP'si
    }
    if ((tool === 'Write' || tool === 'Edit') && !String(input.file_path || '').trim()) {
      return { block: true, reason: 'TUVAL: Yazma/duzenleme aracinda dosya yolu bos (fail-closed).' };
    }

    const r = await runHook({
      hook_event_name: 'PreToolUse', session_id: sid, cwd: ctx.cwd,
      tool_name: tool, tool_input: input, tool_use_id: String(event.toolCallId || ''),
    }, ctx.cwd);
    const d = decision(r);
    if (d.block) return { block: true, reason: d.reason };
    if (d.additionalContext) return { additionalContext: d.additionalContext };
    // Bos cikti = kapi karar vermedi (gecis veya salt-okunur komut). Hata/exit!=0 fail-closed olur.
    return undefined;
  });

  pi.on('tool_result', async (event, ctx) => {
    if (!isEnabled(ctx.cwd)) return;
    const rawName = typeof event.toolName === 'string' ? event.toolName.trim() : '';
    if (!rawName || READONLY_TOOLS.has(rawName) || PLAN_TOOL.test(rawName)) return;
    const tool = TOOLS[rawName] || ('mcp__omp__' + rawName);
    const input = tool === 'Edit' ? mapEditInput(event.input) : mapInput(tool, event.input);
    if (tool === 'Write' && planDevice(input.file_path)) return undefined;
    await runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId(ctx), cwd: ctx.cwd,
      tool_name: tool, tool_input: input, tool_use_id: String(event.toolCallId || ''),
      tool_response: { isError: !!event.isError },
    }, ctx.cwd);
    return undefined;
  });

  pi.on('session_stop', async (_event, ctx) => {
    if (!isEnabled(ctx.cwd)) return;
    const r = await runHook({
      hook_event_name: 'Stop', session_id: sessionId(ctx), cwd: ctx.cwd,
    }, ctx.cwd);
    const d = decision(r);
    if (d.block) return { decision: 'block', reason: d.reason };
    return undefined;
  });
}

export const _test = { isEnabled, mapInput, mapEditInput, decision, planDevice, validPlanDeviceSession, TOOLS, READONLY_TOOLS, PLAN_TOOL };
