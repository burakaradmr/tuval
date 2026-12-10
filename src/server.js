'use strict';
// Tuval yerel servisi: kalici proje modeli, oturum ayrimi, olay kaydi,
// bekleyen yazma kuyrugu (uzun-poll) ve minimal web arayuzu. Bagimsiz Node.js.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redact, redactKeys } = require('./common');
const cihaz = require('./cihaz');
const prototip = require('./prototip');
const onizleme = require('./onizleme');
const tarayici = require('./tarayici');
const uzak = require('./uzak');
const proje = require('./proje');
const { uygulamaOzeti } = require('./uygulama');
const { planRisk } = require('./risk');
const { ozetle } = require('./metrics');
const gitIz = require('./git-iz');
const niyet = require('./niyet');

const ID_RE = /^[\w.\-:]{1,100}$/;
const KINDS = ['feature', 'page', 'screen', 'component', 'api', 'data', 'rule', 'task'];
const HOOK_WARNING = 'Bu oturumda ajandan hic kanca olayi gelmedi: kancalar calismiyor olabilir ve onay kapisi yazmayi durduramayabilir. ' +
  'Codex: /hooks ile Tuval kancalarina guven verin; teshis: tuval doctor.';
const EVENT_TYPES = ['prompt_submit', 'write_done', 'bash_done', 'stop', 'subagent_start', 'subagent_stop',
  'permission_request', 'hook_error', 'pretool_seen'];

function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }

const STATIC_MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

// Statik onizleme istek isleyicisi. Oturuma ozel `key` (x-tuval-preview-key basligi) olmadan hicbir dosya sunulmaz.
// Cerez kullanilmaz: cerezler porta bagli degildir ve 127.0.0.1'deki baska bir porta sizabilir.
// Host basligi yalniz loopback + bu port (DNS rebinding); istek yolunda ya da symlink/junction
// cozuldukten sonraki gercek yolda nokta ile baslayan parca (.env, .git) ve kok disi reddedilir.
// Hicbir girdi sureci cokertmez (500 doner); dosyalar akisla gonderilir, HEAD yalniz stat yapar.
// Bu bir yerel gizlilik onlemidir; ayni kullanici olarak calisan bir surec anahtari bellekten/agdan
// okuyabilir ve kok icinde yazma izni olan biri realpath ile okuma arasinda yarisabilir.
// Sinir icin docs/guvenlik-notlari.md.
function createStaticHandler({ root, key, getPort, headers = {}, privateFile }) {
  let realRoot = null;
  const same = (a, b) => typeof a === 'string' && typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const end = (res, code) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(); };
  const hiddenOrUp = (segs) => segs.some((seg) => seg === '..' || seg.startsWith('.'));
  return (req, res) => {
    try {
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-content-type-options', 'nosniff');
      for (const [h, v] of Object.entries(headers)) res.setHeader(h, v); // ornek: prototipte betik kapali CSP
      if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405);
      const port = String(getPort());
      const host = String(req.headers.host || '').toLowerCase();
      if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) return end(res, 421);
      let u;
      try { u = new URL(String(req.url || '/'), 'http://127.0.0.1'); } catch { return end(res, 400); }
      // Anahtar yalniz basliktan gelir: tarayici katmani (CDP Fetch) ekler, sayfa JS'i goremez; URL'de
      // tasinmadigi icin gecmise, Referer'a veya gunluklere de dusmez.
      if (!same(req.headers[onizleme.PREVIEW_KEY_HEADER], key)) return end(res, 401);
      // Ham yolda da yalniz tam '..' parcasi (URL ayristirmasi /a/../b'yi sessizce normallestirir).
      if (hiddenOrUp(String(req.url || '/').split('?')[0].split('/').filter((seg) => seg === '..'))) return end(res, 403);
      let reqPath;
      try { reqPath = decodeURIComponent(u.pathname); } catch { return end(res, 400); }
      // NUL, ters bolu, surucu/ADS iki noktasi, ust dizin ve gizli (nokta ile baslayan) parca yok.
      if (/[\0\\:]/.test(reqPath) || hiddenOrUp(reqPath.split('/'))) return end(res, 403);
      if (reqPath === '/' || reqPath.endsWith('/')) reqPath += 'index.html';
      const target = path.resolve(root, '.' + reqPath);
      const inside = (base, p) => { const rel = path.relative(base, p); return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel); };
      if (!inside(root, target)) return end(res, 403);
      if (privateFile && path.basename(target).toLowerCase() === privateFile) return end(res, 404);
      fs.realpath(target, (rErr, real) => {
        if (rErr) return end(res, 404);
        if (!realRoot) { try { realRoot = fs.realpathSync(root); } catch { return end(res, 404); } }
        if (!inside(realRoot, real)) return end(res, 403); // symlink/junction kok disina
        if (hiddenOrUp(path.relative(realRoot, real).split(path.sep))) return end(res, 403); // /config.txt -> .env takma adi
        if (privateFile && path.basename(real).toLowerCase() === privateFile) return end(res, 404);
        fs.stat(real, (sErr, st) => {
          if (sErr || !st.isFile()) return end(res, 404);
          res.writeHead(200, { 'content-type': STATIC_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store' });
          if (req.method === 'HEAD') return res.end();
          const stream = fs.createReadStream(real);
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy()); // istemci iptalinde tanitici hemen kapansin
          stream.pipe(res);
        });
      });
    } catch {
      try { if (!res.headersSent) end(res, 500); else res.end(); } catch { /* baglanti kapandi */ }
    }
  };
}

// Statik onizleme icin tarayici katmanina verilecek kimlik: koken + baslik + anahtar. Anahtar URL'ye, s.previewUrl'ye ve API'ye girmez.
function staticAuth(url, st) {
  if (!st || url !== st.url) return null;
  return { origin: new URL(st.url).origin, header: onizleme.PREVIEW_KEY_HEADER, key: st.key };
}

