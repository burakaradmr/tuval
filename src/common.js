'use strict';
// Ortak yardimcilar: yapilandirma, HTTP istemcisi, sir maskeleme.
const fs = require('fs');
const path = require('path');
const http = require('http');

const SRC = __dirname;
// Varsayilan veri klasoru kod klasorunden bagimsiz (eklenti onbellege kopyalanir; servis ve hook ayni anahtari gormeli).
const DEFAULT_DATA = path.join(require('os').homedir(), '.tuval', 'data');
const dataDir = () => process.env.TUVAL_DATA || DEFAULT_DATA;
const baseUrl = () => process.env.TUVAL_URL || 'http://127.0.0.1:7788';
function token() {
  if (process.env.TUVAL_TOKEN) return process.env.TUVAL_TOKEN;
  try { return fs.readFileSync(path.join(dataDir(), 'token'), 'utf8').trim(); } catch { return ''; }
}

// Loglara giren metinlerden olasi sirlari maskeler.
function redact(s) {
  if (s == null) return s;
  return String(s)
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, '[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|xox[bpa]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})/g, '[REDACTED]')
    .replace(/(api[_-]?key|token|secret|passw(?:or)?d|authorization|bearer|credential)(["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, '$1$2[REDACTED]')
    .replace(/\b(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{40,}\b/g, '[REDACTED]');
}

// Plan ve karar metni icin DAR maskeleme: yalniz bicimi kesin anahtar dizeleri (sk-, gh*_, xox*-, AKIA).
// Anahtar kelimeye dayali kural ('token: X') ve genel uzun dize kurali UYGULANMAZ; bunlar kullanicinin
// karar cumlesini bozuyordu ('Token: JWT ile dogrula' -> '[REDACTED]'; Fable H3).
function redactKeys(s) {
  if (s == null) return s;
  return String(s)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b(github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, '[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|xox[bpa]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})/g, '[REDACTED]');
}

// JSON istek. Donus: {status, json}. Hata: Error (code: 'ETIMEDOUT_CLIENT' | ag hatasi).
function request(method, urlPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, opts.baseUrl || baseUrl());
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false,
      headers: Object.assign({ 'x-tuval-token': opts.token !== undefined ? opts.token : token() },
        opts.headers && typeof opts.headers === 'object' ? opts.headers : {},
        payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* json degil */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    const timer = opts.timeoutMs ? setTimeout(() => {
      const e = new Error('istemci zaman asimi (' + opts.timeoutMs + ' ms)'); e.code = 'ETIMEDOUT_CLIENT';
      req.destroy(e);
    }, opts.timeoutMs) : null;
    // Iptal (MCP notifications/cancelled): bekleyen istek kesilir, servis karari teslim saymaz (H2).
    if (opts.signal) {
      const abort = () => { const e = new Error('istek iptal edildi'); e.code = 'ABORTED'; req.destroy(e); };
      if (opts.signal.aborted) abort(); else opts.signal.addEventListener('abort', abort, { once: true });
    }
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    if (payload) req.write(payload);
    req.end();
  });
}

// Codex apply_patch yamasinin hedef dosyalari (Codex denetimi S9, bulgu 2-3). Kati ve fail-closed:
// - "*** Begin Patch" iceren TAM BIR metin alani olmali (yoksa ya da birden coksa belirsiz);
// - Begin/End disinda bosluk disi metin, taninmayan "*** " basligi, bos yol ya da End Patch eksikligi -> hata;
// - Yol oldugu gibi alinir (kirpilmaz, normallestirilmez); ".." kapida reddedilir.
// Donus: { paths, hata }. hata doluysa servis TUM yamayi reddeder.
const PATCH_BASLIK = ['Add File: ', 'Update File: ', 'Delete File: ', 'Move to: '];
function patchParse(input) {
  if (!input || typeof input !== 'object') return { paths: [], hata: 'girdi yok' };
  const alanlar = Object.values(input).filter((v) => typeof v === 'string' && v.includes('*** Begin Patch'));
  if (alanlar.length !== 1) return { paths: [], hata: alanlar.length ? 'birden cok yama alani' : 'yama bulunamadi' };
  const lines = alanlar[0].split(/\r?\n/);
  const bas = lines.findIndex((l) => l === '*** Begin Patch');
  const son = lines.lastIndexOf('*** End Patch');
  if (bas < 0 || son < bas) return { paths: [], hata: 'Begin/End Patch eksik' };
  if (lines.slice(0, bas).some((l) => l.trim()) || lines.slice(son + 1).some((l) => l.trim())) return { paths: [], hata: 'yama disinda metin' };
  const paths = [];
  for (const l of lines.slice(bas + 1, son)) {
    if (!l.startsWith('***')) continue;
    if (l === '*** End of File') continue;
    const b = PATCH_BASLIK.find((x) => l.startsWith('*** ' + x));
    if (!b) return { paths: [], hata: 'taninmayan baslik: ' + l.slice(0, 60) };
    const f = l.slice(4 + b.length);
    if (!f.trim()) return { paths: [], hata: 'bos yol' };
    if (!paths.includes(f)) paths.push(f);
  }
  if (!paths.length) return { paths: [], hata: 'hedef dosya yok' };
  return { paths, hata: null };
}

module.exports = { SRC, DEFAULT_DATA, dataDir, baseUrl, token, redact, redactKeys, request, patchParse };
