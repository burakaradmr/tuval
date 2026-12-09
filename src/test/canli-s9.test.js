'use strict';
// Sprint 9 canli ajan testlerinde (gercek Codex CLI 0.167.1 ve agy 1.5.23) bulunan entegrasyon hatalarinin regresyonlari.
// Onaylar TEST SURUCUSU'dur (simulasyon); kanca ve servis gercektir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createApp } = require('../server');
const common = require('../common');
const prototip = require('../prototip');

const HOOK = path.join(__dirname, '..', 'hook.js');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function kur(t) {
  const dir = tmp('tuval-s9c-');
  const app = createApp({ dataDir: dir, token: 'ajan', uiToken: 'arayuz' });
  const port = await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  const call = (m, p, b, tok = 'ajan') => common.request(m, p, b, { baseUrl: base, token: tok, timeoutMs: 5000 });
  return { dir, base, call };
}

// Servis ayni surecte: kanca ASENKRON calistirilir (spawnSync olay dongusunu kilitleyip servisi bekletirdi).
function calistir(script, input, env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [script, '--codex'], { env: { ...process.env, ...env } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => c.kill(), 15000);
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    c.stdin.end(JSON.stringify(input));
  });
}
const kancaEnv = (k) => ({ TUVAL_URL: k.base, TUVAL_DATA: k.dir, TUVAL_TOKEN: 'ajan', TUVAL_GATE_WAIT_MS: '1000' });
async function kanca(k, input) {
  const r = await calistir(HOOK, input, kancaEnv(k));
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim();
  return out ? JSON.parse(out) : null;
}
const karar = (o) => (o && o.hookSpecificOutput ? o.hookSpecificOutput.permissionDecision || 'pass' : (o ? 'pass' : 'karar-yok'));
const yama = (...yollar) => ({ input: ['*** Begin Patch', ...yollar.flatMap((y) => ['*** Add File: ' + y, '+x']), '*** End Patch'].join('\n') });

test('B7 (lider karari: geri alindi): Codex apply_patch taslak klasorune de olsa normal kapida; muafiyet yok', async (t) => {
  const k = await kur(t);
  const proje = tmp('tuval-s9c-proje-');
  t.after(() => fs.rmSync(proje, { recursive: true, force: true }));
  fs.writeFileSync(path.join(proje, '.tuval'), '# test');
  const sid = 'codex-taslak-1';
  const taslak = prototip.ensureDraftDir(k.dir, sid);
  const pre = async (tool_input) => kanca(k, { hook_event_name: 'PreToolUse', session_id: sid, cwd: proje, tool_name: 'apply_patch', tool_input });
  // Plan yok: taslak hedefli yama da no_plan ile reddedilir (bilinen sinir: Codex HTML'i tuval_plan icinde satir ici verir).
  assert.equal(karar(await pre(yama(path.join(taslak, 'ana-sayfa.html'), path.join(taslak, 'ortak.css')))), 'deny');
  assert.equal(karar(await pre(yama(path.join(taslak, 'ana-sayfa.html')))), 'deny');
  assert.equal(karar(await pre(yama(path.join(taslak, 'ana-sayfa.html'), path.join(proje, 'index.html')))), 'deny');
  assert.equal(karar(await pre(yama('index.html'))), 'deny');
  assert.equal(karar(await pre({ input: 'bozuk yama' })), 'deny');
  // Taslak muafiyeti kalmadi: oturum baglami Codex'e taslak yazmasini soylemez.
  const ctx = await kanca(k, { hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: proje, prompt: 'bir site tasarla' });
  const metin = ctx.hookSpecificOutput.additionalContext;
  assert.ok(!metin.includes(taslak), 'Codex baglaminda taslak klasoru yok');
  assert.match(metin, /prototype.*pages.*html/);
});

test('B8 (lider karari: geri alindi): MCP kaynak listeleme araclari da plandan once kapida reddedilir', async (t) => {
  const k = await kur(t);
  const proje = tmp('tuval-s9c-proje-');
  t.after(() => fs.rmSync(proje, { recursive: true, force: true }));
  fs.writeFileSync(path.join(proje, '.tuval'), '# test');
  const pre = async (tool_name) => kanca(k, { hook_event_name: 'PreToolUse', session_id: 'codex-ro-1', cwd: proje, tool_name, tool_input: {} });
  assert.equal(karar(await pre('list_mcp_resources')), 'deny');
  assert.equal(karar(await pre('list_mcp_resource_templates')), 'deny');
  assert.equal(karar(await pre('read_mcp_resource')), 'deny');
});

