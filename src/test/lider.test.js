'use strict';
// Lider (Fable) duzeltmelerinin testleri. KATEGORI: bilesen (gercek servis, Claude yok).
// Onay cagrilari INSAN KARARINI SIMULE EDEN TEST SURUCUSUDUR; servis kendiliginden onay vermez.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server');
const { request } = require('../common');

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-lider-'));
  const app = createApp({ dataDir: dir, token: 'test-token', uiToken: 'ui-test-token', maxWaitMs: 400 });
  const port = await app.listen(0);
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (m, p, b) => request(m, p, b, { baseUrl: `http://127.0.0.1:${port}`, token: /\/(approve|reject)$|^\/api\/decisions\//.test(p) ? 'ui-test-token' : 'test-token', timeoutMs: 5000 });
  return { app, call };
}
const plan = (sid, items, summary = 'ozet') => ({ session_id: sid, summary, items });
const ITEMS = [{ id: 'card.word', kind: 'component', title: 'Ingilizce kelime', text: 'Kelime baslangicta gorunur.' }];

test('onayli plan sessizce degisemez: ajan metni degistirirse revizyon artar ve kapi yeniden bekler', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s1', ITEMS));
  await call('POST', '/api/sessions/s1/approve', { expectedRevision: 1, actor: 'test-surucu' }); // test surucusu
  let g = await call('POST', '/api/gate', { session_id: 's1', tool_name: 'Write', tool_use_id: 't1', wait_ms: 0 });
  assert.equal(g.json.action, 'pass');
  const r = await call('POST', '/api/plan', plan('s1', [{ ...ITEMS[0], text: 'Kelime HER ZAMAN gorunur, gizleme yok.' }]));
  assert.equal(r.json.revision, 2);
  assert.equal(r.json.phase, 'awaiting_approval');
  g = await call('POST', '/api/gate', { session_id: 's1', tool_name: 'Write', tool_use_id: 't2', wait_ms: 100 });
  assert.equal(g.json.action, 'timeout', 'yeniden onay gelmeden yazma gecmemeli');
});

test('kullanici duzenlemesi ajan onerisiyle ezilmez; cakisma bildirilir', async (t) => {
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s2', ITEMS));
  const id = p.json.decisions[0].id;
  await call('PUT', `/api/decisions/${id}`, { text: 'Kelime baslangicta GIZLI; tiklayinca gorunur.', baseVersion: 1, actor: 'test-surucu' });
  const r = await call('POST', '/api/plan', plan('s2', [{ ...ITEMS[0], text: 'Kelime gorunur kalsin.' }]));
  assert.deepEqual(r.json.conflicts, ['card.word']);
  const s = await call('GET', '/api/sessions/s2');
  assert.equal(s.json.decisions[0].text, 'Kelime baslangicta GIZLI; tiklayinca gorunur.');
  assert.equal(s.json.decisions[0].agentCounter, 'Kelime gorunur kalsin.');
});

test('ozet degisimi ve ogenin geri cekilmesi de yeniden onay ister', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s3', [...ITEMS, { id: 'api.sil', kind: 'api', title: 'Kart sil', text: 'Yalniz sahibi siler.' }]));
  await call('POST', '/api/sessions/s3/approve', { expectedRevision: 1, actor: 'test-surucu' });
  const r = await call('POST', '/api/plan', plan('s3', ITEMS));
  assert.equal(r.json.revision, 2);
  const s = await call('GET', '/api/sessions/s3');
  assert.deepEqual(s.json.decisions.map((d) => d.targetId), ['card.word'], 'geri cekilen oge listede olmamali');
  assert.equal(s.json.phase, 'awaiting_approval');
});

