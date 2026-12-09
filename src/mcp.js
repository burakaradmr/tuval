'use strict';
// Bagimliliksiz, satir sonlu JSON-RPC stdio MCP sunucusu. stdout yalniz protokol.
const readline = require('node:readline');
const { redact, request, dataDir } = require('./common');
const { submitPlan, waitForApproval, lockedLayerNotice } = require('./plan-core');
const proje = require('./proje');

// Eklenti olarak calisirken Claude Code proje kokunu CLAUDE_PROJECT_DIR ile verir (belge); yoksa surecin klasoru.
// TUVAL_URL ve TUVAL_DATA ile kimlik dogrulamayi common.js yonetir.
const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
function projectAuthHeaders() {
  try {
    const pid = proje.projectIdForCwd(cwd);
    const key = proje.readProjectKey(dataDir(), pid);
    return key ? { 'x-tuval-project-key': key } : {};
  } catch {
    return {};
  }
}
const configuredWait = Number(process.env.TUVAL_MCP_WAIT_MS);
const WAIT_MS = Number.isFinite(configuredWait) && configuredWait > 0
  ? Math.min(Math.floor(configuredWait), 95000) : 95000; // gonderim(15)+bekleme+pay < .mcp.json timeout(115 sn)
const SID_PATTERN = '^[A-Za-z0-9_.:-]{1,100}$';
const sessionSchema = { type: 'string', pattern: SID_PATTERN,
  description: 'UserPromptSubmit baglamindaki oturum kimligi. Ayni oturumla devam et.' };
const itemSchema = {
  type: 'object', additionalProperties: true, required: ['id', 'title', 'text'],
  properties: {
    id: { type: 'string', pattern: SID_PATTERN },
    kind: { type: 'string', enum: ['feature', 'page', 'screen', 'component', 'api', 'data', 'rule', 'task'] },
    title: { type: 'string', minLength: 1 },
    text: { type: 'string', minLength: 1 },
    parent: { type: 'string', pattern: SID_PATTERN },
    shape: { type: 'string', enum: ['screen', 'card', 'heading', 'text', 'button', 'input', 'list', 'image', 'toggle', 'nav', 'box'] },
    sample: { type: 'string' },
    state: { type: 'string', enum: ['visible', 'hidden'] },
    change: { type: 'string', enum: ['new', 'changed', 'unchanged'], description: 'Mevcut uygulamaya gore: yeni, degisen ya da dokunulmayan (baglam).' },
    links: { type: 'array', items: { type: 'object', additionalProperties: true, required: ['to', 'rel'], properties: {
      to: { type: 'string', pattern: SID_PATTERN },
      rel: { type: 'string', enum: ['triggers', 'reads', 'writes', 'calls', 'after', 'contains'] },
    } } },
    files: { type: 'array', items: { type: 'string' } },
    selector: { type: 'string', description: 'Varsa: bu parcanin calisan uygulamadaki CSS secicisi (canli onizlemede isaretlenir).' },
  },
};
const TOOLS = [
  {
    name: 'tuval_plan',
    description: 'Kod yazmadan once plani Tuval kullanicisina gonderir ve onay baglantisini (Tailscale/yerel) hemen dondurur. Once baglantiyi sohbet ekraninda kullaniciya yaz, ardindan tuval_bekle ile onayi bekle. Yalniz kullanici onaylar.',
    inputSchema: { type: 'object', additionalProperties: true, required: ['session_id', 'items'], properties: {
      session_id: sessionSchema, summary: { type: 'string' },
      wait: { type: 'boolean', description: 'Varsayilan false: onay baglantisini hemen dondurur ki ajan once kullaniciya baglantiyi yazip sonra tuval_bekle ile beklesin. true verilirse ayni cagrida onay beklenir.' },
      preview_url: { type: 'string', description: 'Varsayilan bos: calisan uygulamanin yerel adresi (http://localhost:PORT/yol). Tuval canli goruntuyu kendisi alir.' },
      items: { type: 'array', minItems: 1, maxItems: 50, items: itemSchema },
      prototype: { type: 'object', additionalProperties: true, required: ['pages'], description: 'Gorunen urun icin: kod yazmadan once gercege yakin tasarim (sayfa basina HTML + ortak CSS). Betik ve dis kaynak calismaz. Plan ogelerini data-tuval="<item id>" ile isaretle.', properties: {
        css: { type: 'string', description: 'Tum sayfalarin ortak CSS\'i (renk, tipografi, yerlesim, responsive @media).' },
        pages: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'object', additionalProperties: true, required: ['id', 'title', 'html'], properties: {
          id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' }, title: { type: 'string' },
          path: { type: 'string', description: 'Sayfanin gercek uygulamadaki yolu (or. /hakkimda.html); onaydan sonra sadakat karsilastirmasi icin.' },
          group: { type: 'string', description: 'Opsiyonel ekran grubu (or. Ana Akis, Ayarlar).' },
          device: { type: 'string', enum: ['desktop', 'mobile', 'both'], description: 'Opsiyonel cihaz varyanti bildirimi (desktop, mobile veya both).' },
          html: { type: 'string', description: '<body> icerigi (ya da tam belge). Gercek metin, renk ve gorseller (satir ici SVG/CSS/data:).' },
        } } },
      } },
    } },
  },
  {
    name: 'tuval_bekle',
    description: 'Gonderilmis plan icin ayni session_id ile kullanici onayini bekle. Yeni plan veya onay olusturmaz.',
    inputSchema: { type: 'object', additionalProperties: true, required: ['session_id'], properties: { session_id: sessionSchema } },
  },
  {
    name: 'tuval_ek_oku',
    description: 'Aktif projenin kullanici tarafindan yuklenmis dosya veya gorsel ekini salt-okunur okur (Markdown/TXT/PDF metin, PNG/JPEG/WebP gorsel). Yalniz bu oturumun projesine ait ekler okunabilir.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['session_id', 'attachment_id'],
      properties: {
        session_id: sessionSchema,
        attachment_id: { type: 'string', pattern: '^att-[a-f0-9]{16}$', description: 'Proje ek kimligi (or. att-0123456789abcdef).' },
      },
    },
  },
  {
    name: 'tuval_proje_baglami',
    description: 'Aktif projenin gereksinimlerini, ek listesini ve onceki ajan oturumunun tam tasarim kararlarini, ekranlarini ve kilitli katmanlarini salt-okunur devralir. Onay yetkisi vermez.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['session_id'],
      properties: { session_id: sessionSchema },
    },
  },
];

