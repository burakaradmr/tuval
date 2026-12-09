'use strict';
// Tailscale otomatik algilama, guvenli (sir icermeyen) onay baglantisi ve tuval_plan'in bloklamadan donmesi testleri.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const uzak = require('../uzak');
const { createApp } = require('../server');
const { request } = require('../common');
const agyHook = require('../agy-hook');

const ROOT = path.resolve(__dirname, '../..');
const MCP = path.resolve(__dirname, '../mcp.js');
const HOOK = path.resolve(__dirname, '../hook.js');
const mkTmp = (p = 'tuval-ts-link-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('Tailscale tercihi: aktifse otomatik acilir, yoksa yerel kalir, --no-tailscale/TUVAL_TAILSCALE=0 kapatir', () => {
  const tsUp = () => ({ available: true, backendState: 'Running', ip: '100.121.10.92', magicDns: 'node1.tailnet.ts.net', reason: null });
  const tsDown = () => ({ available: false, backendState: null, ip: null, magicDns: null, reason: 'not-installed' });

  const autoUp = uzak.resolveTailscalePreference({ flags: new Set(), env: {}, detectTailscale: tsUp });
  assert.equal(autoUp.mode, 'auto');
  assert.equal(autoUp.enabled, true);
  assert.equal(autoUp.info.ip, '100.121.10.92');

  const autoDown = uzak.resolveTailscalePreference({ flags: new Set(), env: {}, detectTailscale: tsDown });
  assert.equal(autoDown.mode, 'auto');
  assert.equal(autoDown.enabled, false);

  const optOutFlag = uzak.resolveTailscalePreference({ flags: new Set(['--no-tailscale']), env: {}, detectTailscale: tsUp });
  assert.equal(optOutFlag.mode, 'off');
  assert.equal(optOutFlag.enabled, false);

  const optOutEnv = uzak.resolveTailscalePreference({ flags: new Set(), env: { TUVAL_TAILSCALE: '0' }, detectTailscale: tsUp });
  assert.equal(optOutEnv.mode, 'off');
  assert.equal(optOutEnv.enabled, false);

  const optInFlag = uzak.resolveTailscalePreference({ flags: new Set(['--tailscale']), env: {}, detectTailscale: tsDown });
  assert.equal(optInFlag.mode, 'on');
  assert.equal(optInFlag.enabled, true);
});

