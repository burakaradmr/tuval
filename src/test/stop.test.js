'use strict';
// Stop yedegi ile plan.js'in "turu bitir" esigi celismemeli (canli kosu 6'da gorulen fazladan tur).
// KATEGORI: bilesen (gercek servis + gercek hook.js; Claude yok).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createApp } = require('../server');
const { request } = require('../common');

const HOOK = path.join(__dirname, '..', 'hook.js');

function runStop(url, sid) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK], { env: Object.assign({}, process.env, { TUVAL_URL: url, TUVAL_TOKEN: 'test-token' }) });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => resolve(out.trim()));
    p.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: sid, stop_hook_active: false }));
  });
}

test('Stop: onay beklenirken turu bir kez geri cevirir; plan.js vazgecme esiginden sonra cevirmez', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-stop-'));
  const app = createApp({ dataDir: dir, token: 'test-token', uiToken: 'ui-test-token', maxWaitMs: 200 });
  const port = await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  const call = (m, p, b) => request(m, p, b, { baseUrl: url, token: 'test-token', timeoutMs: 5000 });
  await call('POST', '/api/plan', { session_id: 'st1', summary: 'x', items: [{ id: 'a', kind: 'feature', title: 'A', text: 'A olur.' }] });

  const once = await runStop(url, 'st1');
  assert.equal(JSON.parse(once).decision, 'block', 'onay beklenirken ilk durma geri cevrilmeli');

  for (let i = 0; i < 6; i++) await call('POST', '/api/wait', { session_id: 'st1', wait_ms: 10 });
  assert.equal((await call('GET', '/api/sessions/st1')).json.waitTimeouts, 6);
  assert.equal(await runStop(url, 'st1'), '', 'plan.js "turu bitir" dedikten sonra Stop engellememeli');
});