test('eski hazirlanmis islem AYNEN yeniden denenirse stale_op ile reddedilir; yeni icerik gecer', async (t) => {
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s4', ITEMS));
  const id = p.json.decisions[0].id;
  const eski = 'a'.repeat(64); const yeni = 'b'.repeat(64);
  // Ajan onaydan once eski icerikle yazmayi dener ve bekler.
  const bekleyen = call('POST', '/api/gate', { session_id: 's4', tool_name: 'Write', tool_use_id: 't1', op_sha: eski, file_path: 'index.html', wait_ms: 350 });
  await new Promise((r) => setTimeout(r, 60));
  // test surucusu: karari degistirir ve onaylar
  const e = await call('PUT', `/api/decisions/${id}`, { text: 'Kelime baslangicta gizli.', baseVersion: 1, actor: 'test-surucu' });
  await call('POST', '/api/sessions/s4/approve', { expectedRevision: e.json.revision, actor: 'test-surucu' });
  const ilk = await bekleyen;
  assert.equal(ilk.json.code, 'decisions_changed');
  assert.match(ilk.json.reason, /Kelime baslangicta gizli\./);
  const tekrar = await call('POST', '/api/gate', { session_id: 's4', tool_name: 'Write', tool_use_id: 't2', op_sha: eski, file_path: 'index.html', wait_ms: 0 });
  assert.equal(tekrar.json.action, 'deny');
  assert.equal(tekrar.json.code, 'stale_op');
  const yeniden = await call('POST', '/api/gate', { session_id: 's4', tool_name: 'Write', tool_use_id: 't3', op_sha: yeni, file_path: 'index.html', wait_ms: 0 });
  assert.equal(yeniden.json.action, 'pass');
  const ev = (await call('GET', '/api/events?session=s4')).json.events;
  const teslim = ev.find((x) => x.type === 'decision_delivered');
  const ilkGecis = ev.find((x) => x.type === 'gate_result' && x.action === 'pass');
  assert.ok(teslim.seq < ilkGecis.seq, 'karar teslimi ilk basarili kapidan once olmali');
  assert.equal(ilkGecis.revision, e.json.revision, 'gecis olayi onayli revizyonu tasimali');
});

test('teslimden sonra gelen duzenleme gec karar olarak isaretlenir', async (t) => {
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s5', ITEMS));
  await call('POST', '/api/sessions/s5/approve', { expectedRevision: 1, actor: 'test-surucu' });
  await call('POST', '/api/gate', { session_id: 's5', tool_name: 'Write', tool_use_id: 't1', wait_ms: 0 });
  await call('PUT', `/api/decisions/${p.json.decisions[0].id}`, { text: 'Gec gelen karar.', baseVersion: 1, actor: 'test-surucu' });
  const ev = (await call('GET', '/api/events?session=s5')).json.events.find((x) => x.type === 'decision_edited');
  assert.equal(ev.late, true);
});

test('ikinci zaman asiminda ajana "tekrar deneme, turu bitir" denir', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s6', ITEMS));
  const a = await call('POST', '/api/gate', { session_id: 's6', tool_name: 'Write', tool_use_id: 't1', wait_ms: 50 });
  const b = await call('POST', '/api/gate', { session_id: 's6', tool_name: 'Write', tool_use_id: 't2', wait_ms: 50 });
  assert.match(a.json.reason, /bir kez daha deneyebilirsin/);
  assert.match(b.json.reason, /Tekrar DENEME/);
});

test('iki oturumun karar kimlikleri cakismaz (ayni 8 karakterle baslasa da)', async (t) => {
  const { call } = await boot(t);
  const a = await call('POST', '/api/plan', plan('aaaaaaaa-1', ITEMS));
  const b = await call('POST', '/api/plan', plan('aaaaaaaa-2', ITEMS));
  assert.notEqual(a.json.decisions[0].id, b.json.decisions[0].id);
  assert.equal((await call('GET', '/api/sessions/aaaaaaaa-1')).json.decisions.length, 1);
});

test('cizim ipuclari saklanir; tuvalde durum degisikligi (gizli) ajana degisen karar olarak teslim edilir', async (t) => {
  const { call } = await boot(t);
  const items = [
    { id: 'screen.card', kind: 'screen', shape: 'screen', title: 'Kart ekrani', text: 'Tek kart ortada.' },
    { id: 'card.word', kind: 'component', parent: 'screen.card', shape: 'text', sample: 'apple', state: 'visible', title: 'Ingilizce kelime', text: 'Kelime kart acilinca gorunur.',
      links: [{ to: 'screen.card', rel: 'contains' }, { to: 'x', rel: 'gecersiz' }], evil: '<script>' },
  ];
  const p = await call('POST', '/api/plan', plan('s8', items));
  const id = p.json.decisions.find((d) => d.targetId === 'card.word').id;
  let s = await call('GET', '/api/sessions/s8');
  const d = s.json.decisions.find((x) => x.id === id);
  assert.deepEqual(d.draw, { parent: 'screen.card', shape: 'text', sample: 'apple', state: 'visible', links: [{ to: 'screen.card', rel: 'contains' }] });
  const bad = await call('PUT', `/api/decisions/${id}`, { text: d.text, state: 'yok', baseVersion: 1 });
  assert.equal(bad.status, 400);
  // test surucusu: tuvalde kelimeye tiklayip "baslangicta gizli" secer (metin ayni kalsa da degisiklik sayilir)
  const e = await call('PUT', `/api/decisions/${id}`, { text: d.text, state: 'hidden', baseVersion: 1, actor: 'test-surucu' });
  assert.equal(e.json.revision, 2);
  const bekle = call('POST', '/api/wait', { session_id: 's8', wait_ms: 300 });
  await new Promise((r) => setTimeout(r, 50));
  await call('POST', '/api/sessions/s8/approve', { expectedRevision: 2, actor: 'test-surucu' });
  const w = await bekle;
  assert.equal(w.json.status, 'approved');
  const wd = w.json.decisions.find((x) => x.id === id);
  assert.equal(wd.changed, true);
  assert.match(wd.text, /baslangic durumu: gizli/);
  const g = await call('POST', '/api/gate', { session_id: 's8', tool_name: 'Write', tool_use_id: 't1', wait_ms: 0 });
  assert.equal(g.json.action, 'pass', 'plan.js ile teslimden sonra kapi acik olmali');
});

