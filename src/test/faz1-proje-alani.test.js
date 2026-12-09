'use strict';
// Faz 1: Kalici proje calisma alani (F1), sihirbaz (F8), geriye uyumlu migrasyon ve guvenli dosya/gorsel ekleri testleri.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const { createApp } = require('../server');
const { request } = require('../common');
const proje = require('../proje');

const MCP = path.resolve(__dirname, '../mcp.js');

const mkTmp = (p = 'tuval-f1-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
// 1x1 gecerli PNG (sihirli baytlar + IHDR/IDAT/IEND)
const VALID_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('F1 migrasyon: eski sessions-only model.json kayipsiz proje katmanina tasinir; ayni adli farkli klasorler karismaz', async (t) => {
  const dataDir = mkTmp('tuval-f1-mig-');
  const rootA = path.join(mkTmp('tuval-f1-a-'), 'app');
  const rootB = path.join(mkTmp('tuval-f1-b-'), 'app');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  // Eski sema: model.projects yok, yalniz sessions ve decisions var.
  const legacyModel = {
    schema: 1,
    project: { id: 'default', revision: 2 },
    seq: 2,
    decSeq: 1,
    sessions: {
      'old-a': { id: 'old-a', projectId: 'default', agent: 'agy', cwd: rootA, cwdRaw: rootA, createdAt: '2026-12-09T10:00:00Z', planSubmitted: true, status: 'approved', revision: 1, approvedRevision: 1, deliveredRevision: 1 },
      'old-b': { id: 'old-b', projectId: 'default', agent: 'claude-code', cwd: rootB, cwdRaw: rootB, createdAt: '2026-12-09T11:00:00Z', planSubmitted: true, status: 'pending', revision: 1, approvedRevision: null, deliveredRevision: null },
    },
    decisions: {
      'dec-1': { id: 'dec-1', sessionId: 'old-a', targetId: 'hero', kind: 'component', title: 'Baslik', text: 'Gorunur.', proposedText: 'Gorunur.', version: 1, status: 'approved' },
    },
  };
  fs.writeFileSync(path.join(dataDir, 'model.json'), JSON.stringify(legacyModel, null, 2));

  const UI = 'TEST-F1-UI-MIG';
  const AGENT = 'TEST-F1-AG-MIG';
  const app = createApp({ dataDir, token: AGENT, uiToken: UI });
  const port = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(path.dirname(rootA), { recursive: true, force: true });
    fs.rmSync(path.dirname(rootB), { recursive: true, force: true });
  });

  const st = await request('GET', '/api/state', undefined, { baseUrl, token: UI });
  assert.equal(st.status, 200);
  assert.equal(st.json.projects.length, 2, 'ayni adli iki farkli klasor iki ayri proje olmali');
  const ids = new Set(st.json.projects.map((p) => p.id));
  assert.equal(ids.size, 2);
  const sA = st.json.sessions.find((s) => s.id === 'old-a');
  const sB = st.json.sessions.find((s) => s.id === 'old-b');
  assert.notEqual(sA.projectId, sB.projectId);
  assert.equal(sA.approvedRevision, 1, 'mevcut onay durumu korunmali');
  assert.equal(sB.approvedRevision, null, 'diger projenin onay durumu etkilenmemeli');
});