test('POST /api/session ve /api/plan Tailscale aktifken telefon adresini doner, bootstrap sirri ASLA sizmaz, oz-onay engelli kalir', async (t) => {
  const dir = mkTmp();
  const AGENT = 'TEST-AGENT-TS-1';
  const UI = 'TEST-UI-TS-1';
  const app = createApp({
    dataDir: dir,
    token: AGENT,
    uiToken: UI,
    tailscale: { ip: '100.101.102.103', magicDns: 'phone-test.tailnet.ts.net', bindIp: '127.0.0.1' },
  });
  const port = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const setupUrl = app.getSetupUrl();
  const bootKey = new URL(setupUrl).searchParams.get('key');

  const sRes = await request('POST', '/api/session', { session_id: 'ts-s1', cwd: ROOT, prompt: 'test' }, { baseUrl, token: AGENT });
  assert.equal(sRes.status, 200);
  assert.equal(sRes.json.access.tailscaleEnabled, true);
  assert.equal(sRes.json.access.tailscaleIpUrl, `http://100.101.102.103:${port}/`);
  assert.equal(sRes.json.access.tailscaleDnsUrl, `http://phone-test.tailnet.ts.net:${port}/`);
  assert.equal(sRes.json.access.preferredUrl, `http://100.101.102.103:${port}/`);
  assert.ok(!JSON.stringify(sRes.json).includes(bootKey), 'bootstrap anahtari /api/session yanitinda olmamali');
  assert.ok(!JSON.stringify(sRes.json).includes('bootstrap?key='));

  const pRes = await request('POST', '/api/plan', {
    session_id: 'ts-s1',
    cwd: ROOT,
    summary: 'Tailscale baglanti testi',
    items: [{ id: 'hero', kind: 'component', title: 'Baslik', text: 'Baslik gorunur.', files: ['index.html'] }],
  }, { baseUrl, token: AGENT });
  assert.equal(pRes.status, 200);
  assert.equal(pRes.json.access.tailscaleIpUrl, `http://100.101.102.103:${port}/`);
  assert.equal(pRes.json.access.tailscaleDnsUrl, `http://phone-test.tailnet.ts.net:${port}/`);
  assert.match(pRes.json.access.tailscaleOpenUrl, new RegExp(`^http://100\\.101\\.102\\.103:${port}/open\\?t=[0-9a-f]{64}$`));
  assert.match(pRes.json.access.tailscaleDnsOpenUrl, new RegExp(`^http://phone-test\\.tailnet\\.ts\\.net:${port}/open\\?t=[0-9a-f]{64}$`));
  assert.ok(!JSON.stringify(pRes.json).includes(bootKey), 'bootstrap anahtari /api/plan yanitinda olmamali');
  assert.ok(!JSON.stringify(pRes.json).includes('bootstrap?key='));

  // Guvenlik siniri: ajan donen /open baglantisini sunucunun kendisinden (127.0.0.1) ASLA kullanamaz (403).
  const openPath = new URL(pRes.json.access.tailscaleOpenUrl).pathname + new URL(pRes.json.access.tailscaleOpenUrl).search;
  const selfOpenAttempt = await fetch(`${baseUrl}${openPath}`);
  assert.equal(selfOpenAttempt.status, 403);
  const unauthState = await fetch(`${baseUrl}/api/state`);
  assert.equal(unauthState.status, 401);
  const selfApprove = await request('POST', '/api/sessions/ts-s1/approve', { expectedRevision: 1 }, { baseUrl, token: AGENT });
  assert.equal(selfApprove.status, 403);
});

test('MCP tuval_plan bloklamadan hemen doner ve Tailscale baglantisini sohbet oncesi sunar', async (t) => {
  const dir = mkTmp();
  const AGENT = 'TEST-AGENT-MCP-TS';
  const app = createApp({
    dataDir: dir,
    token: AGENT,
    tailscale: { ip: '100.101.102.103', magicDns: 'studio.tailnet.ts.net', bindIp: '127.0.0.1' },
  });
  const port = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  // Bilerek uzun WAIT_MS (60 sn) verilir: tuval_plan bloklamadan <1 sn icinde donmeli!
  const child = spawn(process.execPath, [MCP], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, TUVAL_DATA: dir, TUVAL_URL: baseUrl, TUVAL_TOKEN: AGENT, TUVAL_MCP_WAIT_MS: '60000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 0;
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p.resolve(msg); }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error('MCP zaman asimi')), 5000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    rl.close();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const t0 = Date.now();
  const res = await rpc('tools/call', {
    name: 'tuval_plan',
    arguments: {
      session_id: 'mcp-ts-1',
      summary: 'Aninda baglanti testi',
      items: [{ id: 'nav', kind: 'component', title: 'Menu', text: 'Menu ustte durur.', files: ['index.html'] }],
    },
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 3000, `tuval_plan bloklamamaliydi (${elapsedMs}ms surdu)`);
  const out = res.result;
  assert.equal(out.isError, false);
  assert.equal(out.structuredContent.status, 'pending');
  assert.equal(out.structuredContent.submittedOnly, true);
  assert.equal(out.structuredContent.access.tailscaleIpUrl, `http://100.101.102.103:${port}/`);
  assert.match(out.structuredContent.access.tailscaleOpenUrl, new RegExp(`^http://100\\.101\\.102\\.103:${port}/open\\?t=[0-9a-f]{64}$`));
  assert.match(out.content[0].text, new RegExp(`http://100\\.101\\.102\\.103:${port}/open\\?t=[0-9a-f]{64}`));
  assert.match(out.content[0].text, new RegExp(`http://studio\\.tailnet\\.ts\\.net:${port}/open\\?t=[0-9a-f]{64}`));
  assert.match(out.content[0].text, /sohbet ekraninda.*Tuval onay baglantisini/);
  assert.match(out.content[0].text, /tuval_bekle/);
  assert.doesNotMatch(out.content[0].text, /bootstrap\?key=/);
});