test('onay beklerken /api/wait zaman asiminda pending doner; ret gelince rejected', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s9', ITEMS));
  const a = await call('POST', '/api/wait', { session_id: 's9', wait_ms: 60 });
  assert.equal(a.json.status, 'pending');
  const bekle = call('POST', '/api/wait', { session_id: 's9', wait_ms: 300 });
  await new Promise((r) => setTimeout(r, 50));
  await call('POST', '/api/sessions/s9/reject', { expectedRevision: 1, reason: 'istemiyorum', actor: 'test-surucu' });
  assert.equal((await bekle).json.status, 'rejected');
});

test('ajan anahtari onay, ret ve karar duzenleme yapamaz (yalniz arayuz)', async (t) => {
  const { call, app } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s10', ITEMS));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const ajan = (m, pth, b2) => request(m, pth, b2, { baseUrl: base, token: 'test-token', timeoutMs: 5000 });
  assert.equal((await ajan('POST', '/api/sessions/s10/approve', { expectedRevision: 1 })).status, 403);
  assert.equal((await ajan('POST', '/api/sessions/s10/reject', { expectedRevision: 1 })).status, 403);
  assert.equal((await ajan('PUT', '/api/decisions/' + p.json.decisions[0].id, { text: 'x', baseVersion: 1 })).status, 403);
  const g = await ajan('POST', '/api/gate', { session_id: 's10', tool_name: 'Write', tool_use_id: 't1', wait_ms: 50 });
  assert.equal(g.json.action, 'timeout', 'onay verilemedigi icin kapi kapali kalmali');
});

test('eski islem kuyrukta beklerken de gecemez (flush her bekleyeni kendi ozetiyle degerlendirir)', async (t) => {
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s11', ITEMS));
  const id = p.json.decisions[0].id; const eski = 'c'.repeat(64);
  const b1 = call('POST', '/api/gate', { session_id: 's11', tool_name: 'Write', tool_use_id: 't1', op_sha: eski, wait_ms: 350 });
  await new Promise((r) => setTimeout(r, 40));
  const e = await call('PUT', '/api/decisions/' + id, { text: 'Kelime gizli.', baseVersion: 1 }); // test surucusu
  await call('POST', '/api/sessions/s11/approve', { expectedRevision: e.json.revision }); // test surucusu
  assert.equal((await b1).json.code, 'decisions_changed');
  // ajan yalniz ozeti degistirip yeni revizyon acar, AYNI eski islemi kuyruga sokar
  const r3 = await call('POST', '/api/plan', plan('s11', ITEMS, 'baska ozet'));
  const b2 = call('POST', '/api/gate', { session_id: 's11', tool_name: 'Write', tool_use_id: 't2', op_sha: eski, wait_ms: 350 });
  await new Promise((r) => setTimeout(r, 40));
  await call('POST', '/api/sessions/s11/approve', { expectedRevision: r3.json.revision }); // test surucusu
  const son = await b2;
  assert.equal(son.json.action, 'deny');
  assert.equal(son.json.code, 'stale_op');
});