test('F1 + F8 + Ekler: proje sihirbazi, gereksinim, gorsel/PDF eki, yeniden baslatma kaliciligi ve ajan devami', async (t) => {
  const dataDir = mkTmp('tuval-f1-data-');
  const waDir = mkTmp('tuval-f1-wa-');
  const crmDir = mkTmp('tuval-f1-crm-');
  const UI = 'TEST-F1-UI-1';
  const AGENT = 'TEST-F1-AG-1';

  let app = createApp({ dataDir, token: AGENT, uiToken: UI });
  let port = await app.listen(0, '127.0.0.1');
  let baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    if (app) await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(waDir, { recursive: true, force: true });
    fs.rmSync(crmDir, { recursive: true, force: true });
  });

  // 1) Ajan anahtari proje/ek/gereksinim yazamaz (403 UI_ONLY); goreli cwd reddedilir (400)
  const agDenied = await request('POST', '/api/projects', { name: 'Sahte', cwd: waDir }, { baseUrl, token: AGENT });
  assert.equal(agDenied.status, 403);
  const relCwdDenied = await request('POST', '/api/projects', { name: 'Goreli', cwd: 'relative/path' }, { baseUrl, token: UI });
  assert.equal(relCwdDenied.status, 400);

  // 2) UI sihirbazi ile WhatsApp Workspace ve Berber CRM projelerini olustur
  const waRes = await request('POST', '/api/projects', {
    name: 'WhatsApp Workspace', cwd: waDir, purpose: 'Kisisel salt-okunur WhatsApp calisma alani', enableMarker: true,
  }, { baseUrl, token: UI });
  assert.equal(waRes.status, 200);
  assert.equal(waRes.json.markerCreated, true);
  assert.ok(fs.existsSync(path.join(waDir, '.tuval')));
  const waId = waRes.json.project.id;

  const crmRes = await request('POST', '/api/projects', {
    name: 'Berber CRM', cwd: crmDir, purpose: 'Randevu ve musteri takibi',
  }, { baseUrl, token: UI });
  assert.equal(crmRes.status, 200);
  const crmId = crmRes.json.project.id;
  assert.notEqual(waId, crmId);

  // 3) Gereksinim ekle + Berber CRM icin gecerli PNG + PDF eki yukle
  const reqAdd = await request('POST', `/api/projects/${waId}/requirements`, {
    title: 'Urun Ozeti', content: '# WhatsApp Workspace\n- Genel bakis\n- ENS klasoru', source: 'import', fileName: 'spec.md',
  }, { baseUrl, token: UI });
  assert.equal(reqAdd.status, 200);

  const pngAdd = await request('POST', `/api/projects/${crmId}/attachments`, {
    name: 'randevu-ornek.png', mime: 'image/png', dataBase64: VALID_PNG_B64, note: 'Referans ekran goruntusu',
  }, { baseUrl, token: UI });
  assert.equal(pngAdd.status, 200);
  const pngId = pngAdd.json.attachment.id;
  assert.equal(fs.readdirSync(crmDir).length, 0, 'ek dosyasi proje reposuna degil Tuval veri klasorune yazilmali');

  const pdfB64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii').toString('base64');
  const pdfAdd = await request('POST', `/api/projects/${crmId}/attachments`, {
    name: 'fiyat-listesi.pdf', mime: 'application/pdf', dataBase64: pdfB64, note: 'Hizmet tarifesi',
  }, { baseUrl, token: UI });
  assert.equal(pdfAdd.status, 200);
  const pdfId = pdfAdd.json.attachment.id;

  // Guvenlik: sahte PNG baytlari ve SVG/HTML reddedilir (400)
  const spoofPng = await request('POST', `/api/projects/${crmId}/attachments`, {
    name: 'sahte.png', mime: 'image/png', dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
  }, { baseUrl, token: UI });
  assert.equal(spoofPng.status, 400);
  const svgReject = await request('POST', `/api/projects/${crmId}/attachments`, {
    name: 'xss.svg', mime: 'image/svg+xml', dataBase64: Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
  }, { baseUrl, token: UI });
  assert.equal(svgReject.status, 400);

  // Gorsel eki .img ucuyla sunulur; PDF icin .img ucu 403 doner, normal uc attachment ile doner
  const imgGet = await fetch(`${baseUrl}/api/projects/${crmId}/attachments/${pngId}.img`, { headers: { 'x-tuval-token': UI } });
  assert.equal(imgGet.status, 200);
  assert.equal(imgGet.headers.get('content-type'), 'image/png');
  assert.equal(imgGet.headers.get('x-content-type-options'), 'nosniff');
  const pdfImgDeny = await fetch(`${baseUrl}/api/projects/${crmId}/attachments/${pdfId}.img`, { headers: { 'x-tuval-token': UI } });
  assert.equal(pdfImgDeny.status, 403);
  const pdfGet = await fetch(`${baseUrl}/api/projects/${crmId}/attachments/${pdfId}`, { headers: { 'x-tuval-token': UI } });
  assert.equal(pdfGet.status, 200);
  assert.match(pdfGet.headers.get('content-disposition'), /^attachment;/);
  const pdfAgentDeny = await fetch(`${baseUrl}/api/projects/${crmId}/attachments/${pdfId}`, { headers: { 'x-tuval-token': AGENT } });
  assert.equal(pdfAgentDeny.status, 403);

  // 4) Ilk ajan oturumu plan gonderir; servis YENIDEN BASLATILIR; ikinci (farkli) ajan projeyi devralir
  await request('POST', '/api/session', { session_id: 's-agy-1', agent: 'agy', cwd: waDir, prompt: 'tasarla' }, { baseUrl, token: AGENT });
  await request('POST', '/api/plan', {
    session_id: 's-agy-1', cwd: waDir, summary: 'WA ilk taslak',
    items: [{ id: 'nav', kind: 'component', title: 'Menu', text: 'Ust menu.', files: ['index.html'] }],
  }, { baseUrl, token: AGENT });

  await app.close();
  app = createApp({ dataDir, token: AGENT, uiToken: UI });
  port = await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${port}`;

  // Yeniden baslatma sonrasi ikinci ajan (codex) proje anahtari olmadan sahte cwd ile proje baglami ALAMAZ (project: null)
  const s2NoKey = await request('POST', '/api/session', { session_id: 's-codex-nokey', agent: 'codex', cwd: waDir, prompt: 'sizma' }, { baseUrl, token: AGENT });
  assert.equal(s2NoKey.status, 200);
  assert.equal(s2NoKey.json.project, null, 'gecerli x-tuval-project-key olmadan proje baglami donmemeli');

  // Gecerli proje anahtariyla ikinci ajan (codex) ayni proje klasorunde oturum aciyor
  const waKey = proje.readProjectKey(dataDir, waId);
  const s2 = await request('POST', '/api/session', { session_id: 's-codex-2', agent: 'codex', cwd: waDir, prompt: 'devam et' }, {
    baseUrl, token: AGENT, headers: { 'x-tuval-project-key': waKey },
  });
  assert.equal(s2.status, 200);
  assert.equal(s2.json.project.id, waId);
  assert.equal(s2.json.project.name, 'WhatsApp Workspace');
  assert.equal(s2.json.project.requirementsCount, 1);
  assert.equal(s2.json.project.previousSession.id, 's-agy-1');
  assert.equal(s2.json.project.attachments.length, 0, 'Berber CRM ekleri WhatsApp Workspace projesine sizmamali');

  // 5) Arsiv ve silme ayri islemlerdir: arsivlenmemis proje silinemez (409); arsivlenip silinince ekler temizlenir
  const delBeforeArchive = await request('DELETE', `/api/projects/${crmId}`, {}, { baseUrl, token: UI });
  assert.equal(delBeforeArchive.status, 409);
  const arch = await request('PATCH', `/api/projects/${crmId}`, { archived: true }, { baseUrl, token: UI });
  assert.equal(arch.status, 200);
  assert.equal(arch.json.project.archived, true);
  const delAfterArchive = await request('DELETE', `/api/projects/${crmId}`, {}, { baseUrl, token: UI });
  assert.equal(delAfterArchive.status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, 'ekler', crmId)), false, 'silinen projenin ek klasoru temizlenmeli');
});

test('MCP tuval_ek_oku: ajan kendi projesindeki PNG gorselini ve MD belgesini okur; baska projenin ekine erisemez (404)', async (t) => {
  const dataDir = mkTmp('tuval-f1-mcp-att-');
  const crmDir = mkTmp('tuval-f1-mcp-crm-');
  const waDir = mkTmp('tuval-f1-mcp-wa-');
  const UI = 'TEST-F1-MCP-UI';
  const AGENT = 'TEST-F1-MCP-AG';
  const app = createApp({ dataDir, token: AGENT, uiToken: UI });
  const port = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [MCP], {
    cwd: crmDir,
    windowsHide: true,
    env: { ...process.env, TUVAL_DATA: dataDir, TUVAL_URL: baseUrl, TUVAL_TOKEN: AGENT },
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
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(crmDir, { recursive: true, force: true });
    fs.rmSync(waDir, { recursive: true, force: true });
  });

  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const crmPrj = (await request('POST', '/api/projects', { name: 'Berber CRM', cwd: crmDir }, { baseUrl, token: UI })).json.project;
  await request('POST', '/api/projects', { name: 'WhatsApp Workspace', cwd: waDir }, { baseUrl, token: UI });
  await request('POST', '/api/session', { session_id: 's-crm', agent: 'agy', cwd: crmDir, prompt: 'tasarla' }, { baseUrl, token: AGENT });
  await request('POST', '/api/session', { session_id: 's-wa', agent: 'agy', cwd: waDir, prompt: 'tasarla' }, { baseUrl, token: AGENT });

  const pngAtt = (await request('POST', `/api/projects/${crmPrj.id}/attachments`, {
    name: 'berber-ref.png', mime: 'image/png', dataBase64: VALID_PNG_B64, note: 'Altin-siyah tema referansi',
  }, { baseUrl, token: UI })).json.attachment;
  const mdAtt = (await request('POST', `/api/projects/${crmPrj.id}/attachments`, {
    name: 'notlar.md', mime: 'text/markdown', dataBase64: Buffer.from('# Berber CRM\n- Randevu takvimi\n- VIP musteri etiketi').toString('base64'),
  }, { baseUrl, token: UI })).json.attachment;

  // 1) Berber CRM ajani PNG gorselini dogrudan MCP image bloku olarak gorur
  const rImg = (await rpc('tools/call', { name: 'tuval_ek_oku', arguments: { session_id: 's-crm', attachment_id: pngAtt.id } })).result;
  assert.equal(rImg.isError, false);
  assert.equal(rImg.content.length, 2);
  assert.equal(rImg.content[1].type, 'image');
  assert.equal(rImg.content[1].mimeType, 'image/png');
  assert.equal(rImg.content[1].data, VALID_PNG_B64);

  // 2) Berber CRM ajani Markdown belgesinin tam metnini okur
  const rMd = (await rpc('tools/call', { name: 'tuval_ek_oku', arguments: { session_id: 's-crm', attachment_id: mdAtt.id } })).result;
  assert.equal(rMd.isError, false);
  assert.match(rMd.content[0].text, /VIP musteri etiketi/);

  // 3) PDF eki: metin iceren PDF okunur; taranmis/bos PDF dürüstçe raporlanir
  const textPdf = '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n4 0 obj << /Length 55 >> stream\nBT /F1 12 Tf 20 100 Td (Berber CRM VIP Tarifesi 450 TL) Tj ET\nendstream endobj\n5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n';
  const pdfAtt = (await request('POST', `/api/projects/${crmPrj.id}/attachments`, {
    name: 'tarife.pdf', mime: 'application/pdf', dataBase64: Buffer.from(textPdf, 'latin1').toString('base64'),
  }, { baseUrl, token: UI })).json.attachment;
  const rPdf = (await rpc('tools/call', { name: 'tuval_ek_oku', arguments: { session_id: 's-crm', attachment_id: pdfAtt.id } })).result;
  assert.equal(rPdf.isError, false);
  assert.equal(rPdf.structuredContent.extracted, true);
  assert.match(rPdf.content[0].text, /Berber CRM VIP Tarifesi 450 TL/);

  const emptyPdf = '%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n';
  const emptyPdfAtt = (await request('POST', `/api/projects/${crmPrj.id}/attachments`, {
    name: 'taranmis.pdf', mime: 'application/pdf', dataBase64: Buffer.from(emptyPdf, 'latin1').toString('base64'),
  }, { baseUrl, token: UI })).json.attachment;
  const rEmptyPdf = (await rpc('tools/call', { name: 'tuval_ek_oku', arguments: { session_id: 's-crm', attachment_id: emptyPdfAtt.id } })).result;
  assert.equal(rEmptyPdf.isError, false);
  assert.equal(rEmptyPdf.structuredContent.extracted, false);
  assert.match(rEmptyPdf.content[0].text, /metin cikarilamadi/);

  // 4) Guvenlik: baska projenin session_id'sini kullanarak ek okuma (MCP cwd=crmDir ama session_id=s-wa -> 403 proje_anahtari_gecersiz)
  const rCross = (await rpc('tools/call', { name: 'tuval_ek_oku', arguments: { session_id: 's-wa', attachment_id: pngAtt.id } })).result;
  assert.equal(rCross.isError, true);
  assert.match(rCross.content[0].text, /HTTP 403/);

  // Dogrudan API: x-tuval-cwd sahtecilikle crmDir verilse bile x-tuval-project-key olmadan veya baska projenin anahtariyla -> 403!
  const rawNoKey = await request('GET', `/api/sessions/s-crm/attachments/${pngAtt.id}`, undefined, {
    baseUrl, token: AGENT, headers: { 'x-tuval-cwd': crmDir },
  });
  assert.equal(rawNoKey.status, 403);
  const waPrjId = proje.projectIdForCwd(waDir);
  const waKey = proje.readProjectKey(dataDir, waPrjId);
  assert.match(waKey, /^[0-9a-f]{64}$/);
  const rawWrongKey = await request('GET', `/api/sessions/s-crm/attachments/${pngAtt.id}`, undefined, {
    baseUrl, token: AGENT, headers: { 'x-tuval-cwd': crmDir, 'x-tuval-project-key': waKey },
  });
  assert.equal(rawWrongKey.status, 403);
  const crmKey = proje.readProjectKey(dataDir, crmPrj.id);
  const rawValidKey = await request('GET', `/api/sessions/s-crm/attachments/${pngAtt.id}`, undefined, {
    baseUrl, token: AGENT, headers: { 'x-tuval-project-key': crmKey },
  });
  assert.equal(rawValidKey.status, 200);

  // Kafes Landlock plani: waDir kafesi yalniz waDir'in proje anahtar dosyasini icerir, crmDir anahtarini ICERMEZ!
  const kafes = require('../kafes');
  const kBase = fs.mkdtempSync(path.join(os.homedir(), '.tuval-f1-kafes-'));
  const kVeri = path.join(kBase, 'data');
  fs.mkdirSync(kVeri, { recursive: true });
  t.after(() => fs.rmSync(kBase, { recursive: true, force: true }));
  proje.ensureProjectKey(kVeri, waPrjId);
  proje.ensureProjectKey(kVeri, crmPrj.id);
  const kPlan = kafes.kafesPlan({ project: waDir, dataDir: kVeri, home: path.join(kBase, 'home') });
  assert.ok(kPlan.rf.includes(proje.projectKeyPath(kVeri, waPrjId)), 'kafes kendi projesinin anahtarini okuyabilmeli');
  assert.ok(!kPlan.rf.includes(proje.projectKeyPath(kVeri, crmPrj.id)), 'kafes baska projenin anahtarini ASLA okuyamamali');

  // 5) Gercek ajan devri (tuval_proje_baglami): onceki oturumun kararlarini, ekranlarini ve gereksinimlerini tam devralir
  await request('POST', `/api/projects/${crmPrj.id}/requirements`, {
    title: 'VIP Musteri Kurali', content: 'VIP musterilere ozel altin rozet gosterilir.', source: 'manual',
  }, { baseUrl, token: UI });
  await request('POST', '/api/plan', {
    session_id: 's-crm',
    cwd: crmDir,
    summary: 'Berber CRM ilk tasarim',
    prototype: { css: 'body{margin:0}', pages: [{ id: 'randevu', title: 'Randevu', path: '/index.html', html: '<h1 data-tuval="baslik">Randevular</h1>' }] },
    items: [{ id: 'baslik', kind: 'component', title: 'Randevu Basligi', text: 'Bugunku randevular ustte gorunur.', files: ['index.html'] }],
  }, { baseUrl, token: AGENT });
  await request('POST', '/api/session', { session_id: 's-crm-devir-2', agent: 'codex', cwd: crmDir, prompt: 'devam et' }, { baseUrl, token: AGENT });
  const rHandoff = (await rpc('tools/call', { name: 'tuval_proje_baglami', arguments: { session_id: 's-crm-devir-2' } })).result;
  assert.equal(rHandoff.isError, false);
  assert.equal(rHandoff.structuredContent.previousSession.id, 's-crm');
  assert.equal(rHandoff.structuredContent.previousSession.decisions.length, 1);
  assert.equal(rHandoff.structuredContent.previousSession.prototypePages[0].id, 'randevu');
  assert.match(rHandoff.content[0].text, /Bugunku randevular ustte gorunur/);
  assert.match(rHandoff.content[0].text, /VIP Musteri Kurali/);
  // Baska projenin oturumu icin tuval_proje_baglami -> 403
  const rCrossHandoff = (await rpc('tools/call', { name: 'tuval_proje_baglami', arguments: { session_id: 's-wa' } })).result;
  assert.equal(rCrossHandoff.isError, true);
  assert.match(rCrossHandoff.content[0].text, /HTTP 403/);
});
