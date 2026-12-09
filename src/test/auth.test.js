'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../server');

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-auth-test-'));
  const app = createApp({ dataDir: dir, token: 'TEST-agent', ...options });
  t.after(async () => {
    await app.close();
    assert.equal(path.dirname(dir), os.tmpdir());
    assert(path.basename(dir).startsWith('tuval-auth-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  const request = (url, headers = {}, body, method = body ? 'POST' : 'GET') =>
    fetch(new URL(url, base), { method, headers, body: body && JSON.stringify(body), redirect: 'manual' });
  const agent = { 'x-tuval-token': 'TEST-agent', 'content-type': 'application/json' };
  await request('/api/plan', agent, { session_id: 'TEST', items: [{ id: 'one', title: 'Test', text: 'Test only' }] });
  return { app, base, request, agent };
}

test('public HTML and agent credentials cannot bootstrap or approve; browser setup is single-use', async t => {
  const { app, base, request, agent } = await fixture(t);
  const setup = app.getSetupUrl();
  const key = new URL(setup).searchParams.get('key');
  assert.notEqual(key, app.token); assert.notEqual(key, app.uiToken);
  for (const url of ['/', '/index.html']) {
    const r = await request(url); const html = await r.text();
    assert.equal(r.status, 200); assert.equal(r.headers.get('set-cookie'), null);
    for (const value of [app.token, app.uiToken, key]) assert(!html.includes(value));
    assert(html.includes("const TOKEN = 'cookie-auth'"));
  }
  const approve = '/api/sessions/TEST/approve';
  const body = { expectedRevision: 1 };
  assert.equal((await request(approve, {}, body)).status, 401);
  assert.equal((await request(approve, { 'x-tuval-token': 'cookie-auth' }, body)).status, 401);
  assert.equal((await request(approve, agent, body)).status, 403);
  assert.equal((await request(approve, { 'x-tuval-token': app.uiToken }, body)).status, 401);
  assert.equal((await request('/bootstrap?key=' + app.token)).status, 403);
  assert.equal((await request(setup, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const results = await Promise.all([request(setup), request(setup)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
  const r = results.find(r => r.status === 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'; script-src 'nonce-/);
  const bootHtml = await r.text();
  const uiKey = JSON.parse(bootHtml.match(/sessionStorage\.setItem\('tuval_ui',("[0-9a-f]{64}")\)/)[1]);
  assert(!bootHtml.includes(key)); assert(!bootHtml.includes(app.token));
  const setCookie = r.headers.get('set-cookie');
  assert.match(setCookie, /; Path=\/api\/; HttpOnly; SameSite=Strict/);
  assert(!setCookie.includes(key)); assert(!setCookie.includes(uiKey), 'cerez onay sirrini tasimaz');
  const cookie = setCookie.split(';')[0];
  // Cerez porta bagli degildir; sizsa bile hicbir JSON/karar ucunu acmaz (yalniz GET .png).
  assert.equal((await request('/api/state', { cookie })).status, 401);
  const cookieBrowser = { cookie, origin: base, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  assert.equal((await request(approve, cookieBrowser, body)).status, 401);
  assert.equal((await request('/api/sessions/TEST/preview/live.png', { cookie })).status !== 401, true);
  assert.equal((await request('/api/sessions/TEST.png', { cookie })).status, 401);
  assert.equal((await request('/api/sessions/TEST/preview/live.png', { cookie }, undefined, 'POST')).status, 401);
  const ui = { 'x-tuval-ui': uiKey };
  assert.equal((await request('/api/state', ui)).status, 200);
  // Son hane her zaman degisir (anahtar zaten '0' ile bitiyorsa eski bicim ayni anahtari uretiyordu; 1/16 kararsizlik).
  assert.equal((await request('/api/state', { 'x-tuval-ui': uiKey.slice(0, -1) + (uiKey.endsWith('0') ? '1' : '0') })).status, 401);
  assert.equal((await request(approve, ui, body)).status, 403);
  assert.equal((await request(approve, { ...ui, origin: base, 'content-type': 'text/plain' }, body)).status, 403);
  for (const origin of ['https://evil.example', 'null', base.replace('127.0.0.1', 'localhost'), base + '.evil']) {
    assert.equal((await request(approve, { ...ui, origin, 'content-type': 'application/json' }, body)).status, 403);
  }
  const browser = { ...ui, origin: base, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  assert.equal((await request(approve, { ...browser, 'sec-fetch-site': 'same-site' }, body)).status, 403);
  assert.equal(app.model().sessions.TEST.approvedRevision, null);
  assert.equal((await request(approve, browser, body)).status, 200);
  assert.equal(app.model().sessions.TEST.approvedRevision, 1);
  assert.equal((await request('/api/sessions/TEST/reject', browser, body)).status, 200);
  const d = Object.values(app.model().decisions)[0];
  assert.equal((await request('/api/decisions/' + d.id, browser, { text: 'Edited test', baseVersion: d.version }, 'PUT')).status, 200);
  for (const host of ['evil.example', '127.0.0.1:1']) {
    const status = await new Promise((resolve, reject) => {
      http.get(base + '/api/state', { headers: { ...ui, host } }, res => {
        res.resume(); resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(status, 403);
  }
});

test('bootstrap expiry and rotation fail closed; explicit synthetic uiToken still works', async t => {
  const { app, request } = await fixture(t, { uiToken: 'TEST-ui', bootstrapTtlMs: 30 });
  const old = app.getSetupUrl(); const current = app.getSetupUrl();
  assert.equal((await request(old)).status, 403);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await request(current)).status, 403);
  assert.equal((await request('/api/sessions/TEST/approve', { 'x-tuval-token': 'TEST-ui' }, { expectedRevision: 1 })).status, 200);
  assert(!(await (await request('/')).text()).includes('TEST-ui'));
});