test('verifyRemoteTailscalePeer: yalniz ayni kullanicinin uzak (self olmayan, sharee olmayan) Tailscale cihazini kabul eder', () => {
  const status = {
    BackendState: 'Running',
    Self: { TailscaleIPs: ['100.121.10.92'], UserID: 42 },
    Peer: {
      phone: { HostName: 'Redmi', OS: 'android', TailscaleIPs: ['100.106.239.57'], UserID: 42, ShareeNode: false },
      laptop: { HostName: 'BurakPC', OS: 'windows', TailscaleIPs: ['100.118.106.104'], UserID: 42, ShareeNode: false },
      sharee: { HostName: 'Guest', OS: 'linux', TailscaleIPs: ['100.99.1.2'], UserID: 42, ShareeNode: true },
      otherUser: { HostName: 'Other', OS: 'macos', TailscaleIPs: ['100.99.1.3'], UserID: 99, ShareeNode: false },
      tagged: { HostName: 'TaggedSrv', OS: 'linux', TailscaleIPs: ['100.99.1.5'], UserID: 42, ShareeNode: false, Tags: ['tag:server'] },
    },
  };
  assert.equal(uzak.verifyRemoteTailscalePeer('127.0.0.1', { selfIp: '100.121.10.92', status }).ok, false);
  assert.equal(uzak.verifyRemoteTailscalePeer('::1', { selfIp: '100.121.10.92', status }).ok, false);
  assert.equal(uzak.verifyRemoteTailscalePeer('192.168.1.5', { selfIp: '100.121.10.92', status }).ok, false);
  assert.equal(uzak.verifyRemoteTailscalePeer('100.121.10.92', { selfIp: '100.121.10.92', status }).reason, 'self-ip-forbidden');
  assert.equal(uzak.verifyRemoteTailscalePeer('::ffff:100.121.10.92', { selfIp: '100.121.10.92', status }).reason, 'self-ip-forbidden');
  assert.equal(uzak.verifyRemoteTailscalePeer('100.99.1.2', { selfIp: '100.121.10.92', status }).reason, 'sharee-node-forbidden');
  assert.equal(uzak.verifyRemoteTailscalePeer('100.99.1.3', { selfIp: '100.121.10.92', status }).reason, 'different-user-forbidden');
  assert.equal(uzak.verifyRemoteTailscalePeer('100.99.1.5', { selfIp: '100.121.10.92', status }).reason, 'tagged-node-forbidden');
  assert.equal(uzak.verifyRemoteTailscalePeer('100.99.1.4', { selfIp: '100.121.10.92', status }).reason, 'unknown-peer');

  const okPhone = uzak.verifyRemoteTailscalePeer('100.106.239.57', { selfIp: '100.121.10.92', status });
  assert.equal(okPhone.ok, true);
  assert.equal(okPhone.hostName, 'Redmi');
  const okMapped = uzak.verifyRemoteTailscalePeer('::ffff:100.118.106.104', { selfIp: '100.121.10.92', status });
  assert.equal(okMapped.ok, true);
  assert.equal(okMapped.hostName, 'BurakPC');
});