function createApp(o = {}) {
  const dir = o.dataDir || process.env.TUVAL_DATA || require('./common').DEFAULT_DATA;
  fs.mkdirSync(dir, { recursive: true });
  const modelFile = path.join(dir, 'model.json');
  const eventsFile = path.join(dir, 'events.jsonl');
  const tokenFile = path.join(dir, 'token');
  let tok = o.token;
  if (!tok) {
    try { tok = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* yok */ }
    if (!tok) { tok = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(tokenFile, tok, { mode: 0o600 }); }
  }
  // Arayuz anahtari: yalniz bellekte, GET / ile sayfaya gomulur. Onay/ret/karar duzenleme YALNIZ bununla
  // yapilir; hook ve plan.js'in diskten okudugu ajan anahtari bu uclari ACAMAZ (Codex denetimi, bulgu 2).
  const uiTok = o.uiToken || crypto.randomBytes(24).toString('hex');
  const UI_ONLY = [403, { error: 'yalniz_arayuz', message: 'Bu islem yalniz Tuval arayuzunden (kullanici) yapilabilir.' }];
  const maxWaitMs = o.maxWaitMs || 15 * 60 * 1000;
  const strictBash = o.strictBash != null ? Boolean(o.strictBash) : process.env.TUVAL_SIKI_BASH === '1';

  let model = { schema: 1, project: { id: 'default', revision: 0 }, sessions: {}, decisions: {}, seq: 0 };
  try { model = JSON.parse(fs.readFileSync(modelFile, 'utf8')); } catch { /* yeni */ }
  const events = [];
  let tumSatirlar = [];
  try {
    tumSatirlar = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean);
    for (const l of tumSatirlar.slice(-500)) { try { events.push(JSON.parse(l)); } catch { /* bozuk satir */ } }
  } catch { /* yok */ }
  // model.json'a en son kaydedilen olay sirasi: bundan BUYUK sirali olaylar modele hic yansimamis olabilir.
  const kayitliSeq = Number(model.seq) || 0;
  // Oturum kimlikleri kullanicidan gelir: __proto__/constructor gibi gecerli kimlikler de
  // siradan anahtar olmali; nesne prototipine eriserek baska oturumu etkileyemez.
  model.sessions = Object.assign(Object.create(null), model.sessions);
  model.decisions = Object.assign(Object.create(null), model.decisions);
  model.projects = Object.assign(Object.create(null), model.projects);
  const migratedProjects = proje.migrateProjects(model);
  for (const prj of Object.values(model.projects)) {
    if (prj && proje.PRJ_ID_RE.test(prj.id) && typeof fs.existsSync === 'function' && fs.existsSync(dir)) {
      try { proje.ensureProjectKey(dir, prj.id); } catch { /* yok */ }
    }
  }
  // seq yalniz save() ile diske gider; kapanmadan once kaydedilmemis olaylar varsa tekrar etmesin.
  model.seq = Math.max(model.seq || 0, ...events.map((e) => e.seq || 0));
  // Karar kimligi sayaci proje genelinde tekildir (oturum kimliginin ilk 8 karakteri cakisabilir).
  if (!model.decSeq) model.decSeq = Object.keys(model.decisions || {}).length;
  const optActMode = o.activationMode === 'on_demand' || o.activationMode === 'always_on' ? o.activationMode : null;
  if (!model.settings || typeof model.settings !== 'object') model.settings = {};
  if (model.settings.activationMode !== 'on_demand' && model.settings.activationMode !== 'always_on') {
    model.settings.activationMode = optActMode || 'always_on';
  }
  const isSessionActive = (s) => {
    if (model.settings.activationMode === 'always_on') return true;
    // Eski oturumlar (planSubmitted === true, tuvalActive tanimsiz) yukseltmede fail-open olmaz;
    // yalnizca kullanicinin UI'dan acikca pasife aldigi (tuvalActive === false) oturumlar pasiftir.
    return Boolean(s && (s.tuvalActive === true || (s.tuvalActive !== false && s.planSubmitted === true)));
  };
  const statusFile = path.join(dir, 'durum.json');
  const writeStatusSnapshot = () => {
    if (!dir || typeof fs.existsSync !== 'function' || !fs.existsSync(dir)) return;
    try {
      const activeSessions = Object.values(model.sessions || {})
        .filter((x) => x && x.tuvalActive === true)
        .map((x) => x.id)
        .slice(-100);
      const tmp = statusFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ activationMode: model.settings.activationMode, activeSessions }), { mode: 0o600 });
      fs.renameSync(tmp, statusFile);
    } catch { /* bellek-ici testlerde atlanir */ }
  };

  const save = () => {
    const tmp = modelFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(model, null, 2));
    fs.renameSync(tmp, modelFile);
    writeStatusSnapshot();
  };
  writeStatusSnapshot();
  function addEvent(sid, type, data = {}) {
    const ev = { seq: ++model.seq, ts: new Date().toISOString(), session_id: sid, type, ...data };
    fs.appendFileSync(eventsFile, JSON.stringify(ev) + '\n');
    events.push(ev); if (events.length > 1000) events.shift();
    return ev;
  }

  // Onay/ret ONCE olay gunlugune (append), SONRA model.json'a (tmp+rename, atomik) yazilir. Iki ayri dosya tek
  // islemde atomik yazilamaz; cokme ikisinin arasina denk gelirse yuklemede su kural uygulanir (fail-closed):
  // - Kapi karari YALNIZ modelden verilir. Modele dusmemis onay sayilmaz; olay gunlugune "approval_not_persisted"
  //   yazilir, kullanici yeniden onaylar (gunlukteki onay kaydi tek basina kapiyi acmaz).
  // - Modele dusmemis ret / otomatik onay geri alma uygulanir (kapiyi kapatan yon guvenli taraftir) ve kayda gecer.
  // Sira bilerek "once olay": tersi (once model) cokmede kaydi olmayan bir onayla kapiyi acik birakirdi.
  // Aday olaylar: modelde kayitli son siradan (kayitliSeq) SONRAKI tum olaylar; bellekteki son 500 olay penceresine
  // bagli degildir (Codex denetimi S9, bulgu 6). Tekrar calistirilabilir: ret/geri alma her yuklemede modele karsi
  // yeniden uygulanir; isaretci olay yalniz bir kez yazilir. Kurtarma ancak model kaydedilince (kayitliSeq ilerleyince)
  // tamamlanmis olur; isaretci yazilip model kaydedilmeden yeniden cokulse sonraki yukleme ayni isi yeniden yapar.
  (function uzlas() {
    const aday = [];
    for (let i = tumSatirlar.length - 1; i >= 0; i--) {
      let e; try { e = JSON.parse(tumSatirlar[i]); } catch { continue; }
      if (!e || !(Number(e.seq) > kayitliSeq)) break;
      aday.push(e);
    }
    tumSatirlar = null; // bellekte tutma
    aday.reverse();
    const isaretli = new Set(aday.filter((e) => e.event_seq != null && /^(approval_not_persisted|rejection_recovered|revoke_recovered)$/.test(e.type)).map((e) => e.type + ':' + e.event_seq));
    const isaret = (sid, type, e) => { if (!isaretli.has(type + ':' + e.seq)) { isaretli.add(type + ':' + e.seq); addEvent(sid, type, { revision: e.revision, event_seq: e.seq }); } };
    let degisti = false;
    for (const e of aday) {
      const sid = e.session_id; const s = typeof sid === 'string' ? model.sessions[sid] : null;
      if (!s || !Number.isInteger(e.revision)) continue;
      if ((e.type === 'decision_approved' || e.type === 'decision_auto_approved') && s.revision === e.revision) {
        const onayli = s.approvedRevision === e.revision && s.status === 'approved';
        const parca = e.parts == null ? !Array.isArray(s.approvedParts) : (Array.isArray(s.approvedParts) && s.approvedParts.length === e.parts);
        const elle = !(e.type === 'decision_approved' && s.auto); // elle (tam) onay kaydedildi ama model hala otomatik/dar modda
        if (!(onayli && parca && elle)) { isaret(sid, 'approval_not_persisted', e); degisti = true; }
      } else if (e.type === 'decision_rejected' && s.revision === e.revision && s.status !== 'rejected') {
        s.auto = false; s.status = 'rejected'; s.revise = null; s.rejectReason = s.rejectReason || '';
        for (const d of Object.values(model.decisions)) if (d.sessionId === sid && d.status !== 'withdrawn') d.status = 'rejected';
        isaret(sid, 'rejection_recovered', e); degisti = true;
      } else if (e.type === 'decision_auto_revoked' && s.auto && s.revision === e.revision - 1) {
        s.auto = false; s.revision = e.revision; s.status = 'pending';
        isaret(sid, 'revoke_recovered', e); degisti = true;
      }
    }
    if (degisti || aday.length || migratedProjects) save();
  })();

  const waiters = new Map(); // id -> {sid,res,tool,summary,tool_use_id,created,timer}
  let wseq = 0;

  // Olay kaydi icin arac cagrisi referansi: ham kimlik kayda yazilmaz (maskeleme degismezi), ozet eslestirme saglar.
  // Kapi kimligi 80 karaktere kirpar; iki uc ayni ozeti uretsin diye ozet de kirpilmis degerden alinir.
  const tuRef = (id) => (id ? 'tu-' + crypto.createHash('sha256').update(String(id).slice(0, 80)).digest('hex').slice(0, 12) : undefined);
  const tuKayit = (id) => (id ? { tool_use_id: clip(redact(String(id)), 80), tool_ref: tuRef(id) } : {});

  // Ajan etiketi yalniz gorunum icindir (kanca bildirir; guvenlik karari bu alana dayanmaz).
  const AJANLAR = new Set(['claude-code', 'codex', 'agy']);
  function ajanEtiketle(s, agent) {
    if (s && AJANLAR.has(agent) && s.agent !== 'ui-draft' && s.agent !== agent) s.agent = agent;
  }

  function ensureSession(sid, cwd) {
    if (!model.sessions[sid]) {
      const prj = proje.ensureProject(model, cwd);
      if (typeof fs.existsSync === 'function' && fs.existsSync(dir)) { try { proje.ensureProjectKey(dir, prj.id); } catch { /* yok */ } }
      model.sessions[sid] = {
        id: sid, projectId: prj.id, agent: 'claude-code', cwd: cwd ? clip(redact(cwd), 300) : null,
        // Oturum koku: ilk gorulen klasor (UserPromptSubmit). Dosya kapsami buna gore hesaplanir;
        // Claude'un kabugu sonradan alt klasore (ornegin web/) gecse de degismez (kosu 13 bulgusu).
        cwdRaw: typeof cwd === 'string' && cwd ? cwd.slice(0, 400) : undefined,
        createdAt: new Date().toISOString(), planSubmitted: false, planHash: null, status: 'no_plan',
        revision: 0, approvedRevision: null, deliveredRevision: null, resumedRevision: null, nextDec: 1,
      };
      prj.updatedAt = model.sessions[sid].createdAt;
    } else if (!model.sessions[sid].projectId || !model.projects[model.sessions[sid].projectId]) {
      const prj = proje.ensureProject(model, model.sessions[sid].cwdRaw || model.sessions[sid].cwd || cwd);
      model.sessions[sid].projectId = prj.id;
    }
    return model.sessions[sid];
  }
  function projectView(prj) {
    const sess = Object.values(model.sessions)
      .filter((s) => s && s.projectId === prj.id)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const latest = sess[0] || null;
    const awaitingCount = sess.filter((s) => phase(s) === 'awaiting_approval').length;
    return {
      id: prj.id,
      name: prj.name,
      folderName: prj.cwd ? path.basename(String(prj.cwd).replace(/[\\/]+$/, '')) : null,
      cwd: prj.cwd || null,
      purpose: prj.purpose || '',
      archived: Boolean(prj.archived),
      createdAt: prj.createdAt,
      updatedAt: prj.updatedAt || prj.createdAt,
      requirements: Array.isArray(prj.requirements) ? prj.requirements : [],
      attachments: Array.isArray(prj.attachments) ? prj.attachments : [],
      canvasLayout: prj.canvasLayout && typeof prj.canvasLayout === 'object' ? prj.canvasLayout : { viewport: { x: 0, y: 0, scale: 1 }, frames: {} },
      sessionCount: sess.length,
      awaitingCount,
      latestSessionId: latest ? latest.id : null,
      activeRevision: latest ? latest.revision : 0,
      latestPhase: latest ? phase(latest) : 'no_plan',
    };
  }
  function projectListView() {
    return Object.values(model.projects)
      .filter(Boolean)
      .map(projectView)
      .sort((a, b) => {
        if (a.archived !== b.archived) return a.archived ? 1 : -1;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
  }
  function projectContextForAgent(s) {
    const prj = s && s.projectId ? model.projects[s.projectId] : null;
    if (!prj) return null;
    const siblings = Object.values(model.sessions)
      .filter((x) => x && x.projectId === prj.id && x.id !== s.id && x.planSubmitted)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const prev = siblings[0] || null;
    return {
      id: prj.id,
      name: prj.name,
      purpose: prj.purpose || '',
      requirementsCount: Array.isArray(prj.requirements) ? prj.requirements.length : 0,
      requirements: (prj.requirements || []).slice(0, 10).map((r) => ({ id: r.id, title: r.title })),
      attachments: (prj.attachments || []).slice(0, 15).map((a) => ({ id: a.id, name: a.name, mime: a.mime, kind: a.kind, note: a.note || '' })),
      previousSession: prev ? { id: prev.id, phase: phase(prev), revision: prev.revision, summary: clip(prev.summary || '', 160) } : null,
    };
  }
  // Kanca gozlemi (S9 canli bulgusu B2): Codex guvenilmemis kancalari hic calistirmaz, uyari da vermez. Uyari YALNIZ
  // gercek bir PreToolUse gozlemiyle kalkar: kapi istegi (/api/gate) ya da kapinin muaf yollarda gonderdigi
  // "pretool_seen" olayi. prompt_submit ve diger olaylar kaldirmaz (yalniz istem kancasi calisiyor olabilir).
  const kancaGorulen = new Set();
  function kancaGoruldu(sid) {
    kancaGorulen.add(sid);
    const s = model.sessions[sid];
    if (s) { s.hookSeen = true; if (s.hookYok) s.hookYok = false; }
  }
  const allDecisionsOf = (sid) => Object.values(model.decisions).filter((d) => d.sessionId === sid);
  // Gecerli (ajanin geri cekmedigi) kararlar.
  const decisionsOf = (sid) => allDecisionsOf(sid).filter((d) => d.status !== 'withdrawn');

  // --- Cizilebilir plan (tuval) ---------------------------------------------------------------
  // Ajan her ogeye opsiyonel cizim ipuclari verir; Tuval bunlarla ek model cagrisi OLMADAN taslak cizer.
  const SHAPES = ['screen', 'card', 'heading', 'text', 'button', 'input', 'list', 'image', 'toggle', 'nav', 'box'];
  const STATES = ['visible', 'hidden'];
  const CHANGES = ['new', 'changed', 'unchanged'];
  const RELS = ['triggers', 'reads', 'writes', 'calls', 'after', 'contains'];
  function sanitizeDraw(it) {
    const dr = {};
    if (typeof it.parent === 'string' && ID_RE.test(it.parent) && it.parent !== it.id) dr.parent = it.parent;
    if (SHAPES.includes(it.shape)) dr.shape = it.shape;
    if (typeof it.sample === 'string' && it.sample.trim()) dr.sample = clip(redactKeys(it.sample.trim()), 160);
    if (STATES.includes(it.state)) dr.state = it.state;
    // Mevcut uygulamaya gore degisim: kullanici "bu plan neyi degistiriyor?" sorusunu taslakta gorur (Sprint 6).
    if (CHANGES.includes(it.change)) dr.change = it.change;
    if (typeof it.selector === 'string' && it.selector.trim() && it.selector.length <= 300) dr.selector = it.selector.trim();
    if (Array.isArray(it.links)) {
      const ls = [];
      for (const l of it.links.slice(0, 8)) {
        if (l && typeof l.to === 'string' && ID_RE.test(l.to) && RELS.includes(l.rel)) ls.push({ to: l.to, rel: l.rel });
      }
      if (ls.length) dr.links = ls;
    }
    // Yurutme kapsami: bu kararin yazilacagi dosyalar (proje kokune gore goreli yol ya da basit kalip).
    if (Array.isArray(it.files)) {
      const fl = [];
      for (const raw of it.files.slice(0, 12)) {
        if (typeof raw !== 'string') continue;
        const v = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (!v || v.length > 200 || v.startsWith('/') || /^[A-Za-z]:/.test(v) || v.split('/').includes('..')) continue;
        if (!fl.includes(v)) fl.push(v);
      }
      if (fl.length) dr.files = fl;
    }
    return dr;
  }
  // Baslangic durumu: kullanici tuvalde degistirdiyse o, yoksa ajanin onerisi.
  const curState = (d) => (d.state != null ? d.state : (d.draw && d.draw.state) || null);
  const isChanged = (d) => d.text !== d.agentSeenText || curState(d) !== (d.agentSeenState === undefined ? ((d.draw && d.draw.state) || null) : d.agentSeenState);
  const STATE_TR = { visible: 'gorunur', hidden: 'gizli' };
  const stateNote = (d) => (curState(d) ? ` [baslangic durumu: ${STATE_TR[curState(d)]}]` : '');

  // --- Yurutme kontrolu: yazma hangi karara ait? Planda olmayan dosya reddedilir. -------------------
  // Yalniz onayli planda en az bir oge "files" bildirmisse etkindir (bildirmeyen eski planlar etkilenmez).
  const FILE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
  // Codex'in yazma araci: dosya yolunu kendisi bildirmez; hook yama basliklarindaki yollari file_paths ile gonderir.
  const PATCH_TOOLS = ['apply_patch'];
  // Buyuk/kucuk harf (Codex denetimi S9, bulgu 5): plan kapsami platformdan BAGIMSIZ tam eslesmedir. Harf duyarli
  // APFS birimleri ve NTFS dizinleri var; "src/a.js" onayi "SRC/A.js"yi acmaz. Yalniz Windows surucu harfi ve
  // ayraci normallesir. Ajan farkli harfle yazarsa red alir ve plandaki yazimla yeniden dener (fail-closed).
  const platform = o.platform || process.platform;
  const winAbs = (p) => /^[A-Za-z]:\//.test(p);
  const normYol = (p) => String(p == null ? '' : p).replace(/\\/g, '/').replace(/^([a-z]):\//, (m, d) => d.toUpperCase() + ':/');
  const mutlak = (p) => p.startsWith('/') || winAbs(p);
  function fileMatches(pattern, rel) {
    const p = pattern, r = rel;
    if (p.endsWith('/')) return r.startsWith(p);
    if (p.endsWith('/**')) return r.startsWith(p.slice(0, -2));
    if (p.includes('*')) {
      const re = new RegExp('^' + p.split('**').map((part) => part.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$');
      return re.test(r);
    }
    return p === r;
  }
  // Gercek yol: var olan en yakin atanin realpath'i + kalan (henuz olmayan) parcalar. Yalniz GERCEKTEN olmayan
  // (ENOENT) parcalar icin ust klasore cikilir; parca var ama cozulemiyorsa (sarkan symlink, dongu, erisim yok,
  // dosya altinda klasor) null: yazma o linkin hedefine gidebilir, fail-closed.
  function realish(p) {
    let cur = path.resolve(p);
    const rest = [];
    for (;;) {
      try { return path.join(fs.realpathSync.native(cur), ...rest); } catch { /* asagida ayirt edilir */ }
      try { fs.lstatSync(cur); return null; } catch (e) { if (!e || e.code !== 'ENOENT') return null; }
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur)); cur = parent;
    }
  }
  // Gercek konumun koke gore goreli yolu: {skip} (bu platformda cozulemeyen kok, ornegin Linux'ta C:/...) |
  // {disari} (kok disi ya da cozulemedi) | {rel}.
  function gercekRel(baseRaw, absRaw) {
    if (!baseRaw || !path.isAbsolute(baseRaw) || !path.isAbsolute(absRaw)) return { skip: true };
    const rb = realish(baseRaw), rt = realish(absRaw);
    if (!rb || !rt) return { disari: true };
    const ci = platform === 'win32';
    const rel = path.relative(ci ? rb.toLowerCase() : rb, ci ? rt.toLowerCase() : rt);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { disari: true };
    return { rel: ci ? path.relative(rb, rt).split(path.sep).join('/') : rel.split(path.sep).join('/') };
  }
  // Goreli yol (salt sozcuksel). Goreli dosya yolu ajanin O ANKI klasorune gore cozulur (arac da oradan yazar);
  // ".." korunur ve reddedilir (path.resolve ile sessizce kaybolmaz).
  function scopeRel(s, file, agentCwd) {
    const base = normYol(s.cwdRaw || agentCwd || '').replace(/\/+$/, '');
    const ac = normYol(agentCwd || '').replace(/\/+$/, '');
    let f = normYol(file);
    if (!mutlak(f) && ac && mutlak(ac)) f = ac + '/' + f;
    let rel = f;
    if (base && f.startsWith(base + '/')) rel = f.slice(base.length + 1);
    const outside = mutlak(rel) || rel.split('/').includes('..');
    return { base, rel, abs: f, outside };
  }
  const filesDecisions = (s) => decisionsOf(s.id).filter((d) => d.draw && Array.isArray(d.draw.files) && d.draw.files.length);
  // Donus: null (denetim yok) | {rel, decisions:[id]} | {deny:{...}}
  function scopeCheck(s, tool, file, cwd, files, patchInfo = {}) {
    if (!s) return null;
    // MCP yazma araclari dosya yolunu bildirmez; kapsam dogrulanamaz.
    // Onaydan sonra serbest birakmak, planin dosya kapsamini tamamen deler -> fail-closed.
    const mcpYazma = typeof tool === 'string' && tool.startsWith('mcp__') && /write|edit|create|delete|remove|append|patch|move|rename/i.test(tool);
    if (mcpYazma) {
      return { deny: { action: 'deny', code: 'mcp_scope_unknown',
        reason: 'TUVAL: MCP yazma aracinin dosya kapsami dogrulanamiyor. Planli dosya yazmalari icin Write/Edit kullan.' } };
    }
    const patch = PATCH_TOOLS.includes(tool);
    if (!FILE_TOOLS.includes(tool) && !patch) return null;
    const ds = filesDecisions(s);
    if (!ds.length) return null;
    // apply_patch (Codex denetimi S9, bulgu 2-3): hook yamanin TUM hedeflerini (tasima hedefleri dahil) gonderir.
    // Ayristirma belirsizse, yol sayisi sinirdaysa ya da gonderilen sayi bildirilen toplamla tutmuyorsa TUM yama reddedilir.
    let list;
    if (patch) {
      const fl = Array.isArray(files) ? files : [];
      const tamam = !patchInfo.error && Number.isInteger(patchInfo.total) && patchInfo.total === fl.length && fl.length <= 60;
      list = tamam ? fl : [];
    } else list = [file];
    // Kapsam denetimi etkinken dosya yolu eksikse islemi serbest birakma.
    // Aksi halde eksik file_path gonderen arac onayli tum dosya kisitlarini asar.
    if (!list.length || list.some((f) => typeof f !== 'string' || !f.trim())) {
      return { deny: { action: 'deny', code: 'file_path_missing',
        reason: 'TUVAL: Bu yazma araci dosya yolu bildirmedi (ya da yamadaki dosyalar eksiksiz okunamadi/cok fazla); onayli planin dosya kapsami dogrulanamadigi icin YAZMA REDDEDILDI. Yamayi en fazla 60 dosyalik parcalara bol.' } };
    }
    const decs = new Set();
    let rel0;
    for (const f of list) {
      const r = scopeCheckOne(s, ds, f, cwd);
      if (r.deny) return r;
      if (rel0 === undefined) rel0 = r.rel;
      for (const id of r.decisions) decs.add(id);
    }
    return { rel: rel0, decisions: [...decs] };
  }
  const sahipler = (ds, rel) => ds.filter((d) => d.draw.files.some((p) => fileMatches(p, rel)));
  function scopeCheckOne(s, ds, file, cwd) {
    const { rel, abs, outside } = scopeRel(s, file, cwd);
    let hit = outside ? [] : sahipler(ds, rel);
    if (hit.length) {
      // Gercek konum (symlink/junction cozulunce): kok disina cikmamali VE kok icindeyse de planda olmali
      // (Codex denetimi S9, bulgu 4: planli src/a.js -> plan disi gizli.js).
      const g = gercekRel(String(s.cwdRaw || cwd || ''), abs);
      let gercekDisi = Boolean(g.disari);
      if (!gercekDisi && g.rel && g.rel !== rel) {
        const gh = sahipler(ds, g.rel);
        if (!gh.length) gercekDisi = true;
        else hit = [...new Set([...hit, ...gh])];
      }
      if (gercekDisi) {
        return {
          rel,
          deny: {
            action: 'deny', code: 'path_escape',
            reason: `TUVAL: "${clip(rel, 160)}" planda var ama gercek yolu (symlink/junction cozulunce) proje kokunun disina ya da planda olmayan bir dosyaya cikiyor veya cozulemiyor; YAZILMADI. Planli gercek dosyaya yaz.`,
          },
        };
      }
      // Kismi onay: dosya yalniz ONAYLANMAMIS kararlara bagliysa yazma reddedilir (onayli en az bir sahip yeter).
      if (Array.isArray(s.approvedParts) && s.approvedRevision === s.revision) {
        const ok = hit.filter((d) => s.approvedParts.includes(d.id));
        // Paylasilan dosyaya yazmak, ayni dosyaya bagli onaylanmamis parcalari
        // da degistirebilir. Bu durumda "bir onayli sahip yeter" guvenli degil.
        // Dosyaya bagli TUM kararlar onaylanmis olmali.
        if (ok.length !== hit.length) {
          return {
            rel,
            deny: {
              action: 'deny', code: 'part_not_approved',
              reason: `TUVAL: "${clip(rel, 160)}" kullanicinin ONAYLAMADIGI plan parcalarina da (${hit.filter((d) => !s.approvedParts.includes(d.id)).map((d) => d.targetId).slice(0, 5).join(', ')}) bagli; YAZILMADI. Paylasilan dosya ancak ilgili TUM parcalar onaylandiginda yazilabilir. Kullaniciya Tuval'da eksik parcalari onaylamasini soyle.`,
            },
          };
        }
        return { rel, decisions: ok.map((d) => d.id) };
      }
      return { rel, decisions: hit.map((d) => d.id) };
    }
    const known = [...new Set(ds.flatMap((d) => d.draw.files))].slice(0, 20).join(', ');
    return {
      rel,
      deny: {
        action: 'deny', code: 'out_of_plan',
        reason: `TUVAL: "${clip(rel, 160)}" onayli planda hicbir karara bagli degil (plan disi dosya); YAZILMADI. Bu dosya gercekten gerekliyse plani, ilgili ogenin "files" alanina bu yolu ekleyerek yeniden gonder (plan komutu); kullanici Tuval'da yeniden onaylayacak. Onayli plandaki dosyalar: ${known}.`,
      },
    };
  }

  // --- Onay sonrasi plan disi degisiklik TESPITI (git; engelleme degil, bkz. src/git-iz.js) -------------------
  // Yalniz planda files kapsami varsa calisir (kapsamsiz planda "plan disi" tanimsizdir). Tespit hicbir yazmayi
  // reddetmez. Taban onay aninda ASENKRON alinir (olay dongusu bloke olmaz, toplam sure butcesi var); taban
  // alinana dek O oturumun kapisi BEKLER (hold), boylece ajan tabandan once yazamaz. Butce/hata olursa tespit
  // kapali olarak isaretlenir ve kapi normal onay kurallariyla acilir (tespit bir kapi degildir).
  const izButce = o.izButceMs || 8000;
  const izBekleyen = new Map(); // sid -> {revision, promise}
  function izTaban(s) {
    if (s.iz && s.iz.revision === s.approvedRevision && s.iz.durum !== 'aliniyor') return Promise.resolve();
    if (izBekleyen.has(s.id) && izBekleyen.get(s.id).revision === s.approvedRevision) return izBekleyen.get(s.id).promise;
    if (!filesDecisions(s).length) { s.iz = { revision: s.approvedRevision, durum: 'kapsam_yok' }; return Promise.resolve(); }
    const iz = s.iz = { revision: s.approvedRevision, durum: 'aliniyor' };
    const promise = gitIz.taban(s.cwdRaw, { butceMs: izButce }).then((t) => {
      if (s.iz !== iz) return;
      Object.assign(iz, { durum: t.durum, head: t.head || null, files: t.files || {}, gorulen: {} });
    }).catch(() => { if (s.iz === iz) iz.durum = 'hata'; }).finally(() => {
      if (izBekleyen.get(s.id) && izBekleyen.get(s.id).promise === promise) izBekleyen.delete(s.id);
      if (closed) return;
      save(); flush(s.id);
    });
    izBekleyen.set(s.id, { revision: s.approvedRevision, promise });
    return promise;
  }
  const izTabanBekliyor = (s) => izBekleyen.has(s.id) && izBekleyen.get(s.id).revision === s.approvedRevision;
  // Arayuz/API icin durum: 'acik' yalniz son okuma eksiksizse. Son okuma basarisizsa onun durumu; daha once
  // eksik sonuc (HEAD farki alinamadi / tasma) olduysa 'kismi' (kacirilan degisiklik geri gelmez).
  function izGorunum(s) {
    const iz = s.iz;
    if (!iz || iz.revision !== s.approvedRevision) return { durum: null };
    if (iz.durum !== 'acik') return { durum: iz.durum };
    if (iz.son && iz.son !== 'acik') return { durum: iz.son, neden: iz.son };
    if (iz.eksik) return { durum: 'kismi', neden: iz.eksik };
    return { durum: 'acik' };
  }
  const izMesgul = new Map(); // sid -> {again}
  function izKontrol(sid, info) {
    const s = model.sessions[sid];
    if (!s || !s.iz || s.iz.durum !== 'acik' || s.iz.revision !== s.approvedRevision || s.status !== 'approved') return;
    if (izMesgul.has(sid)) { izMesgul.get(sid).again = info; return; }
    const m = { again: null }; izMesgul.set(sid, m);
    const iz = s.iz;
    gitIz.degisenler(s.cwdRaw, iz, { butceMs: izButce }).then((r) => {
      if (closed || s.iz !== iz) return;
      iz.son = r.durum;
      if (r.durum !== 'acik') { save(); return; }
      if (r.eksik) iz.eksik = r.eksik;
      const ds = filesDecisions(s);
      const icinde = [], disinda = [];
      for (const rel of r.degisen) {
        const sig = r.files[rel] || ('commit:' + (r.head || ''));
        if (iz.gorulen[rel] === sig) continue;
        if (Object.keys(iz.gorulen).length >= gitIz.MAX_FILES) { iz.eksik = 'tasma'; break; }
        iz.gorulen[rel] = sig;
        const hit = sahipler(ds, rel);
        const ok = hit.length && (!Array.isArray(s.approvedParts) || hit.every((d) => s.approvedParts.includes(d.id)));
        (ok ? icinde : disinda).push(rel);
      }
      if (!icinde.length && !disinda.length) { save(); return; }
      const ortak = { tool_use_id: info.tool_use_id || undefined, tool_ref: info.tool_ref || undefined, command: info.command || undefined, revision: s.approvedRevision, eksik: iz.eksik || undefined };
      if (icinde.length) addEvent(sid, 'git_degisiklik', Object.assign({ files: icinde.slice(0, 50), toplam: icinde.length }, ortak));
      let ev;
      if (disinda.length) ev = addEvent(sid, 'plan_disi_degisiklik', Object.assign({ files: disinda.slice(0, 50), toplam: disinda.length }, ortak));
      s.yazildi = true; s.sonYazmaSeq = (ev && ev.seq) || model.seq;
      model.project.revision++;
      save();
    }).catch(() => { /* tespit en iyi caba; kapiyi etkilemez */ }).finally(() => {
      izMesgul.delete(sid);
      if (m.again && !closed) izKontrol(sid, m.again);
    });
  }

  // Taban alinirken servis kapandiysa: yeniden al (kapi o sure bekler).
  for (const s of Object.values(model.sessions)) {
    if (s.iz && s.iz.durum === 'aliniyor') {
      s.iz = null;
      if (s.status === 'approved' && s.approvedRevision === s.revision) izTaban(s);
    }
  }

  const DENY_NO_PLAN = 'TUVAL: Bu oturum icin henuz yapilandirilmis plan gonderilmedi, bu yuzden dosya yazma/komut calistirma engellendi (yazma ONCESI kapi). Once plani Tuval\'a gonder (UserPromptSubmit baglamindaki "plan" komutu), sonra yazmayi dene. Yalniz okuma islemleri serbesttir.';

  // Saf kapi degerlendirmesi: {hold} | {action:'pass'|'deny', code, reason?, context?, deliver?}
  // opSha: yazma isleminin ozeti (hook hesaplar; icerik degil). Kararlar degistiginde reddedilen
  // islemin AYNISI yeniden denenirse (eski hazirlanmis icerik) gecirilmez.
  function evalGate(s, opSha) {
    if (!s || !s.planSubmitted) return { action: 'deny', code: 'no_plan', reason: DENY_NO_PLAN };
    if (opSha && s.staleOps && s.staleOps[opSha] != null && s.status !== 'rejected' && s.approvedRevision === s.revision) {
      return {
        action: 'deny', code: 'stale_op',
        reason: `TUVAL: Bu islem, kullanicinin revizyon ${s.staleOps[opSha]} kararlarindan ONCE hazirlanmisti ve AYNEN yeniden denendi; uygulanmadi. Icerigi degisen kararlara gore yeniden hazirla (ayni icerigi tekrar gonderme).`,
      };
    }
    if (s.status === 'rejected') {
      if (s.revise) return { action: 'deny', code: 'rejected', reason: 'TUVAL: Kullanici TASARIMDA DEGISIKLIK istedi (onay degil). Proje dosyasina yazma ve komut calistirma. Yalniz tasarim taslak klasorundeki sayfalari guncelle ve plani yeniden gonder; kullanici yeni tasarimi gorup onaylayacak.' };
      return { action: 'deny', code: 'rejected', reason: 'TUVAL: Kullanici plani REDDETTI' + (s.rejectReason ? '. Kullanicinin notu: "' + s.rejectReason + '" - bu nota gore plani yeniden ciz' : '') + '. Hicbir dosya yazma/komut calistirma. Kullaniciya ne yapilacagini sor veya yeni bir plan gonder; yeni plan Tuval\'da yeniden onaylanmadan yazma serbest birakilmaz.' };
    }
    if (s.approvedRevision !== s.revision) return { hold: true };
    if (izTabanBekliyor(s)) return { hold: true }; // git tabani alinmadan ajan serbest kalmaz
    if (s.deliveredRevision === s.approvedRevision) return { action: 'pass', code: 'open', context: '' };
    const ds = decisionsOf(s.id);
    const changed = ds.filter((d) => isChanged(d));
    if (changed.length) {
      const lines = ds.map((d) => `- [${d.id}] (${d.targetId}) ${d.title}: ${d.text}${stateNote(d)}` +
        (Array.isArray(s.approvedParts) && !s.approvedParts.includes(d.id) ? '  <-- ONAYLANMADI (dosyalarina yazma reddedilir)' : '') +
        (d.origin === 'user' && isChanged(d) ? `  <-- KULLANICI EKLEDI${d.draw && d.draw.selector ? ' (ekranda: ' + d.draw.selector + ')' : ''}; plana al ve uygula` : isChanged(d) ? `  <-- KULLANICI DEGISTIRDI (once: "${d.agentSeenText}")` : ''));
      return {
        action: 'deny', code: 'decisions_changed', deliver: true, changed: changed.map((d) => d.id),
        reason: `TUVAL: Kullanici planini inceledi ve revizyon ${s.revision} olarak ONAYLADI; bazi kararlar DEGISTI. Bu yazma islemi YAPILMADI ve eski hazirlanmis icerik serbest birakilmayacak. Ayni icerikle yeniden deneme: icerigi asagidaki onayli kararlara TAM uyacak sekilde yeniden hazirla ve sonra yaz.\nOnayli kararlar (revizyon ${s.revision}):\n${lines.join('\n')}`,
      };
    }
    return {
      action: 'pass', code: 'approved_unchanged', deliver: true,
      context: `TUVAL: Plan revizyon ${s.revision} kullanici tarafindan degisiklik yapilmadan onaylandi. Planla uyumlu ilerle.`,
    };
  }
  function markDelivered(s, info) {
    // Teslim edilen kararlarin aynisi saklanir: ajan tuval_bekle'yi (iptal/kopma sonrasi) yeniden cagirirsa
    // ayni revizyonun ayni karari (changed bayraklariyla) yeniden verilir (Fable H2, idempotent teslim).
    s.lastDelivery = deliveryPayload(s);
    s.deliveredVia = String(info.code || '').startsWith('plan_wait') ? 'wait' : 'gate';
    for (const d of decisionsOf(s.id)) { d.agentSeenText = d.text; d.agentSeenState = curState(d); }
    s.deliveredRevision = s.approvedRevision;
    s.consecWaitTimeouts = 0;
    if (info.code === 'decisions_changed' || info.code === 'plan_wait_changed') {
      s.staleOps = s.staleOps || {};
      for (const sha of [...(info.staleOps || []), ...Object.keys(s.preparedOps || {})]) if (sha) s.staleOps[sha] = s.approvedRevision;
    }
    addEvent(s.id, 'decision_delivered', { revision: s.approvedRevision, code: info.code, changed: info.changed || [], via_tool_use_ids: info.via || [], stale_ops: (info.staleOps || []).filter(Boolean).length });
    save();
  }
  function respond(res, status, obj) {
    if (res.writableEnded || res.destroyed) return;
    const b = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(b);
  }
  function notePass(sess, tuid) {
    if (!tuid) return;
    sess.passed = Object.assign(Object.create(null), sess.passed);
    const keys = Object.keys(sess.passed);
    if (keys.length > 500) delete sess.passed[keys[0]];
    sess.passed[String(tuid)] = sess.approvedRevision;
  }
  // Otomatik onayli revizyon = DAR MOD: yalniz dosya yazma araclari (kapsam denetimli) ve yalin guvenli test komutlari gecer;
  // diger Bash/PowerShell/mcp/diger her sey reddedilir. Kullanici "Tam onay ver" demedikce genislemez.
  function isSafeTestCommand(cmd) {
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 300) return false;
    if (/[\r\n\0;&|<>`$(){}[\]*?!~#^\\'"]/.test(cmd)) return false;
    const t = cmd.trim().split(/\s+/);
    const safeArg = (a) => typeof a === 'string' && /^[A-Za-z0-9._/-]+$/.test(a) && !a.startsWith('-') && !a.startsWith('/') && !a.includes('..') && !a.includes(':');
    if (t[0] === 'npm' && t[1] === 'test') return t.slice(2).every(safeArg);
    if (t[0] === 'npm' && t[1] === 'run' && t[2] === 'test') return t.slice(3).every(safeArg);
    if (t[0] === 'node' && t[1] === '--test') return t.length >= 3 && t.slice(2).every(safeArg);
    if (t[0] === 'pytest') return t.slice(1).every(safeArg);
    if (t[0] === 'go' && t[1] === 'test') return t.slice(2).every((a) => a === './...' || safeArg(a));
    if (t[0] === 'cargo' && t[1] === 'test') return t.slice(2).every(safeArg);
    return false;
  }
  function narrowDeny(s, tool, cmd) {
    if (!s || s.approvedRevision !== s.revision) return null; // revizyon degistiyse zaten kapi hold eder
    if (!s.auto) {
      // Istege bagli SIKI BASH modu (TUVAL_SIKI_BASH=1 / tuval --siki-bash): tam (elle) onayda da Bash/PowerShell
      // yalniz dar moddaki yalin test komutlarina acilir. Varsayilan KAPALI: tam onayda Bash'in hangi dosyaya
      // yazdigi bilinemez; bu sinir belgelenmistir ve git deposunda sonradan TESPIT edilir (engellenmez).
      if (strictBash && (tool === 'Bash' || tool === 'PowerShell') && !isSafeTestCommand(cmd)) {
        return { action: 'deny', code: 'strict_bash', reason: 'TUVAL: Siki Bash modu acik: onayli planda da yalniz yalin test komutlari (npm test, node --test <dosya>, pytest, go test, cargo test) calisir. Dosya degisikligini Write/Edit ile planin files kapsaminda yap; baska komut gerekiyorsa kullaniciya sor.' };
      }
      return null;
    }
    // Politika suresi doldu / kapatildi: otomatik onayin dayanagi kalmadi; kullanici "Tam onay ver" ya da geri alana dek HER arac kapali.
    if (s.autoUntil != null && s.autoUntil < Date.now()) {
      return { action: 'deny', code: 'auto_expired', reason: 'TUVAL: Otomatik onay politikasi sona erdi ya da kapatildi; bu plan icin dayanak kalmadi. Kullanicidan Tuval\'da "Tam onay ver" demesini (ya da plani yeniden onaylamasini) iste ve bekle.' };
    }
    if (FILE_TOOLS.includes(tool)) return null;
    if ((tool === 'Bash' || tool === 'PowerShell') && isSafeTestCommand(cmd)) return null;
    return {
      action: 'deny', code: 'auto_narrow',
      reason: 'TUVAL: Bu plan kullanici politikasiyla OTOMATIK onaylandi (dar mod): yalniz dosya yazma araclari (Write/Edit) planin files kapsaminda calisir; "' + clip(tool, 40) + '" kapali. Bu islem lazimsa kullanicidan Tuval\'da "Tam onay ver" demesini iste ve bekle.',
    };
  }
  function releaseWaiter(id, result) {
    const w = waiters.get(id); if (!w) return;
    clearTimeout(w.timer); waiters.delete(id);
    const ws = model.sessions[w.sid];
    if (ws && result.action === 'pass') { const nd = narrowDeny(ws, w.tool, w.cmdRaw); if (nd) result = nd; }
    let scopeDecisions;
    if (ws && result.action === 'pass') {
      const sc = scopeCheck(ws, w.tool, w.fileRaw, w.cwdRaw, w.filePathsRaw, w.patchInfo);
      if (sc && sc.deny) result = sc.deny; else if (sc) scopeDecisions = sc.decisions;
    }
    if (ws && result.action === 'pass') { ws.consecTimeouts = 0; notePass(ws, w.tool_use_id); }
    addEvent(w.sid, 'gate_result', { tool: w.tool, ...tuKayit(w.tool_use_id), action: result.action, code: result.code, waited_ms: Date.now() - w.created, revision: ws && ws.approvedRevision, file: w.file || undefined, decisions: scopeDecisions });
    respond(w.res, 200, { action: result.action, code: result.code, reason: result.reason || '', context: result.context || '', revision: model.sessions[w.sid] && model.sessions[w.sid].revision });
  }
  // plan.js'in onay beklemesi (long-poll). Kararlar ajana, kod hazirlanmadan ONCE buradan teslim edilir.
  const planWaiters = new Map(); // id -> {sid,res,created,timer}
  let pseq = 0;
  function layerSelection(s) {
    if (!s.layerState) return null;
    const layers = s.layerState.layers;
    return {
      active: layers.filter((layer) => layer.enabled).map((layer) => layer.id),
      disabled: layers.filter((layer) => !layer.enabled).map((layer) => layer.id),
      locked: layers.filter((layer) => layer.locked).map((layer) => layer.id),
    };
  }
  function reviseLayers(s) {
    const layers = layerSelection(s);
    return layers ? { lockedLayers: layers.locked, activeLayers: layers.active, disabledLayers: layers.disabled } : {};
  }
  function layerView(state) {
    return { layers: state?.layers || [], conflicts: state?.conflicts || [], dependencies: state?.dependencies || [],
      lockWarnings: state?.lockWarnings || [] };
  }
  function deliveryPayload(s) {
    if (s.status === 'rejected') {
      // Tasarim turu: onay degil; ajan yalniz tasarim taslagini guncelleyip plani yeniden gonderir. Kullanicinin
      // gorseldeki notlari (pin) ve panelde degistirdigi kararlar birlikte gider.
      if (s.revise) {
        return { status: 'rejected', revise: true, revision: s.revision, reason: s.rejectReason || '', note: s.revise.note || '', pins: s.revise.pins || [],
          ...reviseLayers(s),
          decisions: decisionsOf(s.id).filter((d) => isChanged(d)).map((d) => ({ id: d.id, targetId: d.targetId, title: d.title, text: d.text + stateNote(d), changed: true, agentText: d.agentSeenText, origin: d.origin === 'user' ? 'user' : undefined })) };
      }
      return { status: 'rejected', revision: s.revision, reason: s.rejectReason || '', decisions: [] };
    }
    return {
      status: 'approved', revision: s.revision,
      decisions: decisionsOf(s.id).map((d) => ({
        id: d.id, targetId: d.targetId, kind: d.kind, title: d.title, text: d.text + stateNote(d), version: d.version,
        changed: isChanged(d), agentText: isChanged(d) ? d.agentSeenText : undefined,
        origin: d.origin === 'user' ? 'user' : undefined, selector: d.draw && d.draw.selector ? d.draw.selector : undefined,
        approved: Array.isArray(s.approvedParts) ? s.approvedParts.includes(d.id) : undefined,
      })),
      partial: Array.isArray(s.approvedParts) ? true : undefined,
      layers: layerSelection(s) || undefined,
    };
  }
  function resolvePlanWaiters(s, payload) {
    const ids = [...planWaiters.entries()].filter(([, w]) => w.sid === s.id).map(([id]) => id);
    if (!ids.length) return false;
    for (const id of ids) {
      const w = planWaiters.get(id); clearTimeout(w.timer); planWaiters.delete(id);
      respond(w.res, 200, payload);
    }
    return true;
  }
  function deliverViaWait(s, payload) {
    if (payload.status !== 'approved' || s.deliveredRevision === s.approvedRevision) return;
    const changed = payload.decisions.filter((d) => d.changed).map((d) => d.id);
    s.consecWaitTimeouts = 0;
    markDelivered(s, { code: changed.length ? 'plan_wait_changed' : 'plan_wait_unchanged', changed, via: ['plan.js --wait'] });
  }

  function flush(sid) {
    const s = model.sessions[sid];
    if (!isSessionActive(s)) {
      const ids = [...waiters.entries()].filter(([, w]) => w.sid === sid).map(([id]) => id);
      for (const id of ids) {
        releaseWaiter(id, { action: 'pass', code: 'passive', reason: 'Tuval kullanici tarafindan pasife alindi.', context: '' });
      }
      return;
    }
    const r = evalGate(s);
    if (r.hold) return;
    const payload = deliveryPayload(s); // markDelivered agentSeenText'i degistirmeden once
    const ids = [...waiters.entries()].filter(([, w]) => w.sid === sid).map(([id]) => id);
    const via = ids.map((id) => waiters.get(id).tool_use_id);
    const prevStale = Object.assign({}, s.staleOps || {});
    if (r.deliver && ids.length) markDelivered(s, { ...r, via, staleOps: ids.map((id) => waiters.get(id)).filter((w) => FILE_TOOLS.includes(w.tool)).map((w) => w.opSha) });
    for (const id of ids) {
      const w = waiters.get(id);
      const stale = r.action === 'pass' && w.opSha && prevStale[w.opSha] != null;
      releaseWaiter(id, stale ? evalGate(s, w.opSha) : r);
    }
    // Bekleyen plan.js varsa kararlar ona da (ve yazma hic hazirlanmadiysa yalniz ona) teslim edilir.
    // Yalniz baglantisi hala acik bekleyene teslim edilir; kopmus bekleme karari tuketmez (H2).
    if ([...planWaiters.values()].some((w) => w.sid === sid && !w.res.destroyed)) {
      deliverViaWait(s, payload);
      resolvePlanWaiters(s, payload);
    }
  }

  function phase(s) {
    if (!s.planSubmitted) return 'no_plan';
    if (s.status === 'rejected') return 'rejected';
    if (s.approvedRevision !== s.revision) return 'awaiting_approval';
    if (s.deliveredRevision !== s.approvedRevision) return 'approved_undelivered';
    return s.resumedRevision === s.approvedRevision ? 'agent_resumed' : 'delivered';
  }
  function policyView() {
    const p = model.policy || {};
    const aktif = Boolean(p.enabled && p.expiresAt > Date.now() && p.used < p.budget);
    return { enabled: aktif, expiresAt: aktif ? p.expiresAt : null, budget: p.budget || 0, used: p.used || 0 };
  }
  function sessionView(s) {
    const held = [...waiters.values()].filter((w) => w.sid === s.id);
    if ([...planWaiters.values()].some((w) => w.sid === s.id)) {
      held.push({ tool: 'plan.js', summary: 'Ajan kod yazmadan once onayini bekliyor', tool_use_id: '', created: Date.now() });
    }
    return {
      id: s.id, projectId: s.projectId || 'prj-default', agent: s.agent, cwd: s.cwd, createdAt: s.createdAt, phase: phase(s), revision: s.revision, written: writtenInSession(s.id),
      approvedRevision: s.approvedRevision, deliveredRevision: s.deliveredRevision, waitTimeouts: s.consecWaitTimeouts || 0, summary: s.summary || '', rejectReason: s.status === 'rejected' ? (s.rejectReason || '') : '',
      decisions: decisionsOf(s.id),
      prototype: s.prototype ? { hash: s.prototype.hash, at: s.prototype.at, revision: s.prototype.revision || null, pages: s.prototype.pages } : null,
      approvedPrototype: s.approvedPrototype ? { hash: s.approvedPrototype.hash, revision: s.approvedPrototype.revision || null, pages: s.approvedPrototype.pages } : null,
      protoVersions: protoVersions(s).length,
      ...layerView(s.layerState),
      revise: s.revise && s.status === 'rejected' ? { at: s.revise.at, note: s.revise.note, pins: s.revise.pins, fromVersion: s.revise.fromVersion || null, ...reviseLayers(s) } : null,
      lastRevise: s.lastRevise ? { at: s.lastRevise.at, note: s.lastRevise.note, pins: s.lastRevise.pins, fromVersion: s.lastRevise.fromVersion || null, toVersion: s.lastRevise.toVersion || null, answeredRevision: s.lastRevise.answeredRevision } : null,
      risk: planRisk(decisionsOf(s.id)), auto: s.auto === true && s.approvedRevision === s.revision, autoExpired: s.auto === true && s.autoUntil != null && s.autoUntil < Date.now(),
      approvedParts: Array.isArray(s.approvedParts) && s.approvedRevision === s.revision ? s.approvedParts : null,
      uygulama: s.approvedRevision != null
        ? uygulamaOzeti({ cwd: s.cwdRaw || s.cwd, decisions: decisionsOf(s.id), events: events.filter((e) => e.session_id === s.id), fileMatches, gitTespiti: izGorunum(s).durum, gitTespitiNeden: izGorunum(s).neden })
        : null,
      held: held.map((w) => ({ tool: w.tool, summary: w.summary, ...tuKayit(w.tool_use_id), since: new Date(w.created).toISOString() })),
      hookWarning: s.hookYok === true,
      tuvalActive: isSessionActive(s),
    };
  }

  // Her seyi kapsayan kalip (**, *, **/*.js ...) kullaniciya gorunmeyen sinirsiz yazma izni olurdu (Fable M2).
  // Ilk klasor joker olamaz (*/**/*.js her klasoru kapsar; Argon denetimi). Tek parcali '*.md' yalniz kokte kalir.
  function tooBroad(raw) {
    if (typeof raw !== 'string') return false;
    const v = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    const parts = v.split('/');
    return !v.replace(/[*/.]/g, '') || parts[0].includes('**') || (parts.length > 1 && parts[0].includes('*'));
  }
  // Gecersiz yol sessizce silinirse butun ogeler kapsamsiz kalip dosya denetimi kapanirdi (Argon denetimi):
  // sanitizeDraw'in eleyecegi her yol plan asamasinda 400 ile reddedilir.
  function badPath(raw) {
    if (typeof raw !== 'string') return 'metin olmali';
    const v = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!v) return 'bos';
    if (v.length > 200) return 'cok uzun';
    if (v.startsWith('/') || /^[A-Za-z]:/.test(v)) return 'mutlak yol; proje kokune gore goreli yaz';
    if (v.split('/').includes('..')) return '".." iceriyor';
    return null;
  }
  function validatePlan(b) {
    if (!b || typeof b !== 'object') return 'govde JSON nesnesi bekleniyor';
    if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 50) return 'items: 1-50 elemanli dizi olmali';
    const protoErr = prototip.validate(b.prototype); if (protoErr) return protoErr;
    const seen = new Set();
    for (const it of b.items) {
      if (!it || typeof it !== 'object') return 'item nesne olmali';
      if (typeof it.id !== 'string' || !ID_RE.test(it.id)) return 'item.id gecersiz (harf/rakam/._:- , en cok 100)';
      if (seen.has(it.id)) return 'item.id tekrarli: ' + it.id;
      seen.add(it.id);
      const text = it.text != null ? it.text : it.behavior;
      if (typeof it.title !== 'string' || typeof text !== 'string' || !text.trim()) return 'item.title ve item.text (davranis cumlesi) zorunlu';
      if (it.files != null && (!Array.isArray(it.files) || it.files.length > 12)) return 'item.files en cok 12 yollu dizi olmali (' + it.id + ')';
      if (Array.isArray(it.files)) for (const f of it.files) { const why = badPath(f); if (why) return 'item.files gecersiz (' + it.id + ': ' + String(f).slice(0, 40) + '): ' + why; }
      if (Array.isArray(it.files)) for (const f of it.files) if (tooBroad(f)) return 'item.files cok genis (' + it.id + ': ' + String(f).slice(0, 40) + '): kalip somut bir klasor ya da dosya adiyla baslamali (ornek: src/**, web/app.tsx)';
    }
    return null;
  }

  const api = {
    'POST /api/session': (b, req) => {
      if (!ID_RE.test(b.session_id || '')) return [400, { error: 'session_id gecersiz' }];
      const s = ensureSession(b.session_id, b.cwd);
      ajanEtiketle(s, b.agent);
      s.consecWaitTimeouts = 0; // kullanicinin yeni mesaji
      const intentInfo = niyet.detectTuvalIntent(b.prompt || '');
      let deactivateBlocked = false;
      if (intentInfo.intent === 'activate' && !s.tuvalActive) {
        s.tuvalActive = true;
        s.tuvalActivatedAt = new Date().toISOString();
        addEvent(s.id, 'tuval_activated', { by: 'user_prompt', reason: intentInfo.reason });
      } else if (intentInfo.intent === 'deactivate' && isSessionActive(s)) {
        // GUVENLIK: Ajan anahtariyla erisilebilen /api/session ucu ASLA aktif bir oturumu pasife alamaz;
        // pasife alma / kapatma yetkisi yalnizca UI_ONLY uclarindadir (kullanici arayuzu).
        deactivateBlocked = true;
        addEvent(s.id, 'tuval_deactivate_blocked', { reason: 'pasife_alma_yalniz_ui_yetkisindedir', phase: phase(s) });
      }
      addEvent(s.id, 'prompt_submit', { prompt: clip(redact(b.prompt || ''), 200), intent: intentInfo.intent !== 'none' ? intentInfo.intent : undefined });
      save();
      const expectedKey = proje.readProjectKey(dir, s.projectId);
      const givenKey = req && req.headers ? String(req.headers['x-tuval-project-key'] || '').trim() : '';
      const canSeeProject = Boolean((req && req.tuvalUi) || (expectedKey && matches(givenKey, expectedKey)));
      return [200, {
        ok: true,
        phase: phase(s),
        tuvalActive: isSessionActive(s),
        activationMode: model.settings.activationMode,
        intent: intentInfo.intent,
        ...(deactivateBlocked ? { deactivateBlocked: true } : {}),
        access: accessInfo(),
        project: canSeeProject ? projectContextForAgent(s) : null,
      }];
    },
    'POST /api/plan': (b) => {
      if (!ID_RE.test(b.session_id || '')) return [400, { error: 'session_id gecersiz' }];
      const err = validatePlan(b); if (err) return [400, { error: err }];
      const s = ensureSession(b.session_id, b.cwd);
      // Oturumda hic kanca olayi yoksa (Codex'te guvenilmemis kanca hic calismaz) kullanici ve ajan uyarilir.
      const hookWarning = !s.hookSeen && !kancaGorulen.has(s.id) ? HOOK_WARNING : undefined;
      if (hookWarning) s.hookYok = true;
      // Plan ve karar metni yalniz DAR maskelenir (redactKeys): onaylanan icerigin aynisi saklanip ajana donmeli
      // ("Token: JWT ile dogrula" -> "[REDACTED]" karari bozuyordu; Fable H3). Maskeleme yalniz olay kaydinda.
      const items = b.items.map((it) => ({ id: it.id, kind: KINDS.includes(it.kind) ? it.kind : 'feature', title: clip(redactKeys(it.title), 200), text: clip(redactKeys(it.text != null ? it.text : it.behavior), 2000), draw: sanitizeDraw(it) }));
      const summary = clip(redactKeys(b.summary || ''), 500);
      // Tasarim prototipi plana dahildir: gonderilmezse (undefined) mevcut korunur, null ile kaldirilir.
      let prepared;
      try { prepared = preparePrototype(s, b.prototype); }
      catch (e) { return prototypeError(e); }
      const { protoSum, lockedRejected } = prepared;
      const protoHash = protoSum ? protoSum.hash : null;
      const protoChanged = protoHash !== (s.prototype?.hash || null);
      const hash = crypto.createHash('sha1').update(JSON.stringify(protoHash ? [summary, items, protoHash] : [summary, items])).digest('hex');
      const layerPlanHash = prepared.layerState || s.layerState
        ? crypto.createHash('sha1').update(JSON.stringify([summary, items])).digest('hex') : undefined;
      // Onizleme adresi karar degildir: revizyonu artirmaz, ayni plan tekrar gelse de islenir (Argon B1).
      let previewError;
      if (b.preview_url != null) {
        const pu = onizleme.allowedUrl(b.preview_url, server.address() && server.address().port);
        if (pu) { if (pu !== s.previewUrl) { if (previews[s.id]) previews[s.id].vp = {}; s.previewAuto = false; } s.previewUrl = pu; } else previewError = 'preview_url yalniz yerel adres olabilir (http://localhost:PORT), Tuval portu haric';
      }
      if (s.planSubmitted && !protoChanged && (s.planHash === hash || (layerPlanHash && s.layerPlanHash === layerPlanHash))) {
        if (s.previewUrl && !hasBefore(s)) schedulePreview(s.id, 'before', 0);
        save();
        return [200, { ok: true, duplicate: true, preview_error: previewError, rejected: s.status === 'rejected', revision: s.revision, phase: phase(s), hook_warning: hookWarning, lockedRejected, access: accessInfo(s.id) }];
      }
      let bumped = false;
      const bump = () => { if (!bumped) { s.revision++; s.status = 'pending'; bumped = true; } };
      // Prototip (gorunum) degistiyse onay yenilenir: kullanici bir gorunumu onaylamisti.
      if (protoChanged) {
        try { storePrototype(s, prepared); }
        catch (e) { return prototypeError(e); }
        if (!s.prototype && !s.approvedPrototype) { const st = protoServers.get(s.id); if (st) { try { st.server.close(); } catch {} protoServers.delete(s.id); } }
        if (s.planSubmitted) bump();
      }
      s.consecWaitTimeouts = 0; // yeni/degisen plan: Stop yedegi ve MCP esigi bastan sayar
      const conflicts = [];
      if (!s.planSubmitted) {
        s.planSubmitted = true; s.revision = 1; s.status = 'pending'; bumped = true;
      } else if (s.status === 'rejected') { s.revision++; s.status = 'pending'; bumped = true; }
      // Onayli plan sessizce degisemez: ozet ya da herhangi bir ogenin ajan onerisi degisirse revizyon artar
      // ve kullanici yeniden onaylar.
      if ((s.summary || '') !== summary) bump();
      s.summary = summary;
      s.planHash = hash;
      if (s.layerState) s.layerPlanHash = layerPlanHash;
      else delete s.layerPlanHash;
      const sent = new Set(items.map((it) => it.id));
      for (const d of decisionsOf(s.id)) {
        if (!sent.has(d.targetId) && d.origin !== 'user') { d.status = 'withdrawn'; d.updatedAt = new Date().toISOString(); bump(); }
      }
      for (const it of items) {
        let d = decisionsOf(s.id).find((x) => x.targetId === it.id);
        // Kullanicinin sildigi istek ajan karari olarak geri gelemez.
        if (!d && allDecisionsOf(s.id).some((x) => x.targetId === it.id && x.origin === 'user' && x.status === 'withdrawn')) continue;
        if (d && d.origin === 'user') { // ajan kullanici istegini plana aldi: yalniz dosya kapsami/cizim ipucu alinir
          // Ajan ipuclari (files dahil) her planda bastan alinir; eski files kalmaz. Kullanici secicisi korunur.
          const nd = Object.assign({}, it.draw, { selector: (d.draw && d.draw.selector) || it.draw.selector, user: true });
          if (nd.selector === undefined) delete nd.selector;
          // Kullanici durum secmediyse ajanin kendi state ipucu "kullanici degisikligi" sayilmaz (kalici decisions_changed dongusu olmasin).
          // agentSeenText'e dokunulmaz: metin ajana teslim edilene kadar "KULLANICI EKLEDI" kalir.
          if (d.state == null) d.agentSeenState = nd.state || null;
          if (JSON.stringify(nd) !== JSON.stringify(d.draw)) { d.draw = nd; d.updatedAt = new Date().toISOString(); bump(); }
          continue;
        }
        if (d) {
          const sameDraw = JSON.stringify(it.draw) === JSON.stringify(d.draw || {});
          if (it.text === d.proposedText && it.title === d.title && it.kind === d.kind && sameDraw) continue;
          d.title = it.title; d.kind = it.kind; d.draw = it.draw; d.updatedAt = new Date().toISOString();
          if (d.state == null) d.agentSeenState = it.draw.state || null; // kullanici durumu degistirmediyse ajanin yeni onerisi gecerli
          if (it.text !== d.proposedText) {
            if (d.text === d.proposedText) { // kullanici dokunmamis: ajanin yeni onerisi gecerli olur
              d.text = it.text; d.agentSeenText = it.text; d.version++; d.status = 'proposed';
            } else { // kullanici duzenlemis: kullanici degeri KORUNUR, ajan onerisi yanina yazilir
              d.agentCounter = it.text; conflicts.push(d.targetId);
            }
            d.proposedText = it.text;
          }
          bump();
          continue;
        }
        d = {
          id: `dec-${++model.decSeq}`, sessionId: s.id, projectId: s.projectId, targetId: it.id,
          kind: it.kind, title: it.title, text: it.text, proposedText: it.text, agentSeenText: it.text,
          draw: it.draw, agentSeenState: it.draw.state || null,
          version: 1, baseRevision: s.revision, status: 'proposed', createdAt: new Date().toISOString(),
        };
        model.decisions[d.id] = d;
        bump();
      }
      model.project.revision++;
      // Otomatik onay politikasi (yalniz UI'nin actigi, TTL'li, kotali, varsayilan KAPALI): yalniz ILK revizyon, kullanici
      // istegi/duzenlemesi yok, plan DUSUK riskli. Karar kullanici adina degil POLITIKA adina kaydedilir; kapi dar moda girer.
      if (s.prototype && protoChanged) s.prototype.revision = s.revision;
      // Tasarim turu istegi yeni planla karsilandi: arayuz onceki notlari "oldu mu?" listesi olarak gosterebilsin.
      if (bumped && s.revise) { s.lastRevise = Object.assign({}, s.revise, { answeredRevision: s.revision, toVersion: s.prototype ? s.prototype.hash : null }); s.revise = null; }
      addEvent(s.id, 'plan_submitted', { revision: s.revision, item_count: items.length, conflicts, prototype_pages: protoSum ? protoSum.pages.length : 0 }); // onay olayindan ONCE (olcum sirasi)
      const pol = model.policy;
      const risk = planRisk(decisionsOf(s.id));
      if (pol && pol.enabled && pol.expiresAt > Date.now() && pol.used < pol.budget && s.revision === 1 && s.approvedRevision == null &&
          s.status === 'pending' && risk.otomatikUygun && !s.prototype && !decisionsOf(s.id).some((d) => d.origin === 'user')) {
        s.approvedRevision = s.revision; s.status = 'approved'; s.auto = true; s.autoUntil = pol.expiresAt; s.approvedParts = null; pol.used++;
        for (const d of decisionsOf(s.id)) { d.status = 'approved'; d.approvedAt = new Date().toISOString(); }
        izTaban(s); // asenkron; kapi taban alinana dek bekler, bitince flush
        addEvent(s.id, 'decision_auto_approved', { revision: s.revision, actor: 'policy', policy_id: pol.id, rules_version: 1, plan_hash: hash, dosya: risk.dosyaSayisi, used: pol.used, budget: pol.budget });
      }
      s.tuvalActive = true;
      save();
      if (protoChanged) finishPrototype(s);
      flush(s.id);
      if (s.previewUrl && !hasBefore(s)) schedulePreview(s.id, 'before', 0);
      return [200, { ok: true, revision: s.revision, phase: phase(s), conflicts, lockedRejected, preview_error: previewError, hook_warning: hookWarning, access: accessInfo(s.id), decisions: decisionsOf(s.id).map((d) => ({ id: d.id, targetId: d.targetId, version: d.version })) }];
    },
    'POST /api/gate': (b, req, res) => {
      if (!ID_RE.test(b.session_id || '')) return [400, { error: 'session_id gecersiz' }];
      kancaGoruldu(b.session_id);
      const s = model.sessions[b.session_id];
      ajanEtiketle(s, b.agent);
      // Varsayilan pasif mod (on_demand): kullanici acikca Tuval istemediyse ajanin normal isine mudahale etme.
      if (!isSessionActive(s)) {
        return [200, { action: 'pass', code: 'passive', reason: 'Tuval pasif modda (cagri uzerine); islem serbest.', context: '', revision: s && s.revision }];
      }
      const waitMs = Math.max(0, Math.min(Number(b.wait_ms) || 0, maxWaitMs));
      const tool = clip(String(b.tool_name || ''), 40);
      const tuid = clip(String(b.tool_use_id || ''), 80);
      const summary = clip(redact(b.summary || ''), 240);
      const opSha = /^[a-f0-9]{16,64}$/.test(String(b.op_sha || '')) ? String(b.op_sha) : '';
      const file = b.file_path ? clip(redact(b.file_path), 300) : (Array.isArray(b.file_paths) ? clip(redact(b.file_paths.join(', ')), 300) : '');
      let r = evalGate(s, opSha);
      const cwdRaw = typeof b.cwd === 'string' ? b.cwd.slice(0, 400) : '';
      // Komut izin karari (dar/siki mod) TAM komutla verilir (Codex denetimi S9, bulgu 7). Hook komutu maskeleyip
      // 300 karakterde kirpar (sir servise gitmez); ozet tam komut degilse command_exact=false gelir ve komut
      // guvenli sayilmaz. Ozet de 300 karakteri asarsa isSafeTestCommand zaten reddeder (eskiden kirpip bakiyordu).
      const cmdRaw = b.command_exact === false ? null : (typeof b.command === 'string' ? b.command : '');
      const patchInfo = { total: b.file_paths_total, error: b.file_paths_error };
      if (s && cwdRaw && !s.cwdRaw) s.cwdRaw = cwdRaw;
      let scope = null;
      if (!r.hold && r.action === 'pass') {
        const nd = narrowDeny(s, tool, cmdRaw);
        if (nd) { if (r.deliver) markDelivered(s, { ...r, via: [tuid], staleOps: [] }); r = nd; }
      }
      if (!r.hold && r.action === 'pass') {
        scope = scopeCheck(s, tool, b.file_path, cwdRaw, b.file_paths, patchInfo);
        if (scope && scope.deny) {
          // Karar teslimi (varsa) yine islenir; yalniz bu yazma reddedilir.
          if (r.deliver) markDelivered(s, { ...r, via: [tuid], staleOps: [] });
          r = scope.deny;
        }
      }
      if (!r.hold) {
        if (r.action === 'pass' && s) { s.consecTimeouts = 0; notePass(s, tuid); }
        if (r.deliver) markDelivered(s, { ...r, via: [tuid], staleOps: FILE_TOOLS.includes(tool) ? [opSha] : [] });
        else if (r.code === 'open' && s.resumedRevision !== s.approvedRevision) {
          s.resumedRevision = s.approvedRevision;
          // Kararlar bekleme yanitiyla gittiyse ilk yazmaya degisen kararlar bir kez daha baglam olarak eklenir:
          // yanit ajana ulasmadan kaybolduysa bile kullanicinin degisikligi sessizce dusmez (H2).
          const ch = s.deliveredVia === 'wait' && s.lastDelivery && Array.isArray(s.lastDelivery.decisions) ? s.lastDelivery.decisions.filter((d) => d.changed) : [];
          if (ch.length) r = Object.assign({}, r, { context: 'TUVAL: Onayli plan revizyon ' + s.approvedRevision + ' - kullanicinin DEGISTIRDIGI kararlar (kod bunlara uymali):\n' + ch.map((d) => '- [' + d.id + '] ' + d.title + ': ' + d.text).join('\n') });
          addEvent(s.id, 'agent_resumed_after_delivery', { revision: s.revision, tool, ...tuKayit(tuid) });
          save();
        }
        addEvent(s ? s.id : b.session_id, 'gate_result', { tool, ...tuKayit(tuid), action: r.action, code: r.code, waited_ms: 0, summary, revision: s && s.approvedRevision, file: file || undefined, decisions: scope && scope.decisions ? scope.decisions : undefined });
        return [200, { action: r.action, code: r.code, reason: r.reason || '', context: r.context || '', revision: s && s.revision }];
      }
      // Retain prepared operation hashes even when the waiter times out or disconnects.
      s.preparedOps = s.preparedOps || {};
      if (opSha && FILE_TOOLS.includes(tool)) { s.preparedOps[opSha] = s.revision; save(); } // Bash/komut tekrar calisabilir (M3)
      const id = ++wseq;
      const w = { sid: s.id, res, tool, summary, tool_use_id: tuid, created: Date.now(), opSha, file, fileRaw: b.file_path, filePathsRaw: Array.isArray(b.file_paths) ? b.file_paths.slice(0, 61) : undefined, patchInfo, cwdRaw, cmdRaw };
      w.timer = setTimeout(() => {
        waiters.delete(id);
        s.consecTimeouts = (s.consecTimeouts || 0) + 1;
        addEvent(w.sid, 'gate_timeout', { tool, ...tuKayit(tuid), waited_ms: Date.now() - w.created, consecutive: s.consecTimeouts });
        save();
        const secs = Math.round((Date.now() - w.created) / 1000);
        const reason = s.consecTimeouts < 2
          ? `TUVAL: Kullanici ${secs} sn icinde onay vermedi; yazma YAPILMADI. Ayni islemi bir kez daha deneyebilirsin (kapi yeniden bekler).`
          : `TUVAL: Kullanici hala onay vermedi (${s.consecTimeouts}. zaman asimi); yazma YAPILMADI. Tekrar DENEME ve baska yoldan yazmaya calisma. Kullaniciya Tuval'da onay bekledigini tek cumleyle soyle ve turu bitir.`;
        respond(res, 200, { action: 'timeout', code: 'timeout', reason, context: '' });
      }, waitMs);
      waiters.set(id, w);
      res.on('close', () => { // hook sureci oldu / iptal edildi
        if (waiters.get(id) === w) { clearTimeout(w.timer); waiters.delete(id); addEvent(w.sid, 'gate_cancelled', { tool, ...tuKayit(tuid), waited_ms: Date.now() - w.created }); }
      });
      addEvent(w.sid, 'gate_held', { tool, ...tuKayit(tuid), summary });
      return null; // yanit sonra
    },
    // Onay bekleme: plan.js cagirir. Onay/ret gelene dek bekler; onayli kararlari dondurur ve teslim sayar.
    // Onay VERMEZ; yalniz kullanicinin Tuval'de verdigi karari ajana tasir.
    'POST /api/wait': (b, req, res) => {
      if (!ID_RE.test(b.session_id || '')) return [400, { error: 'session_id gecersiz' }];
      const s = model.sessions[b.session_id];
      if (!s || !s.planSubmitted) return [200, { status: 'no_plan' }];
      const r = evalGate(s);
      if (!r.hold) {
        if (res.destroyed) return null; // istemci gitti: teslim sayma
        if (s.status !== 'rejected' && s.deliveredRevision === s.approvedRevision && s.lastDelivery && s.lastDelivery.revision === s.approvedRevision) {
          addEvent(s.id, 'decision_redelivered', { revision: s.approvedRevision });
          return [200, Object.assign({}, s.lastDelivery, { redelivered: true })];
        }
        const payload = deliveryPayload(s);
        deliverViaWait(s, payload);
        return [200, payload];
      }
      const waitMs = Math.max(0, Math.min(Number(b.wait_ms) || 0, maxWaitMs));
      const id = ++pseq;
      const w = { sid: s.id, res, created: Date.now() };
      w.timer = setTimeout(() => {
        planWaiters.delete(id);
        s.consecWaitTimeouts = (s.consecWaitTimeouts || 0) + 1;
        addEvent(s.id, 'plan_wait_timeout', { waited_ms: Date.now() - w.created, consecutive: s.consecWaitTimeouts });
        save();
        respond(res, 200, { status: 'pending', revision: s.revision, consecutive: s.consecWaitTimeouts });
      }, waitMs);
      planWaiters.set(id, w);
      res.on('close', () => { if (planWaiters.get(id) === w) { clearTimeout(w.timer); planWaiters.delete(id); } });
      addEvent(s.id, 'plan_wait_started', { revision: s.revision });
      return null;
    },
    'POST /api/event': (b) => {
      if (!ID_RE.test(b.session_id || '') || !EVENT_TYPES.includes(b.type)) return [400, { error: 'gecersiz olay' }];
      const data = {};
      for (const k of ['tool', 'file', 'command', 'agent_id', 'agent_type', 'tool_use_id', 'message']) {
        if (b[k] != null) data[k] = clip(redact(b[k]), 300);
      }
      // tool_use_id kayitta maskeli kalir (S9 B9 karari); olaylari eslestirmek icin geri dondurulemez kisa ozet eklenir.
      if (b.tool_use_id != null) data.tool_ref = tuRef(b.tool_use_id);
      // Kanit alanlari: ozet maskelenmez (64 hex genel sir kalibina takiliyordu), bayt sayi kalir.
      if (typeof b.sha256 === 'string' && /^[a-f0-9]{64}$/.test(b.sha256)) data.sha256 = b.sha256;
      if (Number.isFinite(Number(b.bytes))) data.bytes = Number(b.bytes);
      const sEv = model.sessions[b.session_id];
      if (sEv && b.type === 'write_done') {
        if (sEv.previewUrl) schedulePreview(sEv.id, 'live', 1500);
        else ensureStaticPreview(sEv).then((u) => { if (u) schedulePreview(sEv.id, 'live', 1500); });
      }
      if (sEv && (b.type === 'write_done' || b.type === 'bash_done')) {
        const pr = sEv.passed && b.tool_use_id ? sEv.passed[String(b.tool_use_id)] : undefined;
        if (pr != null) { data.revision = pr; data.gated = true; } else data.gated = false; // kapidan gecmemis (muaf ya da kacak)
      }
      const sOl = ensureSession(b.session_id);
      if (b.type === 'pretool_seen') kancaGoruldu(b.session_id);
      const ev = addEvent(b.session_id, b.type, data);
      // "Bu oturumda yazildi" isareti modelde kalici: bellekteki olaylar (son 500/1000) tasinca kaybolmasin (ARCH-4).
      if (b.type === 'write_done') { sOl.yazildi = true; sOl.sonYazmaSeq = ev.seq; }
      save();
      if (b.type === 'bash_done' || b.type === 'stop') izKontrol(b.session_id, { tool_use_id: data.tool_use_id, tool_ref: data.tool_ref, command: data.command });
      return [200, { ok: true, seq: ev.seq }];
    },
  };

  // --- Canli onizleme durumu (bellekte; PNG diske yazilmaz) ---
  const previews = Object.create(null); // sid -> { before, live, busy, error, timer, again }
  const staticServers = new Map(); // sid -> { server, url, root, key }
  function findStaticRoot(s) {
    if (!s || !s.cwdRaw) return null;
    for (const rel of ['index.html', 'public/index.html', 'dist/index.html']) {
      const full = path.join(s.cwdRaw, rel);
      try { if (fs.statSync(full).isFile()) return path.dirname(full); } catch { /* yok */ }
    }
    return null;
  }
  let closed = false; // close() sonrasi suren yakalama dongusu yeni sunucu acmasin (acik dinleyici sureci canli tutar)
  const closeSrv = (srv) => { try { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); } catch { /* zaten kapali */ } };
  const staticPending = new Map(); // sid -> Promise: eszamanli cagrilar ikinci sunucu acmasin
  function ensureStaticPreview(s) {
    if (staticPending.has(s.id)) return staticPending.get(s.id);
    const p = ensureStaticPreviewOnce(s).finally(() => staticPending.delete(s.id));
    staticPending.set(s.id, p);
    return p;
  }
  function ensureStaticPreviewOnce(s) {
    const root = findStaticRoot(s);
    if (!root || closed) return Promise.resolve(null);
    const cur = staticServers.get(s.id);
    if (cur && cur.root === root) {
      if (!s.previewUrl || s.previewAuto) { s.previewUrl = cur.url; s.previewAuto = true; save(); }
      return Promise.resolve(cur.url);
    }
    const staleUrl = cur ? cur.url : null;
    if (cur) { try { cur.server.close(); } catch {} staticServers.delete(s.id); }
    return new Promise((ok) => {
      const key = crypto.randomBytes(32).toString('hex'); // oturuma ve bu sunucu omrune ozel
      const srv = http.createServer(createStaticHandler({ root, key, getPort: () => (srv.address() || {}).port }));
      onizleme.listenBrowserSafe(srv).catch(() => ok(null)).then((p) => {
        if (!p) return;
        if (closed) { closeSrv(srv); ok(null); return; }
        const addr = srv.address();
        const urlStr = 'http://127.0.0.1:' + addr.port + '/';
        staticServers.set(s.id, { server: srv, url: urlStr, root, key });
        // Kok degisip sunucu yeni porta tasindiysa eski (kapali) statik adresi de guncelle.
        // Diskten geri yuklenen otomatik adres de (Tuval yeniden basladiysa eski port) guncellenir.
        if (!s.previewUrl || s.previewAuto || (staleUrl && s.previewUrl === staleUrl)) { s.previewUrl = urlStr; s.previewAuto = true; save(); }
        ok(urlStr);
      });
    });
  }
  const hasCustomCapture = Boolean(o.previewCapture);
  const doCapture = o.previewCapture || onizleme.capture;
  let runtimeNoBrowser = false;
  let cachedBrowser = null;
  let cachedBrowserAt = 0;
  function browserInfo() {
    if (hasCustomCapture) {
      return { available: !runtimeNoBrowser, mode: runtimeNoBrowser ? 'draft' : 'visual', reasonCode: runtimeNoBrowser ? 'no_browser' : null };
    }
    const now = Date.now();
    if (!cachedBrowser || now - cachedBrowserAt > 5000) {
      const st = tarayici.browserStatus(o.browserOpts);
      cachedBrowser = { available: st.available, mode: st.mode, reasonCode: st.reasonCode };
      cachedBrowserAt = now;
    }
    if (runtimeNoBrowser) return { available: false, mode: 'draft', reasonCode: cachedBrowser.reasonCode || 'no_browser' };
    return cachedBrowser;
  }
  const vpOf = (s) => cihaz.validateViewport(s.previewViewport) || cihaz.validateViewport(cihaz.DEFAULT_VIEWPORT);
  const slotOf = (sid, key) => { const pv = previews[sid]; return pv && pv.vp && pv.vp[key] ? pv.vp[key] : {}; };
  const hasBefore = (s) => Boolean(slotOf(s.id, vpOf(s).key).before);
  // Bu oturumda uygulamaya HIC yazildi mi? Yazildiysa yeni bir boyut icin "once" goruntusu uretilemez:
  // yeni plan revizyonu gelse bile uygulama artik degismistir (denetim: son plandan saymak "once"yu kirletiyordu).
  function writtenInSession(sid) {
    if (model.sessions[sid] && model.sessions[sid].yazildi) return true;
    return events.some((e) => e.session_id === sid && e.type === 'write_done');
  }
  const shotMeta = (x) => (x ? {
    at: x.at, width: x.width, height: x.height, title: x.title, boxes: x.boxes,
    ...(x.pixelWidth ? { pixelWidth: x.pixelWidth } : {}),
    ...(x.pixelHeight ? { pixelHeight: x.pixelHeight } : {}),
    ...(x.dpr ? { dpr: x.dpr } : {}),
    ...(x.styles ? { styles: x.styles } : {}),
  } : null);
  function previewView(s) {
    const pv = previews[s.id] || {};
    const vp = vpOf(s); const slot = slotOf(s.id, vp.key);
    const meta = (x) => (x ? { ...shotMeta(x), url: x.url } : null);
    return { url: s.previewUrl || null, busy: Boolean(pv.busy), error: pv.error || null, errorCode: pv.errorCode || null, before: meta(slot.before), live: meta(slot.live),
      viewport: { width: vp.width, height: vp.height, key: vp.key }, presets: cihaz.PRESETS.map((x) => ({ ...x, key: cihaz.viewportKey(x) })),
      viewports: Object.keys(pv.vp || {}).filter((k) => pv.vp[k].before || pv.vp[k].live), beforeMissing: Boolean(slot.live && !slot.before) };
  }
  function schedulePreview(sid, kind, delay) {
    if (closed) return;
    const pv = previews[sid] = previews[sid] || {};
    if (!pv.vp) pv.vp = {};
    clearTimeout(pv.timer);
    pv.timer = setTimeout(() => { runPreview(sid, kind); }, delay);
    if (pv.timer.unref) pv.timer.unref();
  }
  async function runPreview(sid, kind) {
    const s = model.sessions[sid]; const pv = previews[sid];
    if (!s || !s.previewUrl || !pv) return;
    if (pv.busy) { pv.again = kind; return; }
    pv.busy = true; pv.error = null; pv.errorCode = null;
    if (!pv.vp) pv.vp = {};
    const vp = vpOf(s);
    const selectors = {};
    for (const d of decisionsOf(sid)) if (d.draw && d.draw.selector) selectors[d.targetId] = d.draw.selector;
    try {
      // Onceki surumden kalan oturum: otomatik/elle bilgisi yok. Adres statik sunucu bicimindeyse ve
      // eski port OLUYSE otomatik adresi yeniden uret; canli bir uygulama yanit veriyorsa elle sayilir
      // (Vite gibi kokunde index.html olan projelerde elle verilen adres ezilmesin).
      const urlAtStart = s.previewUrl;
      if (s.previewAuto === undefined && !staticServers.has(sid) && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(s.previewUrl) && findStaticRoot(s)) {
        // "Olu" yalniz baglanti REDDI (port bos) demektir; yavas yanit/zaman asimi canli sayilir (Vite ilk derleme).
        const alive = await new Promise((done) => {
          const sock = net.connect({ host: '127.0.0.1', port: Number(new URL(s.previewUrl).port) });
          const fin = (v) => { sock.destroy(); done(v); };
          sock.setTimeout(1500, () => fin(true));
          sock.once('connect', () => fin(true));
          sock.once('error', (err) => fin(!(err && err.code === 'ECONNREFUSED')));
        });
        // Kontrol beklerken kullanici adresi degistirdiyse (Codex denetimi) hicbir sey ezilmez.
        if (s.previewUrl === urlAtStart && s.previewAuto === undefined) {
          if (alive) s.previewAuto = false;
          else { s.previewAuto = true; await ensureStaticPreview(s); }
        }
      }
      if (staticPending.has(sid)) await staticPending.get(sid); // statik sunucu acilirken eski adrese gitme
      const capUrl = s.previewUrl;
      const r = await doCapture({ url: capUrl, selectors, auth: staticAuth(capUrl, staticServers.get(sid)), blockPorts: [server.address().port], width: vp.width, height: vp.height });
      // Yakalama surerken onizleme kaynagi degistiyse (yeni adres/plan) eski kaynagin goruntusu yeni haritaya yazilmaz.
      if (s.previewUrl !== capUrl) return;
      if (r && typeof r.url === 'string') r.url = capUrl; // anahtar goruntu meta verisine/API'ye sizmasin
      const shot = Object.assign({}, r, { at: new Date().toISOString() });
      const slot = pv.vp[vp.key] = pv.vp[vp.key] || {};
      let saved = 'live';
      if (!slot.before && !writtenInSession(sid)) { slot.before = shot; saved = 'before'; } // uygulama degismediyse bu boyutta once = simdiki
      slot.live = shot;
      runtimeNoBrowser = false;
      addEvent(sid, 'preview_captured', { kind: saved, revision: s.revision, viewport: vp.key, boxes: Object.keys(r.boxes || {}).length });
    } catch (e) {
      pv.error = clip(redact(e && e.message), 200);
      pv.errorCode = e && e.code === 'NO_BROWSER' ? 'NO_BROWSER' : null;
      if (pv.errorCode === 'NO_BROWSER') runtimeNoBrowser = true;
    } finally {
      pv.busy = false;
      if (pv.again) { const k = pv.again; pv.again = null; schedulePreview(sid, k, 0); }
    }
  }

  // --- Tasarim prototipi goruntuleri (bellekte; PNG diske yazilmaz) ---
  // Surumler: s.prototype (guncel), s.protoHistory (onceki, en cok 8), s.approvedPrototype (onaylanan; sadakat icin).
  // protoShots[sid] = { dkey, busy, error, used, want: Set('<ozet>|WxH'), shots: { '<ozet>|WxH': { pageId: shot } } }
  // Sadakat (gercek uygulama) goruntuleri ayni kuyrukta: '<app>|<onayli ozet>|WxH|<yazma sirasi>'.
  const protoShots = Object.create(null);
  const protoServers = new Map(); // sid -> { server, url, key, root }
  const PROTO_HISTORY = 8;
  function ensureProtoServer(s) {
    const root = prototip.dirFor(dir, s.id);
    const cur = protoServers.get(s.id);
    if (cur && cur.root === root) return Promise.resolve(cur);
    if (closed) return Promise.reject(new Error('Tuval kapaniyor'));
    return new Promise((ok, fail) => {
      const key = crypto.randomBytes(32).toString('hex');
      const srv = http.createServer(createStaticHandler({
        root, key, getPort: () => (srv.address() || {}).port, headers: { 'content-security-policy': prototip.CSP },
        privateFile: prototip.LAYER_STATE_FILE,
      }));
      onizleme.listenBrowserSafe(srv).then(() => {
        if (closed) { closeSrv(srv); fail(new Error('Tuval kapaniyor')); return; }
        const st = { server: srv, url: 'http://127.0.0.1:' + srv.address().port + '/', key, root };
        protoServers.set(s.id, st); ok(st);
      }, fail);
    });
  }
  // Bilinen surumler (gecmis + guncel + onaylanan), yeniden eskiye degil kronolojik.
  function protoVersions(s) {
    const out = []; const seen = new Set();
    for (const v of [...(s.protoHistory || []), s.approvedPrototype, s.prototype]) {
      if (!v || seen.has(v.hash)) continue; seen.add(v.hash); out.push(v);
    }
    return out;
  }
  function findVersion(s, hash) {
    if (!hash || (s.layerState && hash === s.prototype.hash)) return s.prototype || null;
    return protoVersions(s).find((v) => v.hash === hash) || null;
  }
  // Kutulari belirleyen karar kimlikleri degisirse tum tasarim goruntuleri yeniden cizilir (eski kutu kalmaz).
  const decKey = (s) => crypto.createHash('sha1').update(decisionsOf(s.id).map((d) => d.targetId).sort().join('\n')).digest('hex').slice(0, 16);
  const lastWriteSeq = (sid) => {
    const kalici = (model.sessions[sid] && model.sessions[sid].sonYazmaSeq) || 0;
    for (let i = events.length - 1; i >= 0; i--) if (events[i].session_id === sid && events[i].type === 'write_done') return Math.max(events[i].seq, kalici);
    return kalici;
  };
  function psOf(s) {
    let ps = protoShots[s.id];
    const dk = decKey(s);
    if (!ps || ps.dkey !== dk) ps = protoShots[s.id] = { dkey: dk, busy: false, error: null, want: new Set(), wantPages: new Map(), shots: {} };
    if (!ps.wantPages) ps.wantPages = new Map();
    ps.used = Date.now();
    const idle = Object.keys(protoShots).filter((k) => k !== s.id && !protoShots[k].busy).sort((a, b) => protoShots[a].used - protoShots[b].used);
    while (Object.keys(protoShots).length > PROTO_KEEP && idle.length) {
      const old = idle.shift(); delete protoShots[old];
      const st = protoServers.get(old); if (st) { try { st.server.close(); } catch {} protoServers.delete(old); }
    }
    return ps;
  }
  function protoView(s, vp, ver, dpr = 1, reqPageIds = null) {
    const ps = protoShots[s.id] || { shots: {} };
    const vpTag = dpr === 2 ? vp.key + '@2x' : vp.key;
    const jobKey = ver.hash + '|' + vpTag;
    const slot = ps.dkey === decKey(s) ? (ps.shots[jobKey] || {}) : {};
    const targetIds = Array.isArray(reqPageIds) && reqPageIds.length ? reqPageIds : ver.pages.map((pg) => pg.id);
    const hasMissingTarget = targetIds.some((id) => !slot[id]);
    const busy = Boolean(ps.busy && hasMissingTarget);
    return { hash: ver.hash, revision: ver.revision || null, current: Boolean(s.prototype && ver.hash === s.prototype.hash),
      approved: Boolean(s.approvedPrototype && ver.hash === s.approvedPrototype.hash),
      busy, error: ps.error || null, errorCode: ps.errorCode || null,
      dpr,
      ...layerView(ver.layerState),
      runtimeLockWarnings: ver.pages.flatMap(({ id }) =>
        (slot[id]?.lockOverrides || []).map((warning) => ({ ...warning, page: id }))),
      viewport: { width: vp.width, height: vp.height, key: vp.key }, presets: cihaz.PRESETS.map((x) => ({ ...x, key: cihaz.viewportKey(x) })),
      versions: protoVersions(s).map((v) => ({ hash: v.hash, revision: v.revision || null, at: v.at, current: Boolean(s.prototype && v.hash === s.prototype.hash), approved: Boolean(s.approvedPrototype && v.hash === s.approvedPrototype.hash) })),
      pages: ver.pages.map((pg) => ({
        id: pg.id, title: pg.title, path: pg.path || null, shot: shotMeta(slot[pg.id]),
        ...(pg.group !== undefined ? { group: pg.group } : {}),
        ...(pg.device !== undefined ? { device: pg.device } : {}),
        ...(pg.variantOf !== undefined ? { variantOf: pg.variantOf } : {}),
        ...(pg.stateLabel !== undefined ? { stateLabel: pg.stateLabel } : {}),
      })) };
  }
  // Uygulama sayfasi adresi: sayfanin path'i (yoksa ilk sayfa icin onizleme adresi), onizleme kokeniyle sinirli.
  // base: isin kuruldugu andaki onizleme adresi (kuyrukta beklerken adres degisirse is atilir, karismaz).
  function appUrlFor(s, pg, index, base = s.previewUrl) {
    if (!base) return null;
    let u;
    try { u = pg.path ? new URL(pg.path, base) : (index === 0 ? new URL(base) : null); } catch { return null; }
    if (!u || u.origin !== new URL(base).origin) return null;
    return u.href;
  }
  function appAuth(s, url) {
    const st = staticServers.get(s.id);
    if (!st || new URL(url).origin !== new URL(st.url).origin) return null;
    return { origin: new URL(st.url).origin, header: onizleme.PREVIEW_KEY_HEADER, key: st.key };
  }
  const PROTO_MAX_SESSION_BYTES = 64 * 1024 * 1024;
  const PROTO_MAX_TOTAL_BYTES = 192 * 1024 * 1024;
  function evictProtoMemory(activeSid, activeJob, protectedPages) {
    const entries = [];
    let totalBytes = 0;
    const sessionBytes = new Map();
    for (const [sid, ps] of Object.entries(protoShots)) {
      if (!ps || !ps.shots) continue;
      for (const [job, slot] of Object.entries(ps.shots)) {
        if (!slot || typeof slot !== 'object') continue;
        for (const [pgId, sh] of Object.entries(slot)) {
          if (!sh || !Buffer.isBuffer(sh.png)) continue;
          const bytes = sh.png.length;
          totalBytes += bytes;
          sessionBytes.set(sid, (sessionBytes.get(sid) || 0) + bytes);
          const isProtected = sid === activeSid && job === activeJob && protectedPages && protectedPages.has(pgId);
          if (!isProtected) entries.push({ sid, job, pgId, bytes, usedAt: sh.usedAt || 0 });
        }
      }
    }
    if (totalBytes <= PROTO_MAX_TOTAL_BYTES && (sessionBytes.get(activeSid) || 0) <= PROTO_MAX_SESSION_BYTES) return;
    entries.sort((a, b) => a.usedAt - b.usedAt);
    for (const e of entries) {
      const sBytes = sessionBytes.get(e.sid) || 0;
      const needTotal = totalBytes > PROTO_MAX_TOTAL_BYTES;
      const needSession = e.sid === activeSid && sBytes > PROTO_MAX_SESSION_BYTES;
      if (!needTotal && !needSession) continue;
      const slot = protoShots[e.sid]?.shots?.[e.job];
      if (slot && slot[e.pgId]) {
        delete slot[e.pgId];
        totalBytes -= e.bytes;
        sessionBytes.set(e.sid, sBytes - e.bytes);
      }
      if (totalBytes <= PROTO_MAX_TOTAL_BYTES && (sessionBytes.get(activeSid) || 0) <= PROTO_MAX_SESSION_BYTES) break;
    }
  }
  // Istenen surum x boyut (ya da uygulama) icin eksik sayfalari sirayla ceker. Tarayici tek; ayni anda tek yakalama.
  async function runProto(sid) {
    const s = model.sessions[sid]; const ps = protoShots[sid];
    if (!s || !ps || ps.busy) return;
    ps.busy = true; ps.error = null; ps.errorCode = null;
    let currentJob = null;
    try {
      while (ps.want.size && !closed) {
        const job = ps.want.values().next().value;
        currentJob = job;
        const parts = job.split('|');
        const isApp = parts[0] === 'app';
        const hash = isApp ? parts[1] : parts[0];
        const rawVp = isApp ? parts[2] : parts[1];
        const dpr = rawVp && rawVp.endsWith('@2x') ? 2 : 1;
        const vp = cihaz.parseKey(rawVp ? rawVp.replace(/@2x$/, '') : '');
        if (!vp) { ps.want.delete(job); ps.wantPages.delete(job); continue; }
        const ver = isApp ? (s.approvedPrototype && s.approvedPrototype.hash === hash ? s.approvedPrototype : null) : findVersion(s, hash);
        if (!ver) { ps.want.delete(job); ps.wantPages.delete(job); continue; }
        const appBase = isApp ? parts.slice(4).join('|') : null;
        if (isApp && appBase !== (s.previewUrl || '')) { delete ps.shots[job]; ps.want.delete(job); ps.wantPages.delete(job); continue; } // adres degisti: eski is
        const dk = ps.dkey;
        const selectors = {};
        for (const d of decisionsOf(sid)) selectors[d.targetId] = '[data-tuval="' + d.targetId + '"]';
        const slot = ps.shots[job] = ps.shots[job] || {};
        const activeCss = ver.layerState?.layers.filter((l) => l.enabled !== false && l.hasCss) || [];
        const checkLayerLocks = activeCss.some((l) => l.locked) && activeCss.some((l) => !l.locked);
        let st = null;
        if (!isApp) { st = await ensureProtoServer(s); prototip.migrateFlat(dir, sid, ver.hash); }
        let capturedCount = 0;
        // Ayni turda bir sayfa en fazla bir kez yakalanir (eviction <-> yakalama dongusu imkansiz).
        const attempted = new Set();
        while (!closed) {
          const reqList = ps.wantPages.get(job);
          const candidatePages = Array.isArray(reqList) && reqList.length
            ? reqList.map((id) => ver.pages.find((p) => p.id === id)).filter(Boolean)
            : ver.pages;
          const pg = candidatePages.find((p) => !slot[p.id] && !attempted.has(p.id));
          if (!pg) { ps.want.delete(job); ps.wantPages.delete(job); break; }
          attempted.add(pg.id);
          const i = ver.pages.findIndex((p) => p.id === pg.id);
          let r;
          if (isApp) {
            const url = appUrlFor(s, pg, i, appBase);
            if (!url) { slot[pg.id] = { none: true }; continue; }
            // Tek sayfanin hatasi (or. 404: ajan o sayfayi yazmadi) diger sayfalarin karsilastirmasini durdurmaz.
            try { r = await doCapture({ url, selectors: {}, auth: appAuth(s, url), blockPorts: [server.address().port], width: vp.width, height: vp.height, dpr }); }
            catch (e) { if (protoShots[sid] !== ps) return; slot[pg.id] = { none: true, error: clip(redact(e && e.message), 160) }; continue; }
            if (r && typeof r.url === 'string') r.url = url;
          } else {
            if (!findVersion(s, hash)) { ps.want.delete(job); ps.wantPages.delete(job); break; }
            const url = st.url + ver.hash + '/' + pg.id + '.html';
            try { r = await doCapture({ url, selectors, auth: { origin: new URL(st.url).origin, header: onizleme.PREVIEW_KEY_HEADER, key: st.key }, blockPorts: [server.address().port], width: vp.width, height: vp.height, dpr, ...(checkLayerLocks ? { checkLayerLocks } : {}) }); }
            catch (e) { if (!findVersion(s, hash)) { ps.want.delete(job); ps.wantPages.delete(job); break; } throw e; }
          }
          if (closed || protoShots[sid] !== ps || ps.dkey !== dk) return; // kapandi ya da yakalarken kararlar degisti
          if (isApp && appBase !== (s.previewUrl || '')) { ps.want.delete(job); ps.wantPages.delete(job); break; } // yakalarken onizleme adresi degisti
          slot[pg.id] = { png: r.png, boxes: r.boxes || {}, elements: Array.isArray(r.elements) ? r.elements : [],
            width: r.width, height: r.height, pixelWidth: r.pixelWidth, pixelHeight: r.pixelHeight, dpr: r.dpr || dpr,
            title: r.title, styles: r.styles, lockOverrides: r.lockOverrides, at: new Date().toISOString(), usedAt: Date.now() };
          capturedCount++;
          evictProtoMemory(sid, job, attempted);
          // Kuyrukta yeni oncelikli bir is eklendiyse ona gec (or. kullanici zoom/cihaz degistirdi).
          const headJob = ps.want.values().next().value;
          if (headJob && headJob !== job) break;
        }
        runtimeNoBrowser = false;
        if (capturedCount > 0) {
          addEvent(sid, isApp ? 'fidelity_captured' : 'prototype_captured', { viewport: vp.key, pages: capturedCount, revision: s.revision, version: ver.hash.slice(0, 12) });
        }
        currentJob = null;
      }
    } catch (e) {
      // Hata alan zehirli isi kuyruktan cikar ki sonraki istekler takilmasin.
      if (currentJob) { ps.want.delete(currentJob); ps.wantPages.delete(currentJob); }
      ps.error = clip(redact(e && e.message), 200);
      ps.errorCode = e && e.code === 'NO_BROWSER' ? 'NO_BROWSER' : null;
      if (ps.errorCode === 'NO_BROWSER') runtimeNoBrowser = true;
    } finally {
      ps.busy = false;
      if (ps.want.size && !ps.error && !closed) setImmediate(() => runProto(sid));
    }
  }
  const PROTO_KEEP = 6; // goruntuleri bellekte tutulan en son oturum sayisi (her biri sayfa x boyut tam boy PNG)
  // Hata varsa kendiliginden yeniden denenmez (arayuz hatayi gorebilsin, her sorgu yeni tarayici acmasin); retry ile denenir.
  const PROTO_JOBS = 12; // oturum basina bellekte tutulan surum x boyut goruntu kumesi
  function want(s, job, pages, retry, pageIds = null) {
    if (closed) return;
    const ps = psOf(s);
    if (ps.error && !retry) return;
    if (job.startsWith('app|')) {
      // Uygulama goruntusu son yazmaya baglidir: ayni surum x boyut icin eski yazma nesillerini kuyruktan ve bellekten at.
      const pre = job.split('|').slice(0, 3).join('|') + '|';
      for (const k of [...ps.want]) if (k !== job && k.startsWith(pre)) { ps.want.delete(k); ps.wantPages.delete(k); }
      for (const k of Object.keys(ps.shots)) if (k !== job && k.startsWith(pre)) delete ps.shots[k];
    }
    const keys = Object.keys(ps.shots); // ekleme sirasi = yaslilik
    for (let i = 0; keys.length - i > PROTO_JOBS; i++) if (keys[i] !== job && !ps.want.has(keys[i])) delete ps.shots[keys[i]];
    const slot = ps.shots[job] || {};
    const targetIds = Array.isArray(pageIds) && pageIds.length ? pageIds : pages.map((pg) => pg.id);
    const missing = targetIds.filter((id) => !slot[id]);
    if (missing.length) {
      // Yeni istenen gorunur sayfalar kuyrugun basina alinsin; onceki bekleyen sayfalar arkada korunur.
      const prev = ps.wantPages.get(job);
      const merged = Array.isArray(prev) && prev.length
        ? [...new Set([...targetIds, ...prev.filter((id) => !slot[id])])]
        : targetIds;
      ps.wantPages.set(job, merged);
      const rest = [...ps.want].filter((k) => k !== job);
      ps.want = new Set([job, ...rest]);
      if (!ps.busy) { ps.error = null; void runProto(s.id); }
    }
  }
  function prototypeError(e) {
    if (e.code === 'LAYER_INVALID') return [400, { error: e.message }];
    if (e.code === 'LOCKED_TARGET_MISSING') return [e.status, { error: e.message, code: e.code, missing: e.missing }];
    return [500, { error: 'prototip kaydedilemedi: ' + clip(redact(e.message), 120) }];
  }
  function prepareLayered(base, layers) {
    const error = prototip.validate({ ...base, layers });
    if (error) throw Object.assign(new Error(error), { code: 'LAYER_INVALID' });
    const composed = prototip.composePrototype(base, layers);
    const layerState = {
      baseHash: prototip.summarize(base).hash,
      layers: layers.map((l) => ({
        id: l.id, label: l.label, description: l.description || '', enabled: l.enabled, locked: l.locked,
        sourceRevision: l.sourceRevision, hasCss: Boolean(l.css?.trim()), patchCount: l.patches?.length || 0,
        targets: [...new Set((l.patches || []).map((p) => p.target))], requires: l.requires || [],
      })),
      ...composed.analysis,
    };
    return { protoBody: composed, protoSum: composed.summary, base, layers, layerState };
  }
  function preparePrototype(s, input) {
    if (input === undefined) return { protoSum: s.prototype || null };
    const previous = s.layerState ? prototip.loadLayerState(dir, s.id, s.prototype.hash) : null;
    const prior = previous?.layers || [];
    const locks = prior.filter((l) => l.locked);
    if (!input?.layers && !locks.length) {
      const protoBody = input ? { pages: input.pages, css: input.css } : null;
      return { protoBody, protoSum: protoBody ? prototip.summarize(protoBody) : null };
    }
    const base = input ? {
      pages: input.pages.map(({ id, title, html, path, variantOf, stateLabel }) => ({ id, title, html, path, variantOf, stateLabel })),
      css: input.css || '',
    } : previous.base;
    const activeLocks = locks.filter((l) => l.enabled !== false);
    if (input && (!input.layers || input.resetBase === true) && activeLocks.length) {
      const missing = prototip.missingLockedTargets(base.pages, activeLocks, [...activeLocks, ...(input.layers || [])]);
      if (missing.length) {
        const details = missing.map(({ label, target, page }) => '“' + label + '” (' + page + ' · ' + target + ')');
        throw Object.assign(new Error('Kilitli katman hedefi yeni tabanda yok: ' + details.join(', ')), {
          code: 'LOCKED_TARGET_MISSING', status: 409, missing,
        });
      }
    }
    if (!input?.layers) return prepareLayered(base, locks);

    const byId = new Map(prior.map((l) => [l.id, l]));
    const layers = input.resetBase === true ? new Map(locks.map((l) => [l.id, l])) : new Map(byId);
    const lockedRejected = [];
    for (const l of input.layers) {
      const old = byId.get(l.id);
      const layer = {
        id: l.id, label: redactKeys(l.label.trim()), description: l.description != null ? redactKeys(l.description) : undefined,
        enabled: l.enabled ?? old?.enabled ?? true, locked: old ? old.locked : false,
        sourceRevision: l.sourceRevision ?? old?.sourceRevision ?? Math.max(1, s.revision),
        noteId: l.noteId, requires: l.requires ? [...new Set(l.requires)] : undefined,
        css: l.css, patches: l.patches?.map(({ target, page, op, html, className }) =>
          ({ target, page, op, ...(op === 'addClass' || op === 'removeClass' ? { className } : { html }) })),
      };
      if (old?.locked) {
        if (JSON.stringify(layer) !== JSON.stringify(old)) lockedRejected.push(l.id);
        continue;
      }
      // Preserve the user's enabled setting when the agent revises an existing layer.
      if (old) { layer.enabled = old.enabled; layer.locked = old.locked; }
      layers.set(l.id, layer);
    }
    return {
      ...prepareLayered(previous && input.resetBase !== true ? previous.base : base, [...layers.values()]),
      lockedRejected: lockedRejected.length ? lockedRejected : undefined,
    };
  }
  // The composition and its source must be written before the model references the new version.
  function storePrototype(s, { protoBody, protoSum, base, layers, layerState }, opts = {}) {
    if (protoSum) prototip.materialize(dir, s.id, protoBody, protoSum.hash);
    if (layerState) prototip.saveLayerState(dir, s.id, base, layers, protoSum.hash, s.layerState ? s.prototype.hash : undefined);
    if (s.prototype && !(opts.fromLayerAction && s.prototype.fromLayerAction)) {
      const history = (s.protoHistory || []).filter((v) => v.hash !== s.prototype.hash &&
        (!(layerState || s.layerState) || v.hash !== protoSum?.hash));
      s.protoHistory = [...history, s.prototype].slice(-PROTO_HISTORY);
    }
    s.prototype = protoSum ? { at: new Date().toISOString(), ...protoSum, ...(layerState ? { layerState } : {}), ...(opts.fromLayerAction ? { fromLayerAction: true } : {}) } : null;
    if (layerState) s.layerState = layerState;
    else delete s.layerState;
  }
  function finishPrototype(s) {
    const keep = new Set(protoVersions(s).map((v) => v.hash));
    try { prototip.prune(dir, s.id, keep); } catch { /* temizlik istege bagli */ }
    if (!s.layerState) {
      try { prototip.clearLayerState(dir, s.id); } catch { /* no longer referenced by the model */ }
    }
  }
  function updateLayers(s, body) {
    const { action, id, order, enabled, locked } = body;
    if (body.expectedRevision !== undefined && body.expectedRevision !== s.revision) {
      return [409, { error: 'stale', message: 'Revizyon değişti, yenileyin.', revision: s.revision }];
    }
    const { base, layers } = prototip.loadLayerState(dir, s.id, s.prototype.hash);
    const byId = new Map(layers.map((l) => [l.id, l]));
    let next;
    if (action === 'reorder') {
      if (!Array.isArray(order) || order.length !== layers.length || new Set(order).size !== layers.length || order.some((key) => !byId.has(key))) {
        return [400, { error: 'order tüm katman kimliklerini birer kez içermeli.' }];
      }
      next = order.map((key) => byId.get(key));
    } else if (action === 'reset') {
      next = layers.map((l) => ({ ...l, enabled: l.locked ? l.enabled : false }));
    } else if (['toggle', 'lock', 'remove'].includes(action)) {
      const layer = byId.get(id);
      if (!layer) return [404, { error: 'Katman bulunamadı.' }];
      if (action === 'toggle' && typeof enabled !== 'boolean') return [400, { error: 'enabled boolean olmalı.' }];
      if (action === 'lock' && typeof locked !== 'boolean') return [400, { error: 'locked boolean olmalı.' }];
      if (layer.locked && (action === 'remove' || (action === 'toggle' && !enabled))) {
        return [409, { error: action === 'remove' ? 'Kilitli katman silinemez; önce kilidi aç.' : 'Kilitli katman kapatılamaz; önce kilidi aç.' }];
      }
      next = action === 'remove' ? layers.filter((l) => l.id !== id) : layers.map((l) =>
        l.id !== id ? l : { ...l, ...(action === 'toggle' ? { enabled } : { locked }) });
    } else return [400, { error: 'Katman işlemi geçersiz.' }];

    const response = () => ({ ...layerView(s.layerState), revision: s.revision,
      prototype: { hash: s.prototype.hash, at: s.prototype.at, revision: s.prototype.revision, pages: s.prototype.pages } });
    const prepared = prepareLayered(base, next);
    if (prepared.protoSum.hash === s.prototype.hash) return [200, response()];
    const previous = { ...s };
    const projectRevision = model.project.revision;
    storePrototype(s, prepared, { fromLayerAction: true });
    try {
      s.revision++;
      s.prototype.revision = s.revision;
      s.auto = false;
      if (s.revise) s.revise = { ...s.revise, revision: s.revision };
      else s.status = 'pending';
      model.project.revision++;
      addEvent(s.id, 'layer_updated', { revision: s.revision, action, id: byId.has(id) ? id : undefined, hash: s.prototype.hash });
      save();
    } catch (e) {
      Object.assign(s, previous);
      model.project.revision = projectRevision;
      throw e;
    }
    finishPrototype(s);
    const vp = vpOf(s);
    want(s, s.prototype.hash + '|' + vp.key, s.prototype.pages, true);
    return [200, response()];
  }
  // Onaylanan tasarim ile gercek uygulamanin karsilastirmasi: tasarimda olup uygulamada bulunmayan metinler.
  const missingTexts = prototip.missingTexts;

  // Onay yaniti git tabani alininca doner (arayuz gercek fazi gorsun); bu sirada olay dongusu serbesttir.
  function izSonra(s, izP, res, govde) {
    if (!izP || !izTabanBekliyor(s)) return [200, govde()];
    izP.then(() => respond(res, 200, govde()));
    return null;
  }
  function route(req, res, url, body) {
    const m = req.method, p = url.pathname;
    let mt;
    if (m === 'GET' && p === '/api/state') {
      return [200, {
        project: model.project, now: new Date().toISOString(), settings: { strictBash, activationMode: model.settings.activationMode },
        browser: browserInfo(),
        projects: projectListView(),
        sessions: Object.values(model.sessions).map(sessionView).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        queue: [...waiters.values()].map((w) => ({ session_id: w.sid, tool: w.tool, summary: w.summary, since: new Date(w.created).toISOString() })),
        events: events.slice(-300),
      }];
    }
    if (m === 'POST' && p === '/api/projects') {
      if (!req.tuvalUi) return UI_ONLY;
      const cwdIn = typeof body.cwd === 'string' ? body.cwd.trim() : '';
      if (!cwdIn) return [400, { error: 'Proje klasoru (cwd) zorunlu' }];
      if (cwdIn.length > 400 || cwdIn.includes('\0') || !path.isAbsolute(cwdIn)) return [400, { error: 'Proje klasoru gecerli bir mutlak yol olmali' }];
      const absCwd = path.resolve(cwdIn);
      if (body.createDir === true) {
        try { fs.mkdirSync(absCwd, { recursive: true }); } catch (e) {
          return [400, { error: 'Klasor olusturulamadi: ' + clip(e && e.message, 120) }];
        }
      }
      let st;
      try { st = fs.statSync(absCwd); } catch {
        return [400, { error: 'Proje klasoru bulunamadi (olusturmak icin createDir: true gonderin)' }];
      }
      if (!st.isDirectory()) return [400, { error: 'Verilen yol bir klasor olmali' }];
      const prj = proje.ensureProject(model, absCwd, {
        name: typeof body.name === 'string' ? body.name : '',
        purpose: typeof body.purpose === 'string' ? body.purpose : '',
      });
      if (typeof fs.existsSync === 'function' && fs.existsSync(dir)) { try { proje.ensureProjectKey(dir, prj.id); } catch { /* yok */ } }
      prj.archived = false;
      prj.updatedAt = new Date().toISOString();
      let markerCreated = false;
      if (body.enableMarker === true) {
        const mark = path.join(absCwd, '.tuval');
        if (!fs.existsSync(mark)) {
          try {
            fs.writeFileSync(mark, '# Bu projede Tuval karar kapisi etkin. Kapatmak icin: tuval off\n', { flag: 'wx', encoding: 'utf8' });
            markerCreated = true;
          } catch { /* mevcutsa dokunma */ }
        }
      }
      addEvent('_project', 'project_upserted', { project_id: prj.id, name: clip(prj.name, 80), marker_created: markerCreated });
      save();
      return [200, { ok: true, project: projectView(prj), markerCreated }];
    }
    if (m === 'PATCH' && (mt = p.match(/^\/api\/projects\/([^/]+)\/layout$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const resLay = proje.sanitizeCanvasLayout(body, prj.canvasLayout);
      if (resLay.error) return [400, { error: resLay.error }];
      prj.canvasLayout = resLay.canvasLayout;
      prj.updatedAt = new Date().toISOString();
      save();
      return [200, { ok: true, canvasLayout: prj.canvasLayout }];
    }
    if (m === 'PATCH' && (mt = p.match(/^\/api\/projects\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const pid = mt[1];
      const prj = proje.PRJ_ID_RE.test(pid) ? model.projects[pid] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      if (typeof body.name === 'string' && body.name.trim()) prj.name = clip(body.name.trim(), 100);
      if (typeof body.purpose === 'string') prj.purpose = clip(body.purpose.trim(), 600);
      if (typeof body.archived === 'boolean') prj.archived = body.archived;
      prj.updatedAt = new Date().toISOString();
      addEvent('_project', 'project_updated', { project_id: prj.id, archived: Boolean(prj.archived) });
      save();
      return [200, { ok: true, project: projectView(prj) }];
    }
    if (m === 'DELETE' && (mt = p.match(/^\/api\/projects\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const pid = mt[1];
      const prj = proje.PRJ_ID_RE.test(pid) ? model.projects[pid] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const awaiting = Object.values(model.sessions).some((s) => s && s.projectId === pid && phase(s) === 'awaiting_approval');
      if (awaiting && body.force !== true) {
        return [409, { error: 'aktif_onay_var', message: 'Onay bekleyen oturumu olan proje dogrudan silinemez; once arsivleyin veya force: true kullanin.' }];
      }
      if (!prj.archived && body.force !== true) {
        return [409, { error: 'once_arsivle', message: 'Silme ve arsiv ayri islemlerdir; once arsivleyin veya force: true kullanin.' }];
      }
      for (const s of Object.values(model.sessions)) {
        if (s && s.projectId === pid) {
          for (const d of Object.values(model.decisions)) {
            if (d && d.sessionId === s.id) delete model.decisions[d.id];
          }
          delete model.sessions[s.id];
        }
      }
      proje.deleteProjectAttachments(dir, pid);
      proje.deleteProjectKey(dir, pid);
      delete model.projects[pid];
      addEvent('_project', 'project_deleted', { project_id: pid });
      save();
      return [200, { ok: true, deleted: pid }];
    }
    if (m === 'POST' && (mt = p.match(/^\/api\/projects\/([^/]+)\/requirements$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const resReq = proje.addRequirement(prj, body);
      if (resReq.error) return [400, { error: resReq.error }];
      addEvent('_project', 'requirement_added', { project_id: prj.id, req_id: resReq.requirement.id });
      save();
      return [200, { ok: true, requirement: resReq.requirement, project: projectView(prj) }];
    }
    if (m === 'DELETE' && (mt = p.match(/^\/api\/projects\/([^/]+)\/requirements\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      if (!proje.deleteRequirement(prj, mt[2])) return [404, { error: 'gereksinim yok' }];
      save();
      return [200, { ok: true, project: projectView(prj) }];
    }
    if (m === 'POST' && (mt = p.match(/^\/api\/projects\/([^/]+)\/attachments$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const saved = proje.saveAttachment(dir, prj, body);
      if (saved.error) return [400, { error: saved.error }];
      addEvent('_project', 'attachment_added', { project_id: prj.id, att_id: saved.attachment.id, mime: saved.attachment.mime, bytes: saved.attachment.bytes });
      save();
      return [200, { ok: true, attachment: saved.attachment, project: projectView(prj) }];
    }
    if (m === 'GET' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/handoff$/))) {
      // Yeni ajanin ayni projedeki onceki tasarim, kararlar, kilitli katmanlar ve gereksinimleri devralmasi (salt-okunur).
      // Yetkilendirme istemcinin degistirebilecegi x-tuval-cwd ile DEGIL, kriptografik proje anahtari (x-tuval-project-key) ile yapilir.
      const s = model.sessions[mt[1]];
      if (!s || !s.projectId) return [404, { error: 'oturum yok' }];
      if (!req.tuvalUi) {
        const expectedKey = proje.readProjectKey(dir, s.projectId);
        const givenKey = String(req.headers['x-tuval-project-key'] || '').trim();
        if (!expectedKey || !matches(givenKey, expectedKey)) {
          return [403, { error: 'proje_anahtari_gecersiz', message: 'Bu oturumun projesine ait gecerli proje anahtari (x-tuval-project-key) gerekli.' }];
        }
      }
      const prj = proje.PRJ_ID_RE.test(s.projectId) ? model.projects[s.projectId] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const siblings = Object.values(model.sessions)
        .filter((x) => x && x.projectId === prj.id && x.id !== s.id && x.planSubmitted)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      const prev = siblings[0] || null;
      const prevDecisions = prev ? decisionsOf(prev.id).map((d) => ({
        id: d.id, targetId: d.targetId, kind: d.kind, title: d.title, text: d.text, status: d.status,
        files: (d.draw && d.draw.files) || [], state: curState(d),
      })) : [];
      const prevProto = prev && (prev.approvedPrototype || prev.prototype) ? (prev.approvedPrototype || prev.prototype) : null;
      const prevPages = prevProto && Array.isArray(prevProto.pages) ? prevProto.pages.map((pg) => ({
        id: pg.id, title: pg.title, path: pg.path || null, variantOf: pg.variantOf || null, stateLabel: pg.stateLabel || null,
      })) : [];
      const prevLayers = prev && prev.layerState ? layerView(prev.layerState) : null;
      return [200, {
        ok: true,
        project: {
          id: prj.id, name: prj.name, purpose: prj.purpose || '',
          requirements: (prj.requirements || []).map((r) => ({ id: r.id, title: r.title, content: r.content, source: r.source, fileName: r.fileName })),
          attachments: (prj.attachments || []).map((a) => ({ id: a.id, name: a.name, mime: a.mime, kind: a.kind, bytes: a.bytes, note: a.note || '' })),
        },
        previousSession: prev ? {
          id: prev.id, agent: prev.agent, phase: phase(prev), revision: prev.revision,
          approvedRevision: prev.approvedRevision, summary: prev.summary || '',
          decisions: prevDecisions,
          prototypePages: prevPages,
          layers: prevLayers && Array.isArray(prevLayers.layers) ? prevLayers.layers.map((l) => ({ id: l.id, label: l.label, enabled: l.enabled, locked: l.locked })) : [],
        } : null,
      }];
    }
    if (m === 'GET' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/attachments\/([^/]+)$/))) {
      // Ajan yalniz KENDI projesinin kriptografik anahtariyla (x-tuval-project-key) o projenin eklerini salt-okunur okuyabilir.
      const s = model.sessions[mt[1]];
      if (!s || !s.projectId) return [404, { error: 'oturum yok' }];
      if (!req.tuvalUi) {
        const expectedKey = proje.readProjectKey(dir, s.projectId);
        const givenKey = String(req.headers['x-tuval-project-key'] || '').trim();
        if (!expectedKey || !matches(givenKey, expectedKey)) {
          return [403, { error: 'proje_anahtari_gecersiz', message: 'Baska bir projenin oturum kimligi ile ek okunamaz; gecerli proje anahtari gerekli.' }];
        }
      }
      const prj = proje.PRJ_ID_RE.test(s.projectId) ? model.projects[s.projectId] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const loaded = proje.readAttachment(dir, prj, mt[2]);
      if (!loaded) return [404, { error: 'ek yok' }];
      const rec = loaded.record;
      const isText = rec.mime === 'text/markdown' || rec.mime === 'text/plain';
      if (rec.mime === 'application/pdf') {
        const pdf = proje.extractPdfText(loaded.filePath, loaded.data);
        return [200, {
          ok: true,
          projectId: prj.id,
          attachment: rec,
          encoding: pdf.ok ? 'utf8' : 'none',
          extracted: pdf.ok,
          extractMethod: pdf.method || null,
          truncated: Boolean(pdf.truncated),
          content: pdf.ok ? pdf.text : '',
          reason: pdf.ok ? null : (pdf.reason || 'no-extractable-text'),
        }];
      }
      return [200, {
        ok: true,
        projectId: prj.id,
        attachment: rec,
        encoding: isText ? 'utf8' : 'base64',
        content: isText ? loaded.data.toString('utf8') : loaded.data.toString('base64'),
      }];
    }
    if (m === 'GET' && (mt = p.match(/^\/api\/projects\/([^/]+)\/attachments\/([^/.]+)(?:\.img)?$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      const loaded = proje.readAttachment(dir, prj, mt[2]);
      if (!loaded) return [404, { error: 'ek yok' }];
      // Dar goruntu cerezi yalniz gorsel (.img) uclari icin gecerli; belge ekleri tam UI basligi (x-tuval-ui) ister.
      if (p.endsWith('.img') && loaded.record.kind !== 'image') return [403, { error: 'yalniz_gorsel' }];
      const disp = loaded.record.kind === 'image' ? 'inline' : `attachment; filename="${loaded.record.name.replace(/["\\\r\n]/g, '_')}"`;
      res.writeHead(200, {
        'content-type': loaded.record.mime,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'content-disposition': disp,
      });
      res.end(loaded.data);
      return null;
    }
    if (m === 'DELETE' && (mt = p.match(/^\/api\/projects\/([^/]+)\/attachments\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const prj = proje.PRJ_ID_RE.test(mt[1]) ? model.projects[mt[1]] : null;
      if (!prj) return [404, { error: 'proje yok' }];
      if (!proje.deleteAttachment(dir, prj, mt[2])) return [404, { error: 'ek yok' }];
      addEvent('_project', 'attachment_deleted', { project_id: prj.id, att_id: mt[2] });
      save();
      return [200, { ok: true, project: projectView(prj) }];
    }
    if (m === 'GET' && (mt = p.match(/^\/api\/sessions\/([^/]+)$/))) {
      const s = model.sessions[mt[1]]; return s ? [200, sessionView(s)] : [404, { error: 'oturum yok' }];
    }
    if (m === 'GET' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/gate$/))) {
      const r = evalGate(model.sessions[mt[1]]); return [200, { open: !r.hold && r.action === 'pass', code: r.hold ? 'pending' : r.code }];
    }
    if (m === 'POST' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/layers$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]];
      if (!s?.layerState) return [404, { error: 'Katmanlı prototip bulunamadı.' }];
      try { return updateLayers(s, body); }
      catch (e) { return prototypeError(e); }
    }
    // Tasarim prototipi (yalniz arayuz): surum x boyut meta/kutular, sayfa PNG'si, sayfadaki tum ogeler (not birakmak icin).
    if ((mt = p.match(/^\/api\/sessions\/([^/]+)\/(prototype|fidelity)(?:\/([a-z0-9][a-z0-9-]{0,39})\.(png|elements))?$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      if (m !== 'GET') return [405, { error: 'yalniz GET' }];
      const s = model.sessions[mt[1]]; if (!s) return [404, { error: 'oturum yok' }];
      const vp = cihaz.parseKey(url.searchParams.get('vp')) || cihaz.validateViewport(cihaz.PRESETS[0]);
      const dpr = url.searchParams.get('dpr') === '2' ? 2 : 1;
      const vpTag = dpr === 2 ? vp.key + '@2x' : vp.key;
      const retry = url.searchParams.get('retry') === '1';
      const isFid = mt[2] === 'fidelity';
      const ver = isFid ? s.approvedPrototype : findVersion(s, url.searchParams.get('v') || null);
      if (!ver) return [404, { error: isFid ? 'onayli tasarim yok' : (s.prototype ? 'surum yok' : 'prototip yok') }];
      const ps = protoShots[s.id];
      const designJob = ver.hash + '|' + vpTag;
      // Uygulama goruntusu son yazmaya baglidir: ajan yeni dosya yazdiysa yeniden cekilir.
      const appJob = 'app|' + ver.hash + '|' + vpTag + '|' + lastWriteSeq(s.id) + '|' + (s.previewUrl || '');
      const pick = (job) => (ps && ps.dkey === decKey(s) && ps.shots[job]) || {};
      if (mt[3]) {
        if (!ver.pages.some((pg) => pg.id === mt[3])) return [404, { error: 'sayfa yok' }];
        const shot = pick(isFid ? appJob : designJob)[mt[3]];
        if (!shot || shot.none) return [404, { error: 'goruntu yok' }];
        shot.usedAt = Date.now();
        if (mt[4] === 'elements') return [200, { at: shot.at, elements: shot.elements || [] }];
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(shot.png); return null;
      }
      const rawPagesParam = url.searchParams.get('pages');
      let reqPageIds = null;
      if (!isFid && rawPagesParam) {
        const validSet = new Set(ver.pages.map((pg) => pg.id));
        const parsed = [...new Set(rawPagesParam.split(',').map((x) => x.trim()).filter((id) => validSet.has(id)))].slice(0, 24);
        if (parsed.length) reqPageIds = parsed;
      }
      if (!isFid) { want(s, designJob, ver.pages, retry, reqPageIds); return [200, protoView(s, vp, ver, dpr, reqPageIds)]; }
      // Sadakat: onaylanan tasarimin VE uygulamanin ayni boyuttaki goruntuleri.
      if ((!s.previewUrl || (s.previewAuto && !staticServers.has(s.id))) && findStaticRoot(s)) {
        ensureStaticPreview(s).then((u) => { if (u) want(s, 'app|' + ver.hash + '|' + vpTag + '|' + lastWriteSeq(s.id) + '|' + u, ver.pages, false); });
      }
      want(s, designJob, ver.pages, retry);
      if (s.previewUrl) want(s, appJob, ver.pages, retry);
      const view = protoView(s, vp, ver, dpr);
      const design = pick(designJob), app = pick(appJob);
      // Yeni plan beklerken sadakat hâlâ son onaylanan sürümü ve o sürümün kararlarını kullanır.
      const approvedTargets = Array.isArray(s.approvedParts) && s.approvedRevision === ver.revision
        ? allDecisionsOf(s.id).filter((d) => s.approvedParts.includes(d.id)).map((d) => d.targetId)
        : undefined;
      view.appUrl = s.previewUrl || null;
      view.written = lastWriteSeq(s.id) > 0;
      view.pages = view.pages.map((pg, i) => {
        const a = app[pg.id]; const d = design[pg.id];
        return Object.assign(pg, { appPath: appUrlFor(s, ver.pages[i], i) ? (ver.pages[i].path || '/') : null,
          app: a && !a.none ? shotMeta(a) : null, appError: (a && a.error) || null,
          missing: a && !a.none && d ? missingTexts(d.elements || [], a.elements || [], { approvedTargets }) : null });
      });
      return [200, view];
    }
    // Canli onizleme (yalniz arayuz): meta + kutular, PNG, elle yenile / adres ayarla.
    if ((mt = p.match(/^\/api\/sessions\/([^/]+)\/preview(?:\/(before|live)\.png)?$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s) return [404, { error: 'oturum yok' }];
      const pv = previews[s.id] || {};
      const reqVp = cihaz.parseKey(url.searchParams.get('vp'));
      const slotNow = slotOf(s.id, (reqVp || vpOf(s)).key);
      if (m === 'GET' && mt[2]) {
        const shot = slotNow[mt[2]]; if (!shot) return [404, { error: 'goruntu yok' }];
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(shot.png); return null;
      }
      if (m === 'GET' && url.searchParams.get('elements')) {
        const shot = slotNow[url.searchParams.get('elements') === 'before' ? 'before' : 'live'];
        return [200, { at: shot ? shot.at : null, elements: shot && Array.isArray(shot.elements) ? shot.elements : [] }];
      }
      if (m === 'GET') {
        if ((!s.previewUrl || (s.previewAuto && !staticServers.has(s.id))) && findStaticRoot(s)) {
          ensureStaticPreview(s).then((u) => { if (u) schedulePreview(s.id, hasBefore(s) ? 'live' : 'before', 0); });
        }
        return [200, previewView(s)];
      }
      if (m === 'POST' && !mt[2]) {
        // Once butun girdiler dogrulanir, sonra birlikte kaydedilir: 400 donen istek durumu degistirmez.
        const nv = body.viewport != null ? cihaz.validateViewport(body.viewport) : null;
        if (body.viewport != null && !nv) return [400, { error: 'gecersiz gorunum boyutu: genislik 320-2560, yukseklik 320-4000 arasinda tam sayi olmali' }];
        const pu = body.url != null ? onizleme.allowedUrl(body.url, server.address().port) : null;
        if (body.url != null && !pu) return [400, { error: 'adres yalniz yerel olabilir (http://localhost:PORT), Tuval portu haric' }];
        if (nv) s.previewViewport = { width: nv.width, height: nv.height };
        if (pu) {
          if (pu !== s.previewUrl) s.previewAuto = false; // ayni otomatik adresi geri gondermek onu elle yapmaz
          s.previewUrl = pu;
        }
        if (nv || pu) save();
        if (!s.previewUrl || (s.previewAuto && !staticServers.has(s.id))) {
          if (!findStaticRoot(s)) return [400, { error: 'onizleme adresi yok' }];
          ensureStaticPreview(s).then((u) => { if (u) schedulePreview(s.id, hasBefore(s) ? 'live' : 'before', 0); });
          return [202, previewView(s)];
        }
        schedulePreview(s.id, hasBefore(s) ? 'live' : 'before', 0);
        return [202, previewView(s)];
      }
    }
    if (m === 'GET' && p === '/api/events') {
      const sid = url.searchParams.get('session');
      return [200, { events: events.filter((e) => !sid || e.session_id === sid) }];
    }
    // Ekrandan gorev baslatma (yalniz arayuz): henuz ajan plani yokken yerel uygulama adresiyle oturum acar.
    if (m === 'POST' && p === '/api/sessions/start') {
      if (!req.tuvalUi) return UI_ONLY;
      const pu = onizleme.allowedUrl(body.url, server.address().port);
      if (!pu) return [400, { error: 'adres yalniz yerel olabilir (http://localhost:PORT), Tuval portu haric' }];
      const id = 'ui-' + crypto.randomBytes(4).toString('hex');
      const s = ensureSession(id);
      s.agent = 'ui-draft';
      s.previewUrl = pu; s.previewAuto = false;
      addEvent(s.id, 'session_started_from_ui', { preview_url: pu });
      save();
      schedulePreview(s.id, 'before', 0);
      return [200, { ok: true, id: s.id, session: sessionView(s) }];
    }
    // Kullanici ekranda herhangi bir parcaya tiklayip istek ekler: plana "kullanici ekledi" karari girer,
    // revizyon artar ve yeniden onay gerekir. Ajan bu karari geri cekemez, metnini ezemez.
    if (m === 'POST' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/requests$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s) return [404, { error: 'oturum yok' }];
      if (!s.planSubmitted) {
        s.planSubmitted = true;
        s.revision = 0;
        if (!s.summary) s.summary = 'Ekrandan başlatılan kullanıcı istekleri';
      }
      if (body.expectedRevision !== s.revision) return [409, { error: 'stale', message: 'Revizyon degisti, yenileyin', revision: s.revision }];
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 2000) return [400, { error: 'istek metni 1-2000 karakter olmali' }];
      const oneLine = (v) => v.replace(/\s+/g, ' ').trim();
      const selector = typeof body.selector === 'string' && oneLine(body.selector) && body.selector.length <= 300 ? oneLine(body.selector) : undefined;
      const label = clip(redactKeys(typeof body.label === 'string' && oneLine(body.label) ? oneLine(body.label) : 'Ekrandaki parca'), 120);
      const d = {
        id: `dec-${++model.decSeq}`, sessionId: s.id, projectId: s.projectId, targetId: `user-${model.decSeq}`, origin: 'user',
        kind: 'component', title: 'Senin istegin: ' + label, text: redactKeys(text), proposedText: '', agentSeenText: '',
        draw: selector ? { selector, user: true } : { user: true }, agentSeenState: null,
        version: 1, baseRevision: s.revision + 1, status: 'edited', createdAt: new Date().toISOString(),
      };
      model.decisions[d.id] = d;
      const late = s.deliveredRevision != null; if (late) d.late = true;
      s.revision++; s.status = 'pending'; model.project.revision++;
      addEvent(s.id, 'user_request_added', { decision_id: d.id, revision: s.revision, late, has_selector: Boolean(selector), actor: clip(body.actor || 'ui', 60) });
      save();
      return [200, { ok: true, id: d.id, targetId: d.targetId, revision: s.revision }];
    }
    if (m === 'DELETE' && (mt = p.match(/^\/api\/decisions\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const d = model.decisions[mt[1]]; if (!d || d.status === 'withdrawn') return [404, { error: 'karar yok' }];
      if (d.origin !== 'user') return [400, { error: 'yalniz senin ekledigin istek silinebilir' }];
      const s = model.sessions[d.sessionId];
      if (body.expectedRevision !== s.revision) return [409, { error: 'stale', message: 'Revizyon degisti, yenileyin', revision: s.revision }];
      d.status = 'withdrawn'; d.updatedAt = new Date().toISOString();
      s.revision++; s.status = 'pending'; model.project.revision++;
      addEvent(s.id, 'user_request_removed', { decision_id: d.id, revision: s.revision });
      save();
      return [200, { ok: true, revision: s.revision }];
    }
    if (m === 'PUT' && (mt = p.match(/^\/api\/decisions\/([^/]+)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const d = model.decisions[mt[1]]; if (!d || d.status === 'withdrawn') return [404, { error: 'karar yok' }];
      const s = model.sessions[d.sessionId];
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) return [400, { error: 'text gecersiz' }];
      if (body.baseVersion !== d.version) return [409, { error: 'stale', message: 'Karar baska yerde degisti', currentVersion: d.version }];
      const text = redactKeys(body.text.trim()); // yalniz kesin anahtar bicimleri maskelenir (H3)
      // Tuvalde ogeye tiklayip "baslangicta gizli/gorunur" secimi: metinle birlikte ya da tek basina gelebilir.
      if (body.state != null && !STATES.includes(body.state)) return [400, { error: 'state gecersiz (visible|hidden)' }];
      const newState = body.state != null ? body.state : curState(d);
      if (text === d.text && newState === curState(d)) return [200, { ok: true, unchanged: true, version: d.version, revision: s.revision }];
      d.text = text; if (body.state != null) d.state = body.state;
      d.version++; d.status = 'edited'; d.updatedAt = new Date().toISOString();
      // Gec karar: ajan onayli plani zaten teslim almisken gelen duzenleme "kod oncesi mudahale" degildir.
      const late = s.deliveredRevision != null;
      if (late) d.late = true;
      s.revision++; s.status = 'pending'; d.baseRevision = s.revision; model.project.revision++;
      addEvent(s.id, 'decision_edited', { decision_id: d.id, target: d.targetId, version: d.version, revision: s.revision, late, actor: clip(body.actor || 'ui', 60) });
      save();
      return [200, { ok: true, version: d.version, revision: s.revision }];
    }
    // Otomatik onay politikasi: YALNIZ arayuz (cerez). Varsayilan kapali; TTL <= 8 saat, kota <= 5; ajan acamaz/degistiremez.
    // Deger olcumu: olay kaydindan hesaplanir (yalniz okur, yalniz arayuz). Dosya tamami okunur, son 20000 olay.
    if (p === '/api/metrics' && m === 'GET') {
      if (!req.tuvalUi) return UI_ONLY;
      const gun = Math.min(90, Math.max(1, Math.floor(Number(url.searchParams.get('days')) || 14)));
      let evs = [], kirpildi = false;
      try {
        const lines = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean);
        kirpildi = lines.length > 20000; // pencere en eski olaylari kapsamayabilir: yanitta isaretlenir
        evs = lines.slice(-20000).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      } catch { /* kayit yok */ }
      return [200, ozetle(evs, Date.now(), gun, { kirpildi })];
    }
    if (p === '/api/settings' && m === 'GET') {
      if (!req.tuvalUi) return UI_ONLY;
      return [200, { activationMode: model.settings.activationMode, strictBash }];
    }
    if (p === '/api/settings' && m === 'POST') {
      if (!req.tuvalUi) return UI_ONLY;
      if (body.activationMode !== 'on_demand' && body.activationMode !== 'always_on') {
        return [400, { error: 'activationMode on_demand veya always_on olmali' }];
      }
      model.settings.activationMode = body.activationMode;
      addEvent('_settings', 'activation_mode_changed', { activationMode: body.activationMode, actor: 'ui' });
      save();
      return [200, { ok: true, activationMode: model.settings.activationMode }];
    }
    if ((mt = p.match(/^\/api\/sessions\/([^/]+)\/active$/)) && m === 'POST') {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s) return [404, { error: 'oturum yok' }];
      if (typeof body.active !== 'boolean') return [400, { error: 'active boolean olmali' }];
      s.tuvalActive = body.active;
      addEvent(s.id, body.active ? 'tuval_activated' : 'tuval_deactivated', { by: 'ui' });
      save();
      if (!body.active) flush(s.id);
      return [200, { ok: true, tuvalActive: isSessionActive(s), activationMode: model.settings.activationMode }];
    }
    if (p === '/api/policy' && m === 'GET') {
      if (!req.tuvalUi) return UI_ONLY;
      return [200, policyView()];
    }
    if (p === '/api/policy' && m === 'POST') {
      if (!req.tuvalUi) return UI_ONLY;
      if (body.enabled === true) {
        const hours = Math.min(8, Math.max(0.25, Number(body.hours) || 4));
        const budget = Math.min(5, Math.max(1, Math.floor(Number(body.budget) || 3)));
        model.policy = { enabled: true, id: `pol-${Date.now().toString(36)}`, expiresAt: Date.now() + hours * 3600000, budget, used: 0 };
        addEvent('_policy', 'policy_enabled', { actor: clip(body.actor || 'ui', 60), hours, budget });
      } else {
        model.policy = { enabled: false, used: 0, budget: 0, expiresAt: 0 };
        for (const x of Object.values(model.sessions)) if (x.auto) x.autoUntil = 1; // politika kapaninca mevcut otomatik onaylar da sona erer (B5)
        addEvent('_policy', 'policy_disabled', { actor: clip(body.actor || 'ui', 60) });
      }
      save();
      return [200, policyView()];
    }
    // Otomatik onayi geri al: revizyon artar, kapi kapanir; ajan yeniden onay bekler.
    if (m === 'POST' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/revoke$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s || !s.planSubmitted) return [404, { error: 'plan yok' }];
      if (body.expectedRevision !== s.revision) return [409, { error: 'stale', message: 'Revizyon degisti, yenileyin', revision: s.revision }];
      if (!s.auto) return [400, { error: 'otomatik onay yok' }];
      s.auto = false; s.revision++; s.status = 'pending'; model.project.revision++;
      addEvent(s.id, 'decision_auto_revoked', { revision: s.revision, actor: clip(body.actor || 'ui', 60) });
      save(); flush(s.id);
      return [200, { ok: true, revision: s.revision }];
    }
    // Tasarim turu (yalniz arayuz): kullanici gorseldeki notlarini ve karar duzenlemelerini ajana gonderir. ONAY DEGILDIR:
    // kapi kapali kalir (ret durumu), ajan yalniz prototipi gunceller. Onayli (kod yazilan) planda istenemez.
    if (m === 'POST' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/revise$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s || !s.planSubmitted) return [404, { error: 'plan yok' }];
      if (body.expectedRevision !== s.revision) return [409, { error: 'stale', message: 'Revizyon degisti, yenileyin', revision: s.revision }];
      if (s.approvedRevision === s.revision && s.status === 'approved') return [409, { error: 'onayli', message: 'Plan onayli ve kod yaziliyor; tasarim turu icin yeni plan gerekir.' }];
      const note = clip(redactKeys(String(body.note || '')), 1000).trim();
      const pinsIn = body.pins == null ? [] : body.pins;
      if (!Array.isArray(pinsIn) || pinsIn.length > 30) return [400, { error: 'pins en cok 30 elemanli dizi olmali' }];
      const pageIds = new Set(((s.prototype && s.prototype.pages) || []).map((pg) => pg.id));
      const pins = [];
      for (const x of pinsIn) {
        if (!x || typeof x !== 'object') return [400, { error: 'pin nesne olmali' }];
        const text = clip(redactKeys(String(x.text || '')), 500).trim();
        if (!text) return [400, { error: 'pin notu bos olamaz' }];
        if (x.page != null && !pageIds.has(x.page)) return [400, { error: 'pin sayfasi prototipte yok' }];
        if (x.target != null && !(typeof x.target === 'string' && ID_RE.test(x.target))) return [400, { error: 'pin hedefi gecersiz' }];
        const pin = { text };
        if (x.page != null) pin.page = x.page;
        if (x.target != null) pin.target = x.target;
        if (typeof x.selector === 'string' && x.selector.length <= 300) pin.selector = x.selector;
        if (typeof x.label === 'string') pin.label = clip(redactKeys(x.label), 80);
        pins.push(pin);
      }
      const edited = decisionsOf(s.id).some((d) => isChanged(d));
      if (!note && !pins.length && !edited) return [400, { error: 'bos istek', message: 'Not, gorsel not ya da karar degisikligi gerekli.' }];
      // Ayni revizyonda ikinci tasarim turu istegi (ajan henuz yeni surum gondermedi): notlar EZILMEZ, birlestirilir.
      const prev = s.revise && s.revise.revision === s.revision ? s.revise : null;
      const allPins = prev ? prev.pins.concat(pins) : pins;
      if (allPins.length > 30) return [400, { error: 'pins en cok 30 elemanli dizi olmali', message: 'Bekleyen tasarim turuyla birlikte en cok 30 not' }];
      const allNote = prev && prev.note ? clip(prev.note + (note ? '\n' + note : ''), 1000) : note;
      s.auto = false; s.status = 'rejected';
      s.rejectReason = allNote || (allPins.length ? allPins.length + ' gorsel not' : 'karar degisiklikleri');
      s.revise = { note: allNote, pins: allPins, at: new Date().toISOString(), revision: s.revision, fromVersion: prev ? prev.fromVersion : (s.prototype ? s.prototype.hash : null) };
      addEvent(s.id, 'design_revision_requested', { revision: s.revision, pins: pins.length, note: note ? 1 : 0, edited: edited ? 1 : 0, actor: clip(body.actor || 'ui', 60) });
      model.project.revision++;
      save(); flush(s.id);
      return [200, { ok: true, revision: s.revision, phase: phase(s), ...reviseLayers(s) }];
    }
    if (m === 'POST' && (mt = p.match(/^\/api\/sessions\/([^/]+)\/(approve|reject)$/))) {
      if (!req.tuvalUi) return UI_ONLY;
      const s = model.sessions[mt[1]]; if (!s || !s.planSubmitted) return [404, { error: 'plan yok' }];
      if (body.expectedRevision !== s.revision) return [409, { error: 'stale', message: 'Revizyon degisti, yenileyin', revision: s.revision }];
      const actor = clip(body.actor || 'ui', 60);
      let izP = null;
      if (mt[2] === 'approve') {
        // Politika onayini kullanici elle "Tam onay ver" ile kesinlestirebilir: dar mod kalkar (yalniz genisler).
        if (s.auto && s.approvedRevision === s.revision && s.status !== 'rejected') {
          // Parca secimi bu dalda yok sayilip sessizce "tam onay"a donusmesin (B3).
          if (body.parts != null) return [400, { error: 'otomatik_onayda_parca_yok', message: 'Otomatik onayli planda parca secimi yok; once "Tam onay ver" ya da geri al.' }];
          s.auto = false; model.project.revision++;
          const izP = izTaban(s);
          addEvent(s.id, 'decision_approved', { revision: s.revision, actor, from_auto: true });
          save(); flush(s.id);
          return izSonra(s, izP, res, () => ({ ok: true, revision: s.revision, phase: phase(s), manual: true }));
        }
        if (s.approvedRevision === s.revision && s.status !== 'rejected' && !Array.isArray(s.approvedParts)) return [200, { ok: true, already: true, revision: s.revision }];
        const oncekiParts = s.approvedRevision === s.revision && s.status !== 'rejected' && Array.isArray(s.approvedParts) ? s.approvedParts : null;
        // Parca parca onay: yalniz secilen kararlarin dosyalarina yazma acilir. Fail-closed: onaylanmayan HER karar
        // "files" bildirmis olmali (yoksa yazmasi denetlenemez -> 400), secim bos/gecersizse 400.
        let parts = null;
        if (body.parts != null) {
          const ds = decisionsOf(s.id);
          if (!Array.isArray(body.parts) || !body.parts.length || body.parts.length > 200 || !body.parts.every((x) => typeof x === 'string' && ds.some((d) => d.id === x))) {
            return [400, { error: 'parts gecersiz (bos olmayan, bu plana ait karar kimlikleri)' }];
          }
          const chosen = new Set(body.parts);
          const rest = ds.filter((d) => !chosen.has(d.id));
          if (rest.length) {
            if (rest.some((d) => !(d.draw && Array.isArray(d.draw.files) && d.draw.files.length))) {
              return [400, { error: 'parca_onayi_denetlenemez', message: 'Onaylanmayan her kararin files alani olmali; dosyasi belirtilmeyen parca ayri onaylanamaz' }];
            }
            parts = ds.filter((d) => chosen.has(d.id)).map((d) => d.id);
          }
        }
        // Onay yalniz genisleyebilir: onaylanmis bir parca geri alinmaz (teslim edilmis plan sessizce daralmasin).
        if (oncekiParts && parts && !oncekiParts.every((x) => parts.includes(x))) return [400, { error: 'onay daraltilamaz', message: 'Daha once onaylanan parcalar geri alinamaz; yeni onay onlari da icermeli' }];
        s.approvedRevision = s.revision; s.status = 'approved'; s.approvedParts = parts; s.auto = false;
        izP = izTaban(s); // asenkron; taban alinana dek bu oturumun kapisi bekler
        // Onaylanan tasarim (sadakat karsilastirmasi icin); prototipsiz onay eskisini birakmaz. Bekleyen tasarim turu kapanir.
        s.approvedPrototype = s.prototype ? Object.assign({}, s.prototype, { revision: s.revision }) : null;
        s.revise = null;
        for (const d of decisionsOf(s.id)) {
          if (parts && !parts.includes(d.id)) continue; // onaylanmayanlarin durumu degismez
          d.status = 'approved'; d.approvedAt = new Date().toISOString();
        }
        addEvent(s.id, 'decision_approved', { revision: s.revision, actor, parts: parts ? parts.length : undefined, of: parts ? decisionsOf(s.id).length : undefined });
      } else {
        if (s.status === 'rejected' && !s.revise) return [200, { ok: true, already: true, revision: s.revision }];
        s.auto = false; s.status = 'rejected'; s.revise = null; s.rejectReason = clip(redactKeys(String(body.reason || '')), 500); // dar maskeleme (H3)
        for (const d of decisionsOf(s.id)) d.status = 'rejected';
        addEvent(s.id, 'decision_rejected', { revision: s.revision, actor });
      }
      model.project.revision++;
      save(); flush(s.id);
      return izSonra(s, izP, res, () => ({ ok: true, revision: s.revision, phase: phase(s) }));
    }
    const key = m + ' ' + p;
    if (api[key]) return api[key](body, req, res);
    return [404, { error: 'bulunamadi' }];
  }

  // Public marker keeps older UI startup checks working; it is NOT a credential.
  const uiHtml = () => fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8').split('__TOKEN__').join('cookie-auth');
  const cookieName = 'tuval_ui';
  // Goruntu cerezinin gecerli oldugu TEK uclar (yalniz GET; karar/yazma ucu degil).
  const IMG_ROUTE = /^\/api\/(?:sessions\/[^/]+\/(?:(?:prototype|fidelity)\/[a-z0-9][a-z0-9-]{0,39}|preview\/(?:before|live))\.png|projects\/(?:prj-[a-f0-9]{12}|prj-default)\/attachments\/att-[a-f0-9]{16}\.img)$/;
  let bootstrap = null;
  let browserSession = null;
  const remoteOpenTokens = new Map(); // value -> { expires, sessionId } (yalniz uzak ayni-kullanici Tailscale esleri icin, tek kullanim)
  let activeTailscale = null; // { ip, magicDns } yalniz acikca tailscale etkinlestirildiginde dolu
  let tsServer = null;
  let ctlServer = null;
  const secret = () => crypto.randomBytes(32).toString('hex');
  const matches = (a, b) => typeof a === 'string' && typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const verifyRemotePeer = typeof o.verifyRemotePeer === 'function' ? o.verifyRemotePeer : uzak.verifyRemoteTailscalePeer;
  function pruneRemoteOpenTokens(now = Date.now()) {
    for (const [k, v] of remoteOpenTokens) {
      if (!v || now >= v.expires) remoteOpenTokens.delete(k);
    }
    while (remoteOpenTokens.size > 20) {
      const oldest = remoteOpenTokens.keys().next().value;
      if (oldest === undefined) break;
      remoteOpenTokens.delete(oldest);
    }
  }
  function issueRemoteOpenToken(sessionId) {
    if (!activeTailscale) return null;
    const sid = typeof sessionId === 'string' && ID_RE.test(sessionId) ? sessionId : null;
    pruneRemoteOpenTokens();
    // Ayni oturum icin gecerli bir jeton zaten varsa yeniden kullan (tekrarli plan cagrilari kullanici baglantisini yakmasin).
    if (sid) {
      for (const [existingToken, entry] of remoteOpenTokens) {
        if (entry && entry.sessionId === sid) {
          entry.expires = Date.now() + (o.remoteOpenTtlMs ?? 15 * 60 * 1000);
          return existingToken;
        }
      }
    }
    const token = secret();
    remoteOpenTokens.set(token, {
      expires: Date.now() + (o.remoteOpenTtlMs ?? 15 * 60 * 1000),
      sessionId: sid,
    });
    pruneRemoteOpenTokens();
    return token;
  }
  function issueSessionPage(res, origin, targetPath = '/') {
    // Onay yetkisi KOKENE BAGLI baslik sirridir: sessionStorage yalniz ayni sema+host+PORT'tan okunur.
    // Cerezler porta bagli degildir (ayni makinedeki baska porta da gider); bu yuzden cerez yalniz
    // ekran goruntusu (GET .png) okur, hicbir karar/yazma yetkisi tasimaz.
    browserSession = { value: secret(), img: secret(), origin };
    const nonce = crypto.randomBytes(16).toString('base64');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
      'set-cookie': `${cookieName}=${browserSession.img}; Path=/api/; HttpOnly; SameSite=Strict` });
    const safeTarget = typeof targetPath === 'string' && targetPath.startsWith('/') ? targetPath : '/';
    return res.end(`<!doctype html><meta charset="utf-8"><title>Tuval</title><script nonce="${nonce}">` +
      `try{sessionStorage.setItem('tuval_ui',${JSON.stringify(browserSession.value)});location.replace(${JSON.stringify(safeTarget)});}` +
      `catch(e){document.body.textContent='Tuval: tarayici oturum deposu kullanilamiyor.';}</script>`);
  }
  function getSetupUrl() {
    const address = server.address();
    if (!address) throw new Error('Listen before requesting the setup URL');
    // Calling again rotates any outstanding setup link; no HTTP endpoint issues one.
    bootstrap = { value: secret(), expires: Date.now() + (o.bootstrapTtlMs ?? 5 * 60 * 1000) };
    return `http://127.0.0.1:${address.port}/bootstrap?key=${bootstrap.value}`;
  }
  function tailscaleInfo() {
    return activeTailscale
      ? { enabled: true, ip: activeTailscale.ip, magicDns: activeTailscale.magicDns || null }
      : { enabled: false, ip: null, magicDns: null };
  }
  function accessInfo(sessionIdForOpen) {
    const addr = server.address();
    const remoteOpenToken = sessionIdForOpen ? issueRemoteOpenToken(sessionIdForOpen) : null;
    return uzak.buildPublicAccessInfo({
      port: addr ? addr.port : (Number(process.env.TUVAL_PORT) || 7788),
      tailscale: tailscaleInfo(),
      remoteOpenToken,
    });
  }
  function isAllowedHostName(hostname) {
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') return true;
    if (activeTailscale) {
      if (hostname === activeTailscale.ip) return true;
      if (activeTailscale.magicDns && hostname === activeTailscale.magicDns) return true;
    }
    return false;
  }

  function handleHttpRequest(req, res) {
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    const host = String(req.headers.host || '').trim().toLowerCase();
    let parsedOrigin;
    try { parsedOrigin = new URL(`http://${host}`); } catch { return respond(res, 403, { error: 'host reddedildi' }); }
    if (!host || parsedOrigin.username || parsedOrigin.password || parsedOrigin.pathname !== '/' || !isAllowedHostName(parsedOrigin.hostname)) {
      return respond(res, 403, { error: 'host reddedildi' });
    }
    const origin = `http://${parsedOrigin.host}`; // URL port 80'i dusurur; tarayicinin Origin bicimiyle ayni
    if ((parsedOrigin.port || '80') !== String(server.address().port)) return respond(res, 403, { error: 'port reddedildi' });
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return respond(res, 400, { error: 'gecersiz adres' }); }
    const isRemoteOpenNav = req.method === 'GET' && url.pathname === '/open' &&
      (!req.headers['sec-fetch-mode'] || req.headers['sec-fetch-mode'] === 'navigate') &&
      (!req.headers['sec-fetch-dest'] || req.headers['sec-fetch-dest'] === 'document');
    if ((req.headers.origin && String(req.headers.origin).toLowerCase() !== origin) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']) &&
          !(isRemoteOpenNav && req.headers['sec-fetch-site'] === 'cross-site'))) {
      return respond(res, 403, { error: 'origin reddedildi' });
    }
    if (req.method === 'GET' && url.pathname === '/open') {
      if (!activeTailscale) {
        return respond(res, 403, { error: 'yalniz_uzak_tailscale_cihazi', message: 'Dogrudan uzak erisim yalniz Tailscale aktifken kullanilabilir.' });
      }
      if ((req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode'] !== 'navigate') ||
          (req.headers['sec-fetch-dest'] && req.headers['sec-fetch-dest'] !== 'document') ||
          req.headers['sec-purpose'] || req.headers['purpose']) {
        return respond(res, 403, { error: 'gezinme_gerekli' });
      }
      // GUVENLIK: Once cekirdek TCP socket remoteAddress uzerinden uzak ayni-kullanici Tailscale esini dogrula.
      // Sunucunun kendisi (127.0.0.1 veya activeTailscale.ip) ASLA kabul edilmez ve jetonu tuketemez.
      const peer = verifyRemotePeer(req.socket && req.socket.remoteAddress, { selfIp: activeTailscale.ip });
      if (!peer || !peer.ok) {
        return respond(res, 403, { error: 'yalniz_uzak_tailscale_cihazi', reason: (peer && peer.reason) || 'reddedildi',
          message: 'Bu baglanti yalniz ayni Tailnet kullanicisina ait uzak bir cihazdan (telefon/bilgisayar) acilabilir; sunucunun kendisinden acilamaz.' });
      }
      pruneRemoteOpenTokens();
      const given = url.searchParams.get('t');
      let matchedKey = null;
      for (const k of remoteOpenTokens.keys()) {
        if (matches(given, k)) { matchedKey = k; break; }
      }
      if (!matchedKey) {
        return respond(res, 403, { error: 'baglanti_gecersiz_veya_suresi_dolmus', message: 'Onay baglantisi gecersiz, kullanilmis veya suresi dolmus.' });
      }
      const entry = remoteOpenTokens.get(matchedKey);
      remoteOpenTokens.delete(matchedKey); // Tek kullanim: yanittan ONCE senkron tuketilir.
      if (entry && entry.sessionId && model.sessions[entry.sessionId]) {
        addEvent(entry.sessionId, 'remote_peer_open', { peer_ip: peer.ip, peer_host: clip(String(peer.hostName || ''), 80) });
        save();
      }
      const targetPath = entry && entry.sessionId ? `/?session=${encodeURIComponent(entry.sessionId)}` : '/';
      return issueSessionPage(res, origin, targetPath);
    }
    if (req.method === 'GET' && url.pathname === '/bootstrap') {
      if (!bootstrap || Date.now() >= bootstrap.expires || !matches(url.searchParams.get('key'), bootstrap.value)) {
        return respond(res, 403, { error: 'kurulum baglantisi gecersiz veya suresi dolmus' });
      }
      bootstrap = null; // Consume synchronously, before sending any response.
      return issueSessionPage(res, origin, '/');
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      let html;
      try { html = uiHtml(); } catch {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end('Tuval arayuzu (src/ui.html) bulunamadi. Servis calisiyor; yazma kapisi kapali kalir.');
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    if (!url.pathname.startsWith('/api/')) return respond(res, 404, { error: 'bulunamadi' });
    const hdr = req.headers['x-tuval-token'];
    const uiHdr = req.headers['x-tuval-ui'];
    const sameSession = browserSession && browserSession.origin === origin;
    const headerAuth = Boolean(sameSession && matches(uiHdr, browserSession.value));
    // Dar goruntu cerezi: yalniz GET ve yalniz .png uclari (sizarsa ajanin kendi urettigi ekran goruntuleri okunur).
    const cookies = String(req.headers.cookie || '').split(';').map(v => v.trim());
    const uiCookies = cookies.filter(v => v.startsWith(cookieName + '='));
    const imgAuth = Boolean(sameSession && req.method === 'GET' && IMG_ROUTE.test(url.pathname) && uiCookies.length === 1 &&
      matches(uiCookies[0].slice(cookieName.length + 1), browserSession.img));
    // Explicit synthetic uiToken remains supported by API tests, never published to HTML.
    req.tuvalUi = (Boolean(o.uiToken) && matches(hdr, uiTok)) || headerAuth || imgAuth;
    if (!matches(hdr, tok) && !req.tuvalUi) return respond(res, 401, { error: 'yetkisiz' });
    if (headerAuth && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (String(req.headers.origin || '').toLowerCase() !== origin || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))) {
      return respond(res, 403, { error: 'csrf reddedildi' });
    }
    const chunks = []; let size = 0; let tooBig = false;
    // Tasarim prototipi tasiyan plan (yalniz ajan anahtariyla) 2 MB; UI dosya/gorsel eki yuklemesi 7 MB (5 MB base64); digerleri 256 KB.
    const isAttUpload = req.method === 'POST' && req.tuvalUi && /^\/api\/projects\/[^/]+\/attachments$/.test(url.pathname);
    const maxBody = isAttUpload ? 7 * 1024 * 1024 : (req.method === 'POST' && url.pathname === '/api/plan' && matches(hdr, tok) ? 2 * 1024 * 1024 : 256 * 1024);
    req.on('data', (c) => { size += c.length; if (size > maxBody) { tooBig = true; } else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return respond(res, 413, { error: 'govde cok buyuk' });
      let body = {};
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return respond(res, 400, { error: 'gecersiz JSON' }); } }
      if (!body || typeof body !== 'object') body = {};
      try {
        const r = route(req, res, url, body);
        if (r) respond(res, r[0], r[1]);
      } catch (e) { respond(res, 500, { error: 'ic hata: ' + clip(e && e.message, 200) }); }
    });
  }

  const server = http.createServer(handleHttpRequest);

  function listenSingle(srv, port, host) {
    return new Promise((ok, fail) => {
      const done = () => { srv.off('error', onError); srv.off('listening', onListening); };
      const onError = (e) => { done(); fail(e); };
      const onListening = () => { done(); ok(srv.address().port); };
      srv.once('error', onError);
      srv.once('listening', onListening);
      try { srv.listen(port, host); } catch (e) { onError(e); }
    });
  }

  const appObj = {
    server, token: tok, uiToken: uiTok, dir, model: () => model, getSetupUrl, tailscaleInfo, accessInfo, browserInfo, settings: { strictBash },
    // Hata (EADDRINUSE vb.) Promise'i reddeder; eskiden reddetmedigi icin dolu portta surec yakalanmamis
    // 'error' olayiyla cokuyordu ve cli.js'teki dostca mesaj hic calismiyordu (Gemini bulgusu, dogrulandi).
    listen: async (port = 7788, host = '127.0.0.1') => {
      // Ana dinleyici YALNIZ loopback (izin listesi; 0.0.0.0, ::, 0:0:0:0:0:0:0:0 vb. tum yazimlar reddedilir).
      if (!['127.0.0.1', '::1'].includes(String(host))) {
        throw new Error('Guvenlik kurali: Tuval ana dinleyicisi yalniz 127.0.0.1/::1 olabilir (istenen: ' + host + '). Uzak erisim icin SSH tuneli ya da --tailscale.');
      }
      const boundPort = await listenSingle(server, port, host);
      if (o.tailscale) {
        const tsCfg = typeof o.tailscale === 'object' ? o.tailscale : uzak.detectTailscale();
        if (tsCfg && (tsCfg.available !== false) && tsCfg.ip) {
          if (!uzak.isTailscaleIpv4(tsCfg.ip)) {
            await appObj.close();
            throw new Error('Gecersiz Tailscale IPv4 adresi reddedildi: ' + tsCfg.ip);
          }
          const magicDns = tsCfg.magicDns && uzak.isValidDnsName(tsCfg.magicDns) ? tsCfg.magicDns.toLowerCase() : null;
          const bindIp = tsCfg.bindIp || tsCfg.ip;
          if (bindIp !== tsCfg.ip && !['127.0.0.1', '::1'].includes(String(bindIp))) {
            await appObj.close();
            throw new Error('Guvenlik kurali: Tailscale dinleyicisi yalniz dogrulanmis Tailscale IP\'sine (ya da test icin loopback) baglanabilir: ' + bindIp);
          }
          if (bindIp !== host) {
            tsServer = http.createServer(handleHttpRequest);
            try {
              await listenSingle(tsServer, boundPort, bindIp);
            } catch (e) {
              tsServer = null;
              await appObj.close();
              throw e;
            }
          }
          activeTailscale = { ip: tsCfg.ip, magicDns };
        }
      }
      if (o.controlSocket) {
        const { createControlServer } = require('./servis');
        try {
          ctlServer = await createControlServer(appObj, {
            dataDir: dir,
            onStop: () => { void appObj.close().then(() => process.exit(0)); },
          });
        } catch (e) {
          await appObj.close();
          throw e;
        }
      }
      return boundPort;
    },
    close: async () => {
      closed = true;
      for (const pv of Object.values(previews)) clearTimeout(pv.timer);
      for (const st of staticServers.values()) closeSrv(st.server);
      staticServers.clear();
      for (const st of protoServers.values()) closeSrv(st.server);
      protoServers.clear();
      for (const [id] of waiters) { const w = waiters.get(id); clearTimeout(w.timer); }
      for (const w of planWaiters.values()) clearTimeout(w.timer);
      if (ctlServer) { const c = ctlServer; ctlServer = null; try { await c.close(); } catch { /* yok */ } }
      if (tsServer) { const ts = tsServer; tsServer = null; closeSrv(ts); }
      activeTailscale = null;
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((ok) => server.close(() => ok()));
    },
  };
  return appObj;
}

module.exports = { createApp, createStaticHandler };

if (require.main === module) {
  const isDaemon = process.env.TUVAL_DAEMON === '1';
  if (isDaemon && process.platform !== 'win32') {
    process.on('SIGHUP', () => { /* terminal kapanisinda arka plan servisi durmasin */ });
  }
  const readyFd = process.env.TUVAL_READY_FD ? Number(process.env.TUVAL_READY_FD) : null;
  const notifyReady = (payload) => {
    if (!Number.isInteger(readyFd) || readyFd < 3) return;
    try {
      fs.writeSync(readyFd, JSON.stringify(payload) + '\n');
      fs.closeSync(readyFd);
    } catch { /* ust surec kapatmis olabilir */ }
  };

  const port = Number(process.env.TUVAL_PORT) || 7788;
  const tsPref = isDaemon
    ? { enabled: process.env.TUVAL_TAILSCALE === '1', mode: process.env.TUVAL_TAILSCALE === '1' ? 'on' : 'off' }
    : uzak.resolveTailscalePreference({ env: process.env });
  const wantTailscale = tsPref.enabled;
  const app = createApp({
    maxWaitMs: Number(process.env.TUVAL_MAX_WAIT_MS) || undefined,
    tailscale: wantTailscale ? (tsPref.info && tsPref.info.available ? tsPref.info : true) : false,
    controlSocket: true,
    activationMode: process.env.TUVAL_ACTIVATION_MODE === 'always_on' ? 'always_on' : 'on_demand',
  });
  onizleme.setProfileBase(app.dir); // gercek servis: onizleme profili kafesin yazamadigi veri klasorunde
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { void app.close().then(() => process.exit(0)); });
  }
  app.listen(port).then((p) => {
    const ts = app.tailscaleInfo();
    console.log(`Tuval servisi: http://127.0.0.1:${p}/` + (ts.enabled ? ` (+ Tailscale ${ts.ip}:${p})` : '') + `  (veri: ${app.dir})`);
    notifyReady({ ok: true, pid: process.pid, port: p, tailscale: ts });
    // GUVENLIK: Bootstrap anahtari YALNIZ etkilesimli kullanici terminalinde yazdirilir; loglara/daemon ciktisina ASLA yazilmaz.
    if (process.stdout.isTTY && !isDaemon) {
      const setupUrl = app.getSetupUrl();
      if (ts.enabled) {
        const links = uzak.buildRemoteAccessLinks({
          port: p,
          setupUrl,
          tailscaleEnabled: true,
          tailscaleInfo: { available: true, ip: ts.ip, magicDns: ts.magicDns },
        });
        console.log(uzak.formatAccessInstructions(links));
      } else {
        console.log(`Tarayicida ac (tek kullanim, 5 dakika): ${setupUrl}`);
      }
    } else {
      console.log('Kurulum baglantisi loglara yazilmadi. Yeni tek kullanimlik baglanti icin: tuval url');
    }
  }).catch((e) => {
    notifyReady({ ok: false, code: e && e.code, error: e && e.message });
    console.error(e && e.code === 'EADDRINUSE'
      ? `Port ${port} zaten kullanimda. Tuval zaten calisiyor olabilir; teshis icin: tuval doctor. Baska port: TUVAL_PORT=7790 npm start`
      : 'Tuval servisi baslatilamadi: ' + (e && e.message));
    process.exitCode = 1;
  });
}