const inflight = new Map(); // tools/call istek kimligi -> AbortController
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }

// Hata ayrintilarinda URL kullanici bilgisi veya bilinen sir bicimleri yayinlanmaz.
function safeError(text) { return redact(text).replace(/(https?:\/\/)[^\s/]*@/gi, '$1[REDACTED]@'); }

function toolResult(result, session) {
  let text = result.text;
  // CLI'nin 6. zaman asimindaki tur bitirme metni CLI'ye ozeldir.
  // MCP bekleyen her sonucta acikca ayni araca devam etmeyi ister.
  if (result.status === 'pending' && !result.submittedOnly && (result.consecutive || 0) < 6) {
    text = `Henuz onay yok (revizyon ${result.revision}). Kod YAZMA; tuval_bekle aracini ayni session_id ile cagir, turu bitirme. session_id: ${session}`;
  }
  if (result.status === 'error') text = safeError(text) + '\nKod yazma. Onay alinamadi.';
  // Servis kesintisi: karar diskte durur; CLI komutu yerine ayni MCP aracina donmeyi soyle.
  if (result.status === 'error' && result.unreachable) {
    text = `Tuval servisine ulasilamadi (${result.attempts || 1} deneme). Yazma kapisi KAPALI; kullanicinin karari kaybolmadi. Kod YAZMA. ` +
      `Kullaniciya Tuval servisinin kapali oldugunu tek cumleyle soyle (baslatmak icin: tuval; teshis: tuval doctor). Servis acilinca tuval_bekle aracini ayni session_id ile cagir. session_id: ${session}`;
  }
  return {
    isError: result.status === 'error', content: [{ type: 'text', text }],
    structuredContent: { ...result, text },
  };
}

// Semadaki bilinen alanlari sunucuda da dogrula; ek alanlara izin ver.
function schemaError(value, schema, label) {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return label + ': nesne olmali';
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) return label + '.' + key + ': zorunlu';
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) {
        const err = schemaError(value[key], child, label + '.' + key);
        if (err) return err;
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return label + ': dizi olmali';
    if (schema.minItems && value.length < schema.minItems || schema.maxItems && value.length > schema.maxItems) return label + ': eleman sayisi gecersiz';
    for (let i = 0; i < value.length; i++) {
      const err = schemaError(value[i], schema.items, label + '[' + i + ']');
      if (err) return err;
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return label + ': metin olmali';
    if (schema.minLength && !value.trim()) return label + ': bos olamaz';
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return label + ': bicimi gecersiz';
    if (schema.enum && !schema.enum.includes(value)) return label + ': degeri gecersiz';
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return label + ': boolean olmali';
  }
  return null;
}