test('/open?t=: yerel/self deneme jetonu yakmaz (403); dogrulanmis uzak cihaz tek kullanimla oturum acar ve oturuma atlar', async (t) => {
  const dir = mkTmp('tuval-open-peer-');
  const AGENT = 'TEST-AGENT-OPEN-1';
  let simulatedPeer = { ok: false, reason: 'self-ip-forbidden', ip: '100.101.102.103' };
  const app = createApp({
    dataDir: dir,
    token: AGENT,
    tailscale: { ip: '100.101.102.103', magicDns: 'open-test.tailnet.ts.net', bindIp: '127.0.0.1' },
    verifyRemotePeer: () => simulatedPeer,
  });
  const port = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pRes = await request('POST', '/api/plan', {
    session_id: 'open-s1',
    cwd: ROOT,
    summary: 'Dogrudan acilis testi',
    items: [{ id: 'card', kind: 'component', title: 'Kart', text: 'Kart gorunur.', files: ['index.html'] }],
  }, { baseUrl, token: AGENT });
  assert.equal(pRes.status, 200);
  const openUrl = new URL(pRes.json.access.tailscaleOpenUrl);
  const openToken = openUrl.searchParams.get('t');
  const tsHost = `100.101.102.103:${port}`;

  const rawReq = (method, reqPath, headers = {}, body = null) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

  // 1) Ajan/sunucu kendisi dener -> 403, jeton yanmaz!
  const selfRes = await rawReq('GET', `${openUrl.pathname}${openUrl.search}`, { host: tsHost });
  assert.equal(selfRes.status, 403);

  // 2) Dogrulanmis uzak cihaz ama CSRF alt-kaynak istegi (no-cors / image) veya on yukleme (Sec-Purpose) -> 403, jeton yanmaz!
  simulatedPeer = { ok: true, ip: '100.106.239.57', hostName: 'Redmi', os: 'android' };
  const csrfRes = await rawReq('GET', `${openUrl.pathname}${openUrl.search}`, {
    host: tsHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image',
  });
  assert.equal(csrfRes.status, 403);
  const prefetchRes = await rawReq('GET', `${openUrl.pathname}${openUrl.search}`, {
    host: tsHost, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-purpose': 'prefetch',
  });
  assert.equal(prefetchRes.status, 403);

  // 3) Dogrulanmis uzak cihazdan gercek ust-duzey gezinme (cross-site chat linki tiklamasi) -> 200!
  const okRes = await rawReq('GET', `${openUrl.pathname}${openUrl.search}`, {
    host: tsHost, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  });
  assert.equal(okRes.status, 200, okRes.body);
  const html = okRes.body;
  const uiKey = JSON.parse(html.match(/sessionStorage\.setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]);
  assert.match(html, /location\.replace\("\/\?session=open-s1"\)/);

  // 4) Tek kullanim: ikinci kez ayni /open baglantisi -> 403!
  const reuseRes = await rawReq('GET', `${openUrl.pathname}${openUrl.search}`, {
    host: tsHost, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  });
  assert.equal(reuseRes.status, 403);

  // 5) Acilan oturumla /api/state ve onay gercekten calisir!
  const stRes = await rawReq('GET', '/api/state', { host: tsHost, 'x-tuval-ui': uiKey });
  assert.equal(stRes.status, 200);
  const appRes = await rawReq('POST', '/api/sessions/open-s1/approve', {
    host: tsHost, origin: `http://${tsHost}`, 'content-type': 'application/json', 'x-tuval-ui': uiKey,
  }, JSON.stringify({ expectedRevision: 1, actor: 'phone-test' }));
  assert.equal(appRes.status, 200);

  // 6) Jeton diske (model.json / events.jsonl) ASLA yazilmaz!
  for (const fname of ['model.json', 'events.jsonl']) {
    const fpath = path.join(dir, fname);
    if (fs.existsSync(fpath)) {
      assert.ok(!fs.readFileSync(fpath, 'utf8').includes(openToken), `open token ${fname} dosyasina sizmamali`);
    }
  }
});

