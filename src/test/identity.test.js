'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { request } = require('../common');

test('prototip adli oturumlar izole kalir ve yeniden baslatmada korunur', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-identity-'));
  let app = createApp({ dataDir: dir, token: 'identity-test' });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let port = await app.listen(0);
  const call = (m, url, body) => request(m, url, body, { baseUrl: `http://127.0.0.1:${port}`, token: 'identity-test' });
  for (const session_id of ['__proto__', 'constructor', 'toString']) {
    const r = await call('POST', '/api/plan', { session_id, summary: session_id, items: [
      { id: 'word', title: session_id, text: 'Kelime gizli.' },
    ] });
    assert.equal(r.status, 200);
    assert.equal(r.json.phase, 'awaiting_approval');
  }
  assert.equal(({}).planSubmitted, undefined);
  await app.close();
  app = createApp({ dataDir: dir, token: 'identity-test' });
  port = await app.listen(0);
  const state = await call('GET', '/api/state');
  assert.equal(state.json.sessions.length, 3);
  assert.equal(new Set(state.json.sessions.flatMap(s => s.decisions.map(d => d.id))).size, 3);
});
