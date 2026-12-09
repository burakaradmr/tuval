'use strict';
// Ortak plan istemcisi. Yalniz gonderir/bekler; kullanici adina onay VERMEZ.
const path = require('node:path');
const { request, baseUrl, redact } = require('./common');
let uzakMod;
function formatAccess(access) {
  if (uzakMod === undefined) {
    try { uzakMod = require('./uzak'); } catch { uzakMod = null; }
  }
  return uzakMod && typeof uzakMod.formatAgentAccessLines === 'function' ? uzakMod.formatAgentAccessLines(access) : [];
}

const SID_RE = /^[\w.\-:]{1,100}$/;
const ID_RE = SID_RE;

function validatePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return 'Plan bir JSON nesnesi olmali';
  if (!Array.isArray(plan.items) || plan.items.length < 1 || plan.items.length > 50) return 'items: 1-50 elemanli dizi olmali';
  const seen = new Set();
  for (const it of plan.items) {
    if (!it || typeof it !== 'object') return 'Her item bir nesne olmali';
    if (typeof it.id !== 'string' || !ID_RE.test(it.id)) return 'item.id gecersiz (harf/rakam/._:- , en cok 100)';
    if (seen.has(it.id)) return 'item.id tekrarli: ' + it.id;
    seen.add(it.id);
    const text = it.text != null ? it.text : it.behavior;
    if (typeof it.title !== 'string' || !it.title.trim()) return 'item.title zorunlu: ' + it.id;
    if (typeof text !== 'string' || !text.trim()) return 'item.text (davranis cumlesi) zorunlu: ' + it.id;
  }
  return null;
}

function normalize(plan, fallbackSummary) {
  return {
    summary: typeof plan.summary === 'string' ? plan.summary : (fallbackSummary || ''),
    // Canli onizleme: calisan uygulamanin yerel adresi (Tuval goruntuyu kendisi ceker; token harcanmaz).
    preview_url: typeof plan.preview_url === 'string' ? plan.preview_url : undefined,
    // Tasarim prototipi (sayfa HTML'leri + ortak CSS): servis dogrular, veri klasorunde saklar, betiksiz cizer.
    prototype: plan.prototype && typeof plan.prototype === 'object' ? plan.prototype : (plan.prototype === null ? null : undefined),
    items: plan.items.map((it) => ({
      id: it.id, kind: it.kind, title: it.title,
      text: it.text != null ? it.text : it.behavior,
      // Cizim ipuclarini ve dosya kapsamini servis dogrular.
      parent: it.parent, shape: it.shape, sample: it.sample, state: it.state, change: it.change,
      links: it.links, files: it.files, selector: it.selector,
    })),
  };
}