test('B9 (lider karari: geri alindi): tool_use_id olay kaydinda diger alanlar gibi maskelenir; ozel muafiyet yok', async (t) => {
  assert.equal(common.redactToolUseId, undefined);
  const k = await kur(t);
  const id = 'exec-597a2d08-ab0f-4bcd-9e81-4546c45c01fe';
  await k.call('POST', '/api/event', { session_id: 's9c-ev', type: 'write_done', tool: 'apply_patch', tool_use_id: id, message: id });
  const ev = fs.readFileSync(path.join(k.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'write_done').pop();
  assert.equal(ev.tool_use_id, common.redact(id));
  assert.match(ev.tool_use_id, /REDACTED/);
  assert.match(ev.message, /REDACTED/);
});

test('B2: kanca uyarisi YALNIZ gercek PreToolUse gozlemiyle (kapi istegi ya da pretool_seen) kalkar; prompt_submit ve diger olaylar kaldirmaz', async (t) => {
  const k = await kur(t);
  const item = [{ id: 'a', title: 'A', text: 'a', files: ['index.html'] }];
  const uyari = async (sid) => (await k.call('GET', '/api/sessions/' + sid, undefined, 'arayuz')).json.hookWarning;
  let r = await k.call('POST', '/api/plan', { session_id: 's9c-kancasiz', summary: 's', items: item });
  assert.equal(r.status, 200);
  assert.match(r.json.hook_warning, /kanca/);
  assert.equal(await uyari('s9c-kancasiz'), true);
  // Yalniz istem kancasi ve diger olaylar: uyari kalir.
  await k.call('POST', '/api/session', { session_id: 's9c-kancasiz', prompt: 'p' });
  for (const type of ['write_done', 'stop', 'hook_error', 'bash_done']) await k.call('POST', '/api/event', { session_id: 's9c-kancasiz', type, tool: 'x' });
  assert.equal(await uyari('s9c-kancasiz'), true);
  r = await k.call('POST', '/api/plan', { session_id: 's9c-kancasiz', summary: 's2', items: item });
  assert.match(r.json.hook_warning, /kanca/);
  // Kapi istegi kaldirir.
  await k.call('POST', '/api/gate', { session_id: 's9c-kancasiz', tool_name: 'Write', tool_use_id: 'g1', wait_ms: 0, file_path: 'index.html', summary: 'x' });
  assert.equal(await uyari('s9c-kancasiz'), false);
  // pretool_seen (kapinin muaf plan-araci yolundan) kaldirir.
  await k.call('POST', '/api/event', { session_id: 's9c-pre', type: 'pretool_seen', tool: 'mcp__tuval__tuval_plan' });
  r = await k.call('POST', '/api/plan', { session_id: 's9c-pre', summary: 's', items: item });
  assert.equal(r.json.hook_warning, undefined);
  assert.equal(await uyari('s9c-pre'), false);
});

test('B2: Codex PreToolUse kancasi plan araci (muaf) cagrisinda pretool_seen gonderir; UserPromptSubmit gondermez', async (t) => {
  const k = await kur(t);
  const proje = tmp('tuval-s9c-proje-');
  t.after(() => fs.rmSync(proje, { recursive: true, force: true }));
  fs.writeFileSync(path.join(proje, '.tuval'), '# test');
  await kanca(k, { hook_event_name: 'UserPromptSubmit', session_id: 'codex-pre-1', cwd: proje, prompt: 'p' });
  assert.equal((await k.call('GET', '/api/sessions/codex-pre-1', undefined, 'arayuz')).json.hookWarning, false, 'henuz plan yok');
  await k.call('POST', '/api/plan', { session_id: 'codex-pre-1', summary: 's', items: [{ id: 'a', title: 'A', text: 'a', files: ['index.html'] }] });
  assert.equal((await k.call('GET', '/api/sessions/codex-pre-1', undefined, 'arayuz')).json.hookWarning, true, 'istem kancasi yetmez');
  const o = await kanca(k, { hook_event_name: 'PreToolUse', session_id: 'codex-pre-1', cwd: proje, tool_name: 'mcp__tuval__tuval_plan', tool_input: { session_id: 'codex-pre-1' } });
  assert.equal(karar(o), 'pass');
  assert.equal((await k.call('GET', '/api/sessions/codex-pre-1', undefined, 'arayuz')).json.hookWarning, false);
});

test('B2: plan cikti metni kanca uyarisini ajana (kullaniciya iletmesi icin) tasir', async (t) => {
  const k = await kur(t);
  const { submitPlan } = require('../plan-core');
  const eski = process.env.TUVAL_TOKEN;
  process.env.TUVAL_TOKEN = 'ajan';
  t.after(() => { if (eski === undefined) delete process.env.TUVAL_TOKEN; else process.env.TUVAL_TOKEN = eski; });
  const r = await submitPlan({ session: 's9c-pc', cwd: k.dir, url: k.base,
    plan: { summary: 's', items: [{ id: 'a', kind: 'feature', title: 'A', text: 'a', files: ['index.html'] }] } });
  assert.match(r.text, /UYARI \(kullaniciya ilet\): .*kanca/);
});

test('B1c: prototip modulu yuklenemezse kanca yasar: proje yazimi yine deny, taslak muafiyeti yok (fail-closed)', async (t) => {
  const k = await kur(t);
  const kopya = tmp('tuval-s9c-kopya-');
  const proje = tmp('tuval-s9c-proje-');
  t.after(() => { fs.rmSync(kopya, { recursive: true, force: true }); fs.rmSync(proje, { recursive: true, force: true }); });
  for (const f of ['hook.js', 'common.js']) fs.copyFileSync(path.join(__dirname, '..', f), path.join(kopya, f));
  fs.writeFileSync(path.join(proje, '.tuval'), '# test');
  const sid = 'codex-eksik-1';
  const taslak = prototip.ensureDraftDir(k.dir, sid);
  const run = (input) => calistir(path.join(kopya, 'hook.js'), input, kancaEnv(k));
  let r = await run({ hook_event_name: 'PreToolUse', session_id: sid, cwd: proje, tool_name: 'Write', tool_input: { file_path: path.join(taslak, 'a.html'), content: 'x' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', 'taslak muafiyeti olmadan kapi');
  assert.match(r.stderr, /prototip modulu yuklenemedi/);
  r = await run({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: proje, prompt: 'p' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /tuval_plan/);
});
