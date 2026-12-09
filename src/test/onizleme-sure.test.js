'use strict';
// Regresyon (2026-12-01): main CI'da (ubuntu, 2026-11-20) iki gercek tarayici testi
// "Onizleme yeni belgenin yuklenmesini dogrulayamadi ... markerOk:true" ile dustu.
// Neden: yuk altinda deadline setDocumentContent'ten once doluyordu; hazirlik dongusu
// `Date.now() < deadline` kosulunda hic calismadan tanilama yoluna geciyordu. Belge dogru
// yuklenmis olsa bile reddediliyordu. Burada deadline'i bilerek sifira yakin verip
// sicak tarayiciyla ayni durumu uretiyoruz (duzeltmeden once 3/3 dustu).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { capture, browserPath, listenBrowserSafe } = require('../onizleme');

test('gercek tarayici: deadline dolmus olsa da yuklenen belge en az bir kez dogrulanir (eski DOM yine kullanilmaz)', { skip: !browserPath(), timeout: 60000 }, async (t) => {
  let n = 0;
  const srv = http.createServer((req, res) => {
    n++;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>TEST sure ' + n + '</title><div id="k" style="width:120px;height:40px">k' + n + '</div>');
  });
  await listenBrowserSafe(srv);
  t.after(() => srv.close());
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  // 1) Tarayiciyi isit (normal sure).
  const first = await capture({ url, selectors: { k: '#k' }, width: 400, height: 300, timeoutMs: 20000 });
  assert.equal(first.title, 'TEST sure 1');
  // 2) Sicak tarayiciyla, deadline neredeyse hemen dolarken: yeni belge yine dogrulanmali.
  const second = await capture({ url, selectors: { k: '#k' }, width: 400, height: 300, timeoutMs: 1 });
  assert.match(second.title, /^TEST sure \d+$/);
  assert.notEqual(second.title, first.title, 'eski belgenin verisi degil, yeni belge');
  assert.equal(second.boxes.k.w, 120);
});