async function callTool(params, signal) {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) return toolResult({ status: 'error', text: 'Bilinmeyen Tuval araci.' });
  const args = params.arguments;
  const invalid = schemaError(args, tool.inputSchema, 'Girdi');
  if (invalid) return toolResult({ status: 'error', text: invalid });
  if (tool.name === 'tuval_proje_baglami') {
    let r;
    try {
      r = await request('GET', `/api/sessions/${encodeURIComponent(args.session_id)}/handoff`, undefined, {
        timeoutMs: 10000,
        headers: projectAuthHeaders(),
      });
    } catch (e) {
      return toolResult({ status: 'error', text: 'Proje baglami alinamadi: ' + (e && e.message) }, args.session_id);
    }
    if (!r || r.status !== 200 || !r.json || !r.json.ok) {
      const why = r ? ('HTTP ' + r.status + ': ' + String((r.json && r.json.error) || '')) : 'yanit yok';
      return toolResult({ status: 'error', text: 'Proje baglami okunamadi (' + why + ').' }, args.session_id);
    }
    const { project: prj, previousSession: prev } = r.json;
    const lines = [`Proje: ${prj.name} (${prj.id})` + (prj.purpose ? ` — ${prj.purpose}` : '')];
    if (prj.requirements.length) {
      lines.push(`Gereksinimler (${prj.requirements.length}):`);
      for (const rq of prj.requirements) lines.push(`- ${rq.title}: ${String(rq.content || '').slice(0, 600)}`);
    }
    if (prj.attachments.length) {
      lines.push(`Dosya/Gorsel Ekleri (${prj.attachments.length}):`);
      for (const a of prj.attachments) lines.push(`- [${a.id}] ${a.name} (${a.mime}${a.note ? ' — ' + a.note : ''})`);
    }
    if (prev) {
      lines.push(`Onceki oturum (${prev.id}, ${prev.agent}, revizyon ${prev.revision}, durum: ${prev.phase}): ${prev.summary}`);
      if (prev.prototypePages.length) {
        lines.push('Onceki tasarim ekranlari: ' + prev.prototypePages.map((pg) => `${pg.id} (${pg.title}${pg.stateLabel ? ' · ' + pg.stateLabel : ''})`).join(', '));
      }
      if (prev.layers.length) {
        lines.push('Katmanlar: ' + prev.layers.map((l) => `${l.id}[${l.enabled ? 'acik' : 'kapali'}${l.locked ? ',kilitli' : ''}]`).join(', '));
      }
      if (prev.decisions.length) {
        lines.push(`Onceki kararlar (${prev.decisions.length}):`);
        for (const d of prev.decisions) lines.push(`- [${d.targetId}] (${d.status}) ${d.title}: ${d.text}`);
      }
    } else {
      lines.push('Bu projede henuz onceki plan oturumu yok.');
    }
    const text = lines.join('\n');
    return { isError: false, content: [{ type: 'text', text }], structuredContent: { status: 'ok', project: prj, previousSession: prev } };
  }
  if (tool.name === 'tuval_ek_oku') {
    let r;
    try {
      r = await request('GET', `/api/sessions/${encodeURIComponent(args.session_id)}/attachments/${encodeURIComponent(args.attachment_id)}`, undefined, {
        timeoutMs: 10000,
        headers: projectAuthHeaders(),
      });
    } catch (e) {
      return toolResult({ status: 'error', text: 'Ek okunamadi: ' + (e && e.message) }, args.session_id);
    }
    if (!r || r.status !== 200 || !r.json || !r.json.ok || !r.json.attachment) {
      const why = r ? ('HTTP ' + r.status + ': ' + String((r.json && r.json.error) || '')) : 'yanit yok';
      return toolResult({ status: 'error', text: 'Proje eki bulunamadi veya erisilemedi (' + why + ').' }, args.session_id);
    }
    const att = r.json.attachment;
    const header = `Proje eki: ${att.name} (${att.id}, ${att.mime}, ${att.bytes} bayt)` + (att.note ? `\nAciklama: ${att.note}` : '');
    if (att.mime === 'application/pdf') {
      if (r.json.extracted && r.json.content) {
        const text = header + (r.json.truncated ? '\n(Not: PDF metni 64 KB sinirinda kisaltildi.)' : '') + '\n\n' + String(r.json.content);
        return { isError: false, content: [{ type: 'text', text }], structuredContent: { status: 'ok', attachment: att, extracted: true, text } };
      }
      const text = header + '\n(Bu PDF dosyasindan metin cikarilamadi — taranmis/gorsel PDF olabilir. Kullaniciya sayfa goruntusunu PNG/JPEG olarak eklemesini onerebilirsin.)';
      return { isError: false, content: [{ type: 'text', text }], structuredContent: { status: 'ok', attachment: att, extracted: false, reason: r.json.reason || 'no-extractable-text' } };
    }
    if (r.json.encoding === 'utf8') {
      const text = header + '\n\n' + String(r.json.content || '');
      return { isError: false, content: [{ type: 'text', text }], structuredContent: { status: 'ok', attachment: att, text } };
    }
    if (att.kind === 'image') {
      return {
        isError: false,
        content: [
          { type: 'text', text: header + '\n(Gorsel asagida dogrudan iletildi; tasarim/revizyonda referans olarak kullanabilirsin.)' },
          { type: 'image', data: String(r.json.content || ''), mimeType: att.mime },
        ],
        structuredContent: { status: 'ok', attachment: att },
      };
    }
    return {
      isError: false,
      content: [{ type: 'text', text: header + '\n(Ikili belge; icerik metin olarak okunamadi.)' }],
      structuredContent: { status: 'ok', attachment: att },
    };
  }
  let submitted;
  if (tool.name === 'tuval_plan') {
    submitted = await submitPlan({ session: args.session_id, cwd, plan: { summary: args.summary, items: args.items, preview_url: args.preview_url, prototype: args.prototype } });
    if (submitted.status === 'error') return toolResult(submitted, args.session_id);
    if (args.wait !== true && submitted.status === 'pending' && submitted.phase !== 'approved') {
      const nextStep = `SIMDI ONCE kullaniciya sohbet ekraninda yukaridaki Tuval onay baglantisini kisa ve net bicimde yaz (Tailscale adresi varsa telefon/uzak erisim icin onu one cikar). ` +
        `ARDINDAN ayni turda hemen tuval_bekle aracini ayni session_id ile cagirarak onayi bekle. Kod YAZMA ve turu bitirme. session_id: ${args.session_id}`;
      return toolResult({
        ...submitted,
        submittedOnly: true,
        text: [submitted.text, nextStep].filter(Boolean).join('\n'),
      }, args.session_id);
    }
  }
  const waited = await waitForApproval({ session: args.session_id, waitMs: submitted && (submitted.phase === 'approved' || submitted.status === 'rejected') ? 0 : WAIT_MS, signal });
  const notices = [];
  if (submitted?.conflicts.length) {
    waited.conflicts = submitted.conflicts;
    notices.push('CAKISMA: kullanici su ogeleri duzenlemisti, senin yeni onerin UYGULANMADI (kullanici degeri gecerli): ' + submitted.conflicts.join(', '));
  }
  if (submitted?.lockedRejected) {
    waited.lockedRejected = submitted.lockedRejected;
    notices.push(lockedLayerNotice(submitted.lockedRejected));
  }
  const r = toolResult(waited, args.session_id);
  if (notices.length) {
    r.content[0].text = [...notices, r.content[0].text].join('\n');
    r.structuredContent.text = r.content[0].text;
  }
  return r;
}