test('yazma olayi, cagrinin gectigi kapinin revizyonuna baglanir; kapisiz olay isaretlenir', async (t) => {
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s12', ITEMS));
  await call('POST', '/api/sessions/s12/approve', { expectedRevision: 1 }); // test surucusu
  await call('POST', '/api/gate', { session_id: 's12', tool_name: 'Write', tool_use_id: 'tA', wait_ms: 0 });
  const e = await call('PUT', '/api/decisions/' + p.json.decisions[0].id, { text: 'Gec karar.', baseVersion: 1 }); // test surucusu
  await call('POST', '/api/sessions/s12/approve', { expectedRevision: e.json.revision }); // test surucusu
  await call('POST', '/api/event', { session_id: 's12', type: 'write_done', tool: 'Write', tool_use_id: 'tA', file: 'a.html' });
  await call('POST', '/api/event', { session_id: 's12', type: 'write_done', tool: 'Write', tool_use_id: 'uydurma', file: 'b.html' });
  const ev = (await call('GET', '/api/events?session=s12')).json.events.filter((x) => x.type === 'write_done');
  assert.equal(ev[0].revision, 1); assert.equal(ev[0].gated, true);
  assert.equal(ev[1].gated, false); assert.equal(ev[1].revision, undefined);
});

test('gec karar da ayni oturuma ulasir: teslimden sonra duzenleme + yeniden onay -> sonraki yazma yeni kararla reddedilir', async (t) => {
  // agy-opus C.3: "gec karar otomatik baglam saglamaz" iddiasinin sinamasi.
  const { call } = await boot(t);
  const p = await call('POST', '/api/plan', plan('s13', ITEMS));
  await call('POST', '/api/sessions/s13/approve', { expectedRevision: 1 }); // test surucusu
  const ilk = await call('POST', '/api/gate', { session_id: 's13', tool_name: 'Write', tool_use_id: 't1', op_sha: 'd'.repeat(64), wait_ms: 0 });
  assert.equal(ilk.json.action, 'pass');
  const e = await call('PUT', '/api/decisions/' + p.json.decisions[0].id, { text: 'Kelime GIZLI baslar.', baseVersion: 1 }); // test surucusu, gec
  const bekleyen = call('POST', '/api/gate', { session_id: 's13', tool_name: 'Edit', tool_use_id: 't2', op_sha: 'e'.repeat(64), wait_ms: 350 });
  await new Promise((r) => setTimeout(r, 40));
  await call('POST', '/api/sessions/s13/approve', { expectedRevision: e.json.revision }); // test surucusu
  const g = await bekleyen;
  assert.equal(g.json.action, 'deny');
  assert.equal(g.json.code, 'decisions_changed');
  assert.match(g.json.reason, /Kelime GIZLI baslar\./);
  const ev = (await call('GET', '/api/events?session=s13')).json.events;
  assert.equal(ev.find((x) => x.type === 'decision_edited').late, true);
});