// Baglanti kurtarma: servis yeniden baslarken (kullanici `tuval`'i kapatip acti, port kisa sure bos) gecici ag
// hatalari ajanin akisini koparmasin. Model diske yazildigi ve /api/wait ayni teslimi tekrar verdigi
// (decision_redelivered) icin yeniden denemek guvenlidir; onay VERMEZ, yalniz ayni soruyu tekrar sorar.
const TRANSIENT = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
function isTransient(e) {
  if (!e) return false;
  if (TRANSIENT.has(e.code)) return true;
  return /socket hang up/i.test(String(e.message || ''));
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { const e = new Error('istek iptal edildi'); e.code = 'ABORTED'; return reject(e); }
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); const e = new Error('istek iptal edildi'); e.code = 'ABORTED'; reject(e); }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}
// fn(kalanMs) gecici hatada kalan sure icinde artan aralikla yeniden cagrilir. Son hata, deneme sayisiyla firlatilir.
async function withReconnect(fn, { budgetMs, signal, minDelayMs = 250, maxDelayMs = 4000, now = Date.now }) {
  const deadline = now() + budgetMs;
  let delay = minDelayMs, attempts = 0;
  for (;;) {
    attempts++;
    try {
      const r = await fn(Math.max(0, deadline - now()), attempts);
      return { r, attempts };
    } catch (e) {
      if (!isTransient(e)) { e.attempts = attempts; throw e; }
      const left = deadline - now();
      if (left <= 0) { e.attempts = attempts; e.exhausted = true; throw e; }
      await sleep(Math.min(delay, left), signal);
      // Uyku pencereyi bitirdiyse yeni istek acma: bekleme suresi asilmasin (Codex denetimi).
      if (deadline - now() <= 0) { e.attempts = attempts; e.exhausted = true; throw e; }
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
}

const reconnectBudget = (v, def) => (Number.isFinite(v) && v >= 0 ? Math.min(v, 900000) : def);

function result(status, fields = {}) {
  return { status, revision: null, decisions: [], changed: [], conflicts: [], text: '', exitCode: 0, ...fields };
}

function failure(text) {
  return result('error', { text, exitCode: 1 });
}

function lockedLayerNotice(ids) {
  return 'Kilitli katmanlara gönderdiğin değişiklikler reddedildi (' + ids.join(', ') + ').';
}

function sessionError(session) {
  return typeof session !== 'string' || !SID_RE.test(session)
    ? 'Oturum kimligi yok/gecersiz. --session <id> ver veya CLAUDE_SESSION_ID ayarla.\nIpucu: oturum kimligi UserPromptSubmit baglaminda yazilidir.'
    : null;
}

async function submitPlan({ session, cwd, plan, url, reconnectMs }) {
  const invalid = sessionError(session);
  if (invalid) return failure(invalid);
  const err = validatePlan(plan);
  if (err) return failure('Plan gecersiz: ' + err);
  const normalized = normalize(plan);
  // Tasarim sayfalari plan JSON'unda degil, ajanin Write ile yazdigi taslak klasorunde olabilir.
  try { normalized.prototype = require('./prototip').loadDraft(require('./common').dataDir(), session, normalized.prototype); }
  catch (e) { return failure(e.message + '\nKod yazma. Plan gonderilmedi.'); }
  let r;
  try {
    // Ayni plan tekrar gelirse servis "duplicate" der; kisa yeniden deneme ikinci revizyon uretmez.
    ({ r } = await withReconnect((left, n) => request('POST', '/api/plan', { session_id: session, cwd, ...normalized }, { timeoutMs: n > 1 ? Math.min(15000, Math.max(2000, left)) : 15000, baseUrl: url }),
      { budgetMs: reconnectBudget(reconnectMs, 5000) }));
  } catch (e) {
    return failure('Tuval\'e plan gonderilemedi: ' + redact(e.message) + (e.attempts > 1 ? ' (' + e.attempts + ' deneme)' : '') +
      '\nServis adresi: ' + (url || baseUrl()) + ' (servis calisiyor mu? Baslatmak icin: tuval; teshis icin: tuval doctor)');
  }
  if (!r || r.status !== 200 || !r.json || !r.json.ok) {
    const why = r ? ('HTTP ' + r.status + ': ' + redact(String(r.json && r.json.error || r.text || '')).slice(0, 500)) : 'yanit yok';
    return failure('Tuval plani kabul etmedi: ' + why +
      (r && r.status === 401 ? '\nToken gecersiz. TUVAL_TOKEN veya ' + require('./common').dataDir().replace(/\\/g, '/') + '/token dosyasini kontrol et (servis ve hook ayni TUVAL_DATA klasorunu kullanmali).' : ''));
  }
  const j = r.json;
  const decisions = Array.isArray(j.decisions) ? j.decisions : [];
  const conflicts = Array.isArray(j.conflicts) ? j.conflicts : [];
  const lockedRejected = Array.isArray(j.lockedRejected) && j.lockedRejected.length ? j.lockedRejected : undefined;
  const access = j.access && typeof j.access === 'object' ? j.access : null;
  const phase = j.phase || 'bilinmiyor';
  const lines = ['Tuval plani gonderildi.',
    'revizyon: ' + j.revision + (j.duplicate ? ' (ayni plan daha once gonderilmisti)' : ''), 'durum: ' + phase];
  if (decisions.length) {
    lines.push('kararlar:');
    for (const d of decisions) lines.push('  - ' + d.id + '  ' + d.targetId + '  v' + d.version);
  }
  if (access) lines.push(...formatAccess(access));
  if (typeof j.hook_warning === 'string' && j.hook_warning) lines.push('UYARI (kullaniciya ilet): ' + redact(j.hook_warning).slice(0, 400));
  if (conflicts.length) lines.push('CAKISMA: kullanici su ogeleri duzenlemisti, senin yeni onerin UYGULANMADI (kullanici degeri gecerli): ' + conflicts.join(', '));
  if (lockedRejected) lines.push(lockedLayerNotice(lockedRejected));
  // Gonderim cevabi onay teslimi degildir. Baglayici kararlar /api/wait ile alinir.
  return result(phase === 'rejected' ? 'rejected' : 'pending', {
    revision: j.revision, phase, duplicate: Boolean(j.duplicate), decisions, conflicts, lockedRejected, access, text: lines.join('\n'),
  });
}

const waitCommand = (session) => `node ${JSON.stringify(path.join(__dirname, 'plan.js').replace(/\\/g, '/'))} --session ${session} --wait`;

const layerList = (ids) => ids.join(', ') || 'yok';

async function waitForApproval({ session, url, token, waitMs = 100000, signal, reconnectMs }) {
  const invalid = sessionError(session);
  if (invalid) return failure(invalid);
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 900000) return failure('Bekleme suresi gecersiz (0-900000 ms). Kod yazma.');
  let r, attempts = 1;
  try {
    // Servis bekleme sirasinda dusup geri gelirse (yeniden baslatma) ayni bekleme penceresinde yeniden baglan.
    ({ r, attempts } = await withReconnect((left) => request('POST', '/api/wait', { session_id: session, wait_ms: left },
      { timeoutMs: left + 8000, baseUrl: url, token, signal }), { budgetMs: reconnectBudget(reconnectMs, waitMs), signal }));
  } catch (e) {
    if (e && e.code === 'ABORTED') return failure('Bekleme iptal edildi; bu istemci karari ALMADI. Kod yazma. Sonraki bekleme ayni karari yeniden verir.');
    if (isTransient(e)) {
      return result('error', { exitCode: 1, unreachable: true, attempts: e.attempts || 1, text:
        'Tuval servisine ulasilamadi (' + (e.attempts || 1) + ' deneme, ' + (url || baseUrl()) + '): ' + redact(e.message) + '\n' +
        'Yazma kapisi KAPALI kalir; kullanicinin karari kaybolmadi (Tuval kararlari diske yazar). Kod YAZMA.\n' +
        'Kullaniciya tek cumleyle Tuval servisinin kapali oldugunu soyle (baslatmak icin: tuval; teshis: tuval doctor). ' +
        'Servis acilinca beklemeye kaldigin yerden devam etmek icin:\n' + waitCommand(session) });
    }
    return failure('Tuval onayi beklenemedi: ' + redact(e.message) + '\nYazma kapisi KAPALI kalir. Servis calisiyor mu? Kod yazma; kullaniciya bildir.');
  }
  const j = r && r.json;
  const validRevision = j && Number.isInteger(j.revision) && j.revision > 0;
  const validDecision = (d) => d && typeof d.id === 'string' && typeof d.targetId === 'string' &&
    typeof d.title === 'string' && typeof d.text === 'string' && typeof d.changed === 'boolean' &&
    (!d.changed || typeof d.agentText === 'string');
  if (!r || r.status !== 200 || !j || !['approved', 'rejected', 'pending', 'no_plan'].includes(j.status) ||
      (j.status !== 'no_plan' && !validRevision) ||
      (j.status === 'approved' && (!Array.isArray(j.decisions) || !j.decisions.length || !j.decisions.every(validDecision)))) {
    return failure('Tuval bekleme yaniti gecersiz (HTTP ' + (r && r.status) + '). Yazma kapisi KAPALI kalir.');
  }
  const fields = { revision: j.revision || null, consecutive: j.consecutive || 0, reconnected: attempts > 1,
    decisions: Array.isArray(j.decisions) ? j.decisions : [], reason: j.reason || '' };
  if (j.status === 'approved') {
    fields.changed = j.decisions.filter((d) => d.changed);
    const lines = [`KULLANICI PLANI ONAYLADI (revizyon ${j.revision}). Yazma kapisi acik.`,
      fields.changed.length
        ? `DIKKAT: Kullanici ${fields.changed.length} karari DEGISTIRDI. Asagidaki kararlar baglayicidir; kodu bunlara TAM uyarak yaz, kendi ilk onerine donme:`
        : 'Kullanici kararlari degistirmedi. Kodu asagidaki kararlara uyarak yaz:'];
    if (j.layers && Array.isArray(j.layers.active) && Array.isArray(j.layers.disabled)) {
      fields.layers = j.layers;
      lines.push('Etkin katmanlar: ' + layerList(j.layers.active) + '. Yalnız bu katmanları onaylanan karar kapsamına uygun olarak uygula.');
      lines.push('Kapalı katmanlar: ' + layerList(j.layers.disabled) + '. Bu katmanları koda ekleme.');
    }
    if (j.partial === true) lines.push('KISMI ONAY: yalniz "ONAYLANDI" isaretli parcalar onaylandi. "ONAYLANMADI" parcalarin dosyalarina yazma kapisi tarafindan REDDEDILIR; onlari atla, kullanici Tuval\'da onaylayinca devam et.');
    for (const d of j.decisions) lines.push((j.partial === true ? (d.approved === true ? '[ONAYLANDI] ' : '[ONAYLANMADI] ') : '') + `- [${d.id}] (${d.targetId}) ${d.title}: ${d.text}` +
      (d.origin === 'user' && d.changed ? `   <-- KULLANICI EKLEDI${d.selector ? ' (ekranda: ' + d.selector + ')' : ''}: bunu da uygula; gereken dosya planda yoksa plana ekleyip yeniden gonder` : d.changed ? `   <-- KULLANICI DEGISTIRDI (senin onerin suydu: "${d.agentText}")` : ''));
    fields.text = lines.join('\n');
  } else if (j.status === 'rejected' && j.revise === true) {
    // Tasarim turu: kullanici gorselde notlar birakti / kararlari degistirdi. Onay degil; proje koduna gecilmez.
    let draft = '';
    try { draft = require('./prototip').draftDirFor(require('./common').dataDir(), session).replace(/\\/g, '/'); } catch { /* yok */ }
    const lines = ['KULLANICI TASARIMDA DEGISIKLIK ISTEDI (onay DEGIL; revizyon ' + j.revision + '). Proje dosyalarina YAZMA, komut calistirma.',
      'Yalniz tasarim prototipini guncelle' + (draft ? ' (taslak klasoru: ' + draft + ' — sayfa .html dosyalari ve ortak.css)' : '') +
      ', planin kararlarini gerekirse uyarla ve plani AYNI session_id ile yeniden gonder. Kullanici yeni tasarimi Tuval\'da gorup onaylayacak ya da yeni tur isteyecek.'];
    if (Array.isArray(j.lockedLayers)) {
      fields.lockedLayers = j.lockedLayers;
      lines.push('Kilitli katmanlar: ' + layerList(j.lockedLayers) + '. Kilitli katmanları değiştirme.');
    }
    if (Array.isArray(j.activeLayers)) {
      fields.activeLayers = j.activeLayers;
      lines.push('Etkin katmanlar: ' + layerList(j.activeLayers) + '.');
    }
    if (Array.isArray(j.disabledLayers)) {
      fields.disabledLayers = j.disabledLayers;
      lines.push('Kapalı katmanlar: ' + layerList(j.disabledLayers) + '. Bunları kapalı tut.');
    }
    if (j.note) lines.push('Genel not: "' + j.note + '"');
    const pins = Array.isArray(j.pins) ? j.pins : [];
    if (pins.length) {
      lines.push('Gorseldeki notlar (sayfa / parca / oge):');
      for (const p of pins) {
        lines.push('- ' + [p.page ? 'sayfa ' + p.page : '', p.target ? 'parca ' + p.target : '', p.label ? '"' + p.label + '"' : '', p.selector ? '(' + p.selector + ')' : ''].filter(Boolean).join(' · ') + ': ' + p.text);
      }
    }
    const changed = (Array.isArray(j.decisions) ? j.decisions : []).filter((d) => d && typeof d.title === 'string' && typeof d.text === 'string');
    if (changed.length) {
      lines.push('Kullanicinin degistirdigi kararlar (baglayici):');
      for (const d of changed) lines.push(`- [${d.id}] (${d.targetId}) ${d.title}: ${d.text}` + (d.origin === 'user' ? '   <-- KULLANICI EKLEDI' : typeof d.agentText === 'string' ? `   <-- KULLANICI DEGISTIRDI (senin onerin: "${d.agentText}")` : ''));
    }
    lines.push('Not belirsizse kullaniciya tek soru sor. Her kullanıcı isteğini ayrı bir prototype.layers[] öğesi olarak gönder ve taban sayfaları koru.');
    fields.revise = true;
    fields.text = lines.join('\n');
  } else if (j.status === 'rejected') {
    // Ret notu = revizyon istegi: ajan sohbete dusmeden plani nota gore yeniden cizer (ortak plan adim 2).
    fields.text = j.reason
      ? 'KULLANICI PLANI REDDETTI ve revizyon notu yazdi: "' + j.reason + '". Kod yazma.\nPlani bu nota gore yeniden ciz ve ayni session_id ile yeniden gonder; kullanici Tuval\'da yeniden onaylayacak. Not belirsizse kullaniciya tek soru sor.'
      : 'KULLANICI PLANI REDDETTI. Kod yazma. Kullaniciya ne istedigini sor veya yeni plan gonder.';
  } else if (j.status === 'pending') {
    const waitCmd = waitCommand(session);
    fields.text = fields.consecutive >= 6
      ? 'Kullanici hala onay vermedi (uzun sure). Kod YAZMA. Kullaniciya Tuval\'da onay bekledigini tek cumleyle soyle ve turu bitir.'
      : 'Henuz onay yok. Kod YAZMA ve turu BITIRME; beklemeye devam etmek icin su komutu calistir:\n' + waitCmd;
  } else {
    fields.text = 'Bu oturum icin plan yok; once plani gonder.';
  }
  return result(j.status, fields);
}

module.exports = { submitPlan, waitForApproval, validatePlan, normalize, withReconnect, isTransient, lockedLayerNotice };