async function handle(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      (message.id !== undefined && typeof message.id !== 'string' && !Number.isInteger(message.id))) {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Gecersiz JSON-RPC istegi.' } });
  }
  // Istemci bir araci iptal ederse (Esc, zaman asimi) bekleyen HTTP istegi kesilir; servis karari
  // teslim edilmis saymaz ve sonraki tuval_bekle ayni karari verir (Fable H2). Iptal edilene yanit verilmez.
  if (message.method === 'notifications/cancelled') {
    const rid = message.params && message.params.requestId;
    const c = inflight.get(rid); if (c) c.abort();
    return;
  }
  // Bildirimler cevap veya yan etki uretmez; ozellikle tools/call bildirimi plan gondermez.
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  switch (message.method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const wanted = message.params && message.params.protocolVersion;
      return reply({ protocolVersion: versions.includes(wanted) ? wanted : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'tuval', version: '1.0.0' } });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const c = new AbortController(); inflight.set(message.id, c);
      try {
        const r = await callTool(message.params || {}, c.signal);
        if (!c.signal.aborted) reply(r);
      } finally { inflight.delete(message.id); }
      return;
    }
    default: return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Desteklenmeyen yontem.' } });
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON ayristirilamadi.' } });
  }
  // Uzun bekleme ping/liste gibi diger istekleri engellemez.
  handle(message).catch(() => {
    if (message && message.id !== undefined) send({ jsonrpc: '2.0', id: message.id,
      error: { code: -32603, message: 'Tuval ic hatasi. Kod yazma; onay alinamadi.' } });
  });
});
// Istemci kapandiginda bekleyen HTTP uzun sorgulari sureci acik tutmasin.
input.on('close', () => process.exit(0));