test('yurutme kontrolu: planda olmayan dosya reddedilir; plandaki dosya gecer ve karara baglanir', async (t) => {
  const { call } = await boot(t);
  const items = [
    { id: 'screen.card', kind: 'screen', title: 'Kart ekrani', text: 'Tek kart.', files: ['index.html', './stil/'] },
    { id: 'data.words', kind: 'data', title: 'Kelimeler', text: 'Sabit dizi.', files: ['veri/*.json'] },
  ];
  // Mutlak yol ve '..' sessizce atilmaz, plan reddedilir (atilsa butun ogeler kapsamsiz kalabilirdi; Argon denetimi).
  for (const bad of ['C:/yasak.txt', '../kacak.js']) {
    const r = await call('POST', '/api/plan', plan('s14-kotu', [{ ...items[0], files: ['index.html', bad] }]));
    assert.equal(r.status, 400, bad);
  }
  const p = await call('POST', '/api/plan', plan('s14', items));
  const s = await call('GET', '/api/sessions/s14');
  assert.deepEqual(s.json.decisions[0].draw.files, ['index.html', 'stil/'], './ oneki temizlenir');
  await call('POST', '/api/sessions/s14/approve', { expectedRevision: 1 }); // test surucusu
  const cwd = 'C:/deneme/proje';
  const g = (tool, file, id) => call('POST', '/api/gate', { session_id: 's14', tool_name: tool, tool_use_id: id, file_path: file, cwd, wait_ms: 0 });
  const ok1 = await g('Write', 'C:/deneme/proje/index.html', 'w1');
  assert.equal(ok1.json.action, 'pass');
  assert.equal((await g('Write', 'C:/deneme/proje/stil/ana.css', 'w2')).json.action, 'pass');
  assert.equal((await g('Edit', 'C:/deneme/proje/veri/kelime.json', 'w3')).json.action, 'pass');
  const bad = await g('Write', 'C:/deneme/proje/gizli-ek.js', 'w4');
  assert.equal(bad.json.action, 'deny');
  assert.equal(bad.json.code, 'out_of_plan');
  assert.match(bad.json.reason, /gizli-ek[.]js/);
  assert.match(bad.json.reason, /index[.]html/);
  assert.equal((await g('Write', 'C:/baska/yer/index.html', 'w5')).json.code, 'out_of_plan', 'proje disindaki ayni adli dosya gecmez');
  assert.equal((await g('Write', 'C:/deneme/proje/veri/alt/x.json', 'w6')).json.code, 'out_of_plan', 'tek yildiz alt klasore inmez');
  // Kosu 13: Claude'un kabugu alt klasore gecince (cd web) olaydaki cwd degisir; kapsam oturum kokune gore kalir
  const altCwd = (tool, file, id) => call('POST', '/api/gate', { session_id: 's14', tool_name: tool, tool_use_id: id, file_path: file, cwd: cwd + '/stil', wait_ms: 0 });
  assert.equal((await altCwd('Edit', 'C:/deneme/proje/index.html', 'w8')).json.action, 'pass', 'alt klasordeki kabuk plan ici dosyayi reddetmez');
  assert.equal((await altCwd('Write', 'C:/deneme/proje/gizli-ek.js', 'w9')).json.code, 'out_of_plan', 'alt klasordeki kabuk plan disini yine reddeder');
  // Bash dosya bilmez: kapsam denetimi uygulanmaz (yalniz gozlenir)
  assert.equal((await call('POST', '/api/gate', { session_id: 's14', tool_name: 'Bash', tool_use_id: 'b1', cwd, wait_ms: 0 })).json.action, 'pass');
  const ev = (await call('GET', '/api/events?session=s14')).json.events.filter((x) => x.type === 'gate_result');
  assert.deepEqual(ev.find((x) => x.tool_use_id === 'w1').decisions, [p.json.decisions[0].id], 'gecis olayi karar kimligini tasir');
  assert.deepEqual(ev.find((x) => x.tool_use_id === 'w3').decisions, [p.json.decisions[1].id]);
  // Ajan dosyayi plana eklerse revizyon artar ve yeniden onay gerekir
  const r2 = await call('POST', '/api/plan', plan('s14', [{ ...items[0], files: ['index.html', 'stil/', 'gizli-ek.js'] }, items[1]]));
  assert.equal(r2.json.revision, 2);
  assert.equal((await call('POST', '/api/gate', { session_id: 's14', tool_name: 'Write', tool_use_id: 'w7', file_path: 'C:/deneme/proje/gizli-ek.js', cwd, wait_ms: 60 })).json.action, 'timeout');
});

test('yurutme kontrolu: bekleyen yazma onaylaninca da kapsam disiysa reddedilir; files bildirmeyen plan etkilenmez', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s15', [{ id: 'a', kind: 'feature', title: 'A', text: 'A olur.', files: ['a.html'] }]));
  const bekleyen = call('POST', '/api/gate', { session_id: 's15', tool_name: 'Write', tool_use_id: 'w1', file_path: 'C:/p/b.html', cwd: 'C:/p', wait_ms: 350 });
  await new Promise((r) => setTimeout(r, 40));
  await call('POST', '/api/sessions/s15/approve', { expectedRevision: 1 }); // test surucusu
  assert.equal((await bekleyen).json.code, 'out_of_plan');
  await call('POST', '/api/plan', plan('s16', ITEMS));
  await call('POST', '/api/sessions/s16/approve', { expectedRevision: 1 }); // test surucusu
  assert.equal((await call('POST', '/api/gate', { session_id: 's16', tool_name: 'Write', tool_use_id: 'w1', file_path: 'C:/p/herhangi.js', cwd: 'C:/p', wait_ms: 0 })).json.action, 'pass');
});

test('bekleme zaman asimi sayaci yeni planda ve yeni istemde sifirlanir (Gemini 2)', async (t) => {
  const { call } = await boot(t);
  await call('POST', '/api/plan', plan('s20', ITEMS));
  for (let i = 0; i < 6; i++) await call('POST', '/api/wait', { session_id: 's20', wait_ms: 10 });
  assert.equal((await call('GET', '/api/sessions/s20')).json.waitTimeouts, 6);
  await call('POST', '/api/plan', plan('s20', ITEMS, 'yeni ozet'));
  assert.equal((await call('GET', '/api/sessions/s20')).json.waitTimeouts, 0, 'yeni plan');
  for (let i = 0; i < 3; i++) await call('POST', '/api/wait', { session_id: 's20', wait_ms: 10 });
  await call('POST', '/api/session', { session_id: 's20', prompt: 'devam' });
  assert.equal((await call('GET', '/api/sessions/s20')).json.waitTimeouts, 0, 'yeni istem');
});