test('Tum ajan kancalari (Claude, Codex, Antigravity) oturum baglaminda Tailscale adresini alir; yerel mod bozulmaz', async (t) => {
  const dirTs = mkTmp('tuval-hook-ts-');
  const dirLocal = mkTmp('tuval-hook-loc-');
  const proj = mkTmp('tuval-hook-proj-');
  fs.writeFileSync(path.join(proj, '.tuval'), '# test\n');
  const AGENT = 'TEST-AGENT-HOOK-TS';

  const appTs = createApp({
    dataDir: dirTs,
    token: AGENT,
    tailscale: { ip: '100.101.102.103', magicDns: 'host1.tailnet.ts.net', bindIp: '127.0.0.1' },
  });
  const portTs = await appTs.listen(0, '127.0.0.1');
  const appLocal = createApp({ dataDir: dirLocal, token: AGENT, tailscale: false });
  const portLocal = await appLocal.listen(0, '127.0.0.1');

  t.after(async () => {
    await appTs.close();
    await appLocal.close();
    fs.rmSync(dirTs, { recursive: true, force: true });
    fs.rmSync(dirLocal, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  const runHookOnce = (args, payload, envExtra) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [HOOK, ...args], {
      cwd: proj,
      env: { ...process.env, TUVAL_TOKEN: AGENT, CLAUDE_PROJECT_DIR: proj, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('close', () => resolve(JSON.parse(out)));
    c.stdin.end(JSON.stringify(payload));
  });

  // 1) Claude eklenti + Tailscale aktif
  const claudeTs = await runHookOnce(['--eklenti'], {
    hook_event_name: 'UserPromptSubmit', session_id: 'h-claude-ts', cwd: proj, prompt: 'tasarla',
  }, { TUVAL_DATA: dirTs, TUVAL_URL: `http://127.0.0.1:${portTs}` });
  const cCtx = claudeTs.hookSpecificOutput.additionalContext;
  assert.match(cCtx, new RegExp(`http://100\\.101\\.102\\.103:${portTs}/`));
  assert.match(cCtx, /tuval_bekle/);
  assert.doesNotMatch(cCtx, /bootstrap\?key=/);

  // 2) Codex + Tailscale aktif
  const codexTs = await runHookOnce(['--codex'], {
    hook_event_name: 'UserPromptSubmit', session_id: 'h-codex-ts', cwd: proj, prompt: 'tasarla',
  }, { TUVAL_DATA: dirTs, TUVAL_URL: `http://127.0.0.1:${portTs}` });
  assert.match(codexTs.hookSpecificOutput.additionalContext, new RegExp(`http://100\\.101\\.102\\.103:${portTs}/`));

  // 3) Antigravity PreInvocation + Tailscale aktif
  const prevUrl = process.env.TUVAL_URL;
  const prevData = process.env.TUVAL_DATA;
  const prevTok = process.env.TUVAL_TOKEN;
  process.env.TUVAL_URL = `http://127.0.0.1:${portTs}`;
  process.env.TUVAL_DATA = dirTs;
  process.env.TUVAL_TOKEN = AGENT;
  try {
    const agyRes = await agyHook.handlePayload({
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      conversationId: 'h-agy-ts',
      cwd: proj,
      lastUserInput: 'tasarla',
    });
    const agyMsg = agyRes.injectSteps[0].systemMessage.systemMessage;
    assert.match(agyMsg, new RegExp(`http://100\\.101\\.102\\.103:${portTs}/`));
    assert.match(agyMsg, /tuval_plan/);
    assert.match(agyMsg, /tuval_bekle/);
    assert.doesNotMatch(agyMsg, /bootstrap\?key=/);
  } finally {
    if (prevUrl === undefined) delete process.env.TUVAL_URL; else process.env.TUVAL_URL = prevUrl;
    if (prevData === undefined) delete process.env.TUVAL_DATA; else process.env.TUVAL_DATA = prevData;
    if (prevTok === undefined) delete process.env.TUVAL_TOKEN; else process.env.TUVAL_TOKEN = prevTok;
  }

  // 4) Tailscale kapali: yerel kullanim bozulmaz
  const claudeLocal = await runHookOnce(['--eklenti'], {
    hook_event_name: 'UserPromptSubmit', session_id: 'h-claude-loc', cwd: proj, prompt: 'tasarla',
  }, { TUVAL_DATA: dirLocal, TUVAL_URL: `http://127.0.0.1:${portLocal}` });
  const lCtx = claudeLocal.hookSpecificOutput.additionalContext;
  assert.match(lCtx, new RegExp(`http://127\\.0\\.0\\.1:${portLocal}/`));
  assert.doesNotMatch(lCtx, /Tailscale \(telefon/);
});
