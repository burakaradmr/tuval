'use strict';
// Regresyon (2026-12-01, PR #7 CI push kosusu, ubuntu): "Tarayici hata ayiklama portu acilmadi".
// Tarayicinin soguk baslatmasi yakalama basina ayrilan SAYFA suresinden yeniyordu; yuk altinda
// Chrome 6 sn'de acilmayinca dort deneme de dusuyordu. Baslatmanin kendi butcesi olmali.
// Bu dosya ayri surecte kosar: ilk yakalama gercekten soguk baslatmadir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');

test('gercek tarayici: sayfa suresi neredeyse sifirken bile SOGUK baslatma kendi butcesiyle tamamlanir', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>TEST soguk</title><div id="k" style="width:90px;height:30px">k</div>');
  });
  await listenBrowserSafe(srv);
  t.after(() => srv.close());
  const r = await capture({ url: 'http://127.0.0.1:' + srv.address().port + '/', selectors: { k: '#k' }, width: 400, height: 300, timeoutMs: 1 });
  assert.equal(r.title, 'TEST soguk');
  assert.equal(r.boxes.k.w, 90);
});
