'use strict';
// Kalici proje calisma alani, geriye uyumlu migrasyon ve guvenli dosya/gorsel ekleri (Faz 1).
// GUVENLIK KURALLARI:
// - Ekler yalniz Tuval veri klasoru altindaki ekler/<projectId>/ dizininde saklanir (proje deposuna YAZILMAZ).
// - Yalniz dogrulanmis MIME + sihirli bayt (PNG/JPEG/WebP/PDF) veya duz metin (MD/TXT) kabul edilir; SVG/HTML/calistirilabilir dosya REDDEDILIR.
// - Dosya boyut siniri: ek basina en cok 5 MB, proje basina en cok 25 ek; gereksinim basina en cok 128 KB.
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('./common');

const PRJ_ID_RE = /^prj-[a-f0-9]{12}$|^prj-default$/;
const ATT_ID_RE = /^att-[a-f0-9]{16}$/;
const REQ_ID_RE = /^req-[a-f0-9]{12}$/;

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_PROJECT = 25;
const MAX_REQUIREMENTS_PER_PROJECT = 50;
const MAX_REQUIREMENT_CHARS = 128 * 1024;
const MAX_PDF_TEXT_CHARS = 64 * 1024;

const ALLOWED_MIMES = Object.freeze({
  'image/png': { ext: '.png', kind: 'image' },
  'image/jpeg': { ext: '.jpg', kind: 'image' },
  'image/webp': { ext: '.webp', kind: 'image' },
  'application/pdf': { ext: '.pdf', kind: 'document' },
  'text/markdown': { ext: '.md', kind: 'document' },
  'text/plain': { ext: '.txt', kind: 'document' },
});

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) : s;
}

function canonicalCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const trimmed = cwd.trim();
  let resolved;
  try { resolved = fs.realpathSync(trimmed); } catch {
    try { resolved = path.resolve(trimmed); } catch { return ''; }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function projectIdForCwd(cwd) {
  const canon = canonicalCwd(cwd);
  if (!canon) return 'prj-default';
  const digest = crypto.createHash('sha256').update(canon).digest('hex').slice(0, 12);
  return 'prj-' + digest;
}

function defaultProjectName(cwd) {
  if (!cwd) return 'Varsayılan Proje';
  const base = path.basename(String(cwd).replace(/[\\/]+$/, ''));
  return clip(base || 'Proje', 80);
}

function ensureProject(model, cwd, opts = {}) {
  if (!model.projects || Object.getPrototypeOf(model.projects) !== null) {
    model.projects = Object.assign(Object.create(null), model.projects || {});
  }
  const canon = canonicalCwd(cwd);
  const pid = opts.id && PRJ_ID_RE.test(opts.id) ? opts.id : projectIdForCwd(canon);
  if (!model.projects[pid]) {
    const now = new Date().toISOString();
    model.projects[pid] = {
      id: pid,
      name: clip(String(opts.name || '').trim() || defaultProjectName(canon || cwd), 100),
      cwd: canon ? clip(redact(canon), 300) : (cwd ? clip(redact(cwd), 300) : null),
      cwdRaw: canon ? canon.slice(0, 400) : undefined,
      purpose: clip(String(opts.purpose || '').trim(), 600),
      archived: false,
      createdAt: now,
      updatedAt: now,
      requirements: [],
      attachments: [],
      canvasLayout: { viewport: { x: 0, y: 0, scale: 1 }, frames: {} },
    };
  } else {
    const prj = model.projects[pid];
    if (!Array.isArray(prj.requirements)) prj.requirements = [];
    if (!Array.isArray(prj.attachments)) prj.attachments = [];
    if (!prj.canvasLayout || typeof prj.canvasLayout !== 'object') {
      prj.canvasLayout = { viewport: { x: 0, y: 0, scale: 1 }, frames: {} };
    }
    if (opts.name && String(opts.name).trim()) prj.name = clip(String(opts.name).trim(), 100);
    if (typeof opts.purpose === 'string') prj.purpose = clip(opts.purpose.trim(), 600);
    if (canon && !prj.cwdRaw) {
      prj.cwdRaw = canon.slice(0, 400);
      prj.cwd = clip(redact(canon), 300);
    }
  }
  return model.projects[pid];
}

// Geriye uyumlu migrasyon: eski sessions-only model.json dosyalarini kayipsiz proje katmanina tasir.
function migrateProjects(model) {
  let changed = false;
  if (!model.projects || Object.getPrototypeOf(model.projects) !== null) {
    model.projects = Object.assign(Object.create(null), model.projects || {});
    changed = true;
  }
  const sessions = model.sessions || {};
  for (const s of Object.values(sessions)) {
    if (!s || typeof s !== 'object') continue;
    const cwd = s.cwdRaw || s.cwd || '';
    const pid = s.projectId && PRJ_ID_RE.test(s.projectId) ? s.projectId : projectIdForCwd(cwd);
    if (!model.projects[pid]) {
      ensureProject(model, cwd, { id: pid });
      changed = true;
    }
    if (s.projectId !== pid) {
      s.projectId = pid;
      changed = true;
    }
  }
  return changed;
}

function validateMagicBytes(mime, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (mime === 'image/png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'application/pdf') {
    return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mime === 'text/markdown' || mime === 'text/plain') {
    // NUL bayti iceren ikili dosyalari reddet.
    return !buf.includes(0);
  }
  return false;
}

function sanitizeFileName(rawName, fallbackExt) {
  const base = path.basename(String(rawName || 'dosya').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_').trim();
  const clean = clip(base || ('dosya' + fallbackExt), 120);
  return clean;
}

function attachmentDir(dataDir, projectId) {
  if (!PRJ_ID_RE.test(projectId)) throw new Error('Gecersiz proje kimligi');
  return path.join(path.resolve(dataDir), 'ekler', projectId);
}

// Proje bazli salt-okunur yetki anahtari: <dataDir>/proje-anahtar/<projectId> (0600, git deposu disi).
// `tuval kafes` yalniz aktif projenin anahtar dosyasina Landlock salt-okunur izni verir; baska projenin
// anahtari cekirdek duzeyinde okunamaz. Istemcinin degistirebilecegi x-tuval-cwd basligina guvenilmez.
function projectKeyPath(dataDir, projectId) {
  if (!PRJ_ID_RE.test(projectId || '')) throw new Error('Gecersiz proje kimligi');
  return path.join(path.resolve(dataDir), 'proje-anahtar', projectId);
}

function readProjectKey(dataDir, projectId) {
  if (!PRJ_ID_RE.test(projectId || '')) return null;
  const p = projectKeyPath(dataDir, projectId);
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (!st.isFile() || (uid >= 0 && st.uid !== uid) || (process.platform !== 'win32' && (st.mode & 0o077))) {
      return null;
    }
    const v = fs.readFileSync(fd, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(v) ? v : null;
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* yok */ }
  }
}

function ensureProjectKey(dataDir, projectId) {
  const existing = readProjectKey(dataDir, projectId);
  if (existing) return existing;
  const p = projectKeyPath(dataDir, projectId);
  const keyDir = path.dirname(p);
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const dst = fs.lstatSync(keyDir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (!dst.isDirectory() || dst.isSymbolicLink() || (uid >= 0 && dst.uid !== uid)) {
    throw new Error('proje-anahtar klasoru guvenli degil: ' + keyDir);
  }
  if (process.platform !== 'win32') { try { fs.chmodSync(keyDir, 0o700); } catch { /* yok */ } }
  const tmp = p + '.' + crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(tmp, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(tmp, p);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* yok */ }
  }
  return readProjectKey(dataDir, projectId);
}

function deleteProjectKey(dataDir, projectId) {
  if (!PRJ_ID_RE.test(projectId || '')) return;
  try { fs.unlinkSync(projectKeyPath(dataDir, projectId)); } catch { /* yok */ }
}

function saveAttachment(dataDir, project, input) {
  if (!project || !PRJ_ID_RE.test(project.id)) return { error: 'Gecersiz proje' };
  if (!Array.isArray(project.attachments)) project.attachments = [];
  if (project.attachments.length >= MAX_ATTACHMENTS_PER_PROJECT) {
    return { error: `Proje basina en cok ${MAX_ATTACHMENTS_PER_PROJECT} ek yuklenebilir` };
  }
  const mime = typeof input.mime === 'string' ? input.mime.trim().toLowerCase().split(';')[0] : '';
  const meta = ALLOWED_MIMES[mime];
  if (!meta) {
    return { error: 'Desteklenmeyen dosya turu (yalniz PNG, JPEG, WebP, PDF, Markdown, TXT desteklenir)' };
  }
  const b64 = typeof input.dataBase64 === 'string' ? input.dataBase64.replace(/\s+/g, '') : '';
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    return { error: 'Gecersiz base64 dosya icerigi' };
  }
  // Hizli ust sinir denetimi: 5 MB -> ~6.7 MB base64
  if (b64.length > Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 16) {
    return { error: 'Dosya cok buyuk (en cok 5 MB)' };
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) {
    return { error: 'Dosya boyutu gecersiz (1 bayt - 5 MB)' };
  }
  if (!validateMagicBytes(mime, buf)) {
    return { error: 'Dosya icerigi bildirilen dosya turuyle (MIME) eslesmiyor' };
  }
  const id = 'att-' + crypto.randomBytes(8).toString('hex');
  const fileName = id + meta.ext;
  const dir = attachmentDir(dataDir, project.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, buf, { mode: 0o600, flag: 'wx' });

  const record = {
    id,
    name: sanitizeFileName(input.name, meta.ext),
    mime,
    kind: meta.kind,
    ext: meta.ext,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    note: clip(String(input.note || '').trim(), 400),
    createdAt: new Date().toISOString(),
  };
  project.attachments.push(record);
  project.updatedAt = record.createdAt;
  return { ok: true, attachment: record };
}

function readAttachment(dataDir, project, attId) {
  if (!project || !PRJ_ID_RE.test(project.id) || !ATT_ID_RE.test(attId || '')) return null;
  const rec = (project.attachments || []).find((a) => a && a.id === attId);
  if (!rec || !ALLOWED_MIMES[rec.mime]) return null;
  const filePath = path.join(attachmentDir(dataDir, project.id), rec.id + ALLOWED_MIMES[rec.mime].ext);
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const data = fs.readFileSync(filePath);
    return { record: rec, data, filePath };
  } catch {
    return null;
  }
}

// PDF metin cikarma: once guvenli `pdftotext` (kabuksuz execFileSync, sabit argumanlar, 5 sn sinir),
// yoksa basit sikistirilmamis PDF metin operatorleri yedegi. Taranmis/gorsel PDF'te bos doner (uydurmaz).
function extractPdfTextFallback(buf) {
  if (!Buffer.isBuffer(buf)) return '';
  const raw = buf.toString('latin1');
  const out = [];
  const re = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const piece = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
      .trim();
    if (piece) out.push(piece);
    if (out.length > 2000) break;
  }
  return out.join('\n').trim();
}

function extractPdfText(filePath, buf, opts = {}) {
  const exec = opts.execFileSync || execFileSync;
  if (Buffer.isBuffer(buf) && buf.length > 0) {
    try {
      // Stdin uzerinden (- -) okuyarak dosya yolu TOCTOU yarisini ortadan kaldir.
      const txt = String(exec('pdftotext', ['-enc', 'UTF-8', '-q', '-', '-'], {
        input: buf,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 256 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) || '').trim();
      if (txt) {
        const clipped = txt.length > MAX_PDF_TEXT_CHARS;
        return { ok: true, method: 'pdftotext', text: clipped ? txt.slice(0, MAX_PDF_TEXT_CHARS) : txt, truncated: clipped };
      }
    } catch { /* pdftotext yok veya hata -> yedek */ }
  }
  const fb = extractPdfTextFallback(buf);
  if (fb) {
    const clipped = fb.length > MAX_PDF_TEXT_CHARS;
    return { ok: true, method: 'fallback', text: clipped ? fb.slice(0, MAX_PDF_TEXT_CHARS) : fb, truncated: clipped };
  }
  return { ok: false, reason: 'no-extractable-text', text: '' };
}

function deleteAttachment(dataDir, project, attId) {
  if (!project || !PRJ_ID_RE.test(project.id) || !ATT_ID_RE.test(attId || '')) return false;
  const idx = (project.attachments || []).findIndex((a) => a && a.id === attId);
  if (idx < 0) return false;
  const rec = project.attachments[idx];
  const ext = ALLOWED_MIMES[rec.mime] ? ALLOWED_MIMES[rec.mime].ext : '';
  if (ext) {
    try { fs.unlinkSync(path.join(attachmentDir(dataDir, project.id), rec.id + ext)); } catch { /* yok */ }
  }
  project.attachments.splice(idx, 1);
  project.updatedAt = new Date().toISOString();
  return true;
}

function deleteProjectAttachments(dataDir, projectId) {
  if (!PRJ_ID_RE.test(projectId || '')) return;
  try { fs.rmSync(attachmentDir(dataDir, projectId), { recursive: true, force: true }); } catch { /* yok */ }
}

function addRequirement(project, input) {
  if (!project) return { error: 'Proje bulunamadi' };
  if (!Array.isArray(project.requirements)) project.requirements = [];
  if (project.requirements.length >= MAX_REQUIREMENTS_PER_PROJECT) {
    return { error: `Proje basina en cok ${MAX_REQUIREMENTS_PER_PROJECT} gereksinim eklenebilir` };
  }
  const title = clip(String(input.title || '').trim(), 160);
  const content = String(input.content || '').trim();
  if (!title) return { error: 'Gereksinim basligi zorunlu' };
  if (!content) return { error: 'Gereksinim icerigi zorunlu' };
  if (content.length > MAX_REQUIREMENT_CHARS) return { error: 'Gereksinim icerigi cok buyuk (en cok 128 KB)' };
  const req = {
    id: 'req-' + crypto.randomBytes(6).toString('hex'),
    title,
    content,
    source: input.source === 'import' ? 'import' : 'manual',
    fileName: input.fileName ? sanitizeFileName(input.fileName, '.md') : null,
    createdAt: new Date().toISOString(),
  };
  project.requirements.push(req);
  project.updatedAt = req.createdAt;
  return { ok: true, requirement: req };
}

function deleteRequirement(project, reqId) {
  if (!project || !REQ_ID_RE.test(reqId || '')) return false;
  const idx = (project.requirements || []).findIndex((r) => r && r.id === reqId);
  if (idx < 0) return false;
  project.requirements.splice(idx, 1);
  project.updatedAt = new Date().toISOString();
  return true;
}

function sanitizeCanvasLayout(input, existing) {
  const base = existing && typeof existing === 'object'
    ? {
      ...(existing.schemaVersion ? { schemaVersion: existing.schemaVersion } : {}),
      viewport: { ...(existing.viewport || { x: 0, y: 0, scale: 1 }) },
      frames: { ...(existing.frames || {}) },
    }
    : { viewport: { x: 0, y: 0, scale: 1 }, frames: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'layout nesne olmali' };
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  if (input.schemaVersion !== undefined) {
    if (!Number.isInteger(input.schemaVersion) || input.schemaVersion < 1 || input.schemaVersion > 10) {
      return { error: 'schemaVersion 1-10 arasi tam sayi olmali' };
    }
    base.schemaVersion = input.schemaVersion;
  }
  if (input.viewport !== undefined) {
    if (!input.viewport || typeof input.viewport !== 'object' || Array.isArray(input.viewport)) return { error: 'viewport nesne olmali' };
    const { x, y, scale } = input.viewport;
    if (x !== undefined) {
      if (!Number.isFinite(x)) return { error: 'viewport.x sayi olmali' };
      base.viewport.x = Math.round(clamp(x, -50000, 50000));
    }
    if (y !== undefined) {
      if (!Number.isFinite(y)) return { error: 'viewport.y sayi olmali' };
      base.viewport.y = Math.round(clamp(y, -50000, 50000));
    }
    if (scale !== undefined) {
      if (!Number.isFinite(scale)) return { error: 'viewport.scale sayi olmali' };
      base.viewport.scale = Math.round(clamp(scale, 0.1, 2.5) * 1000) / 1000;
    }
  }
  if (input.frames !== undefined) {
    if (!input.frames || typeof input.frames !== 'object' || Array.isArray(input.frames)) return { error: 'frames nesne olmali' };
    const nextFrames = input.replaceFrames === true ? {} : { ...base.frames };
    const entries = Object.entries(input.frames);
    if (entries.length > 64) return { error: 'en cok 64 ekran cercevesi saklanabilir' };
    for (const [key, val] of entries) {
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(key)) return { error: 'gecersiz cerceve kimligi: ' + key };
      if (val === null) { delete nextFrames[key]; continue; }
      if (!val || typeof val !== 'object' || Array.isArray(val)) return { error: 'cerceve nesne olmali: ' + key };
      if (!Number.isFinite(val.x) || !Number.isFinite(val.y)) return { error: 'cerceve x/y sayi olmali: ' + key };
      const frame = { x: Math.round(clamp(val.x, -50000, 50000)), y: Math.round(clamp(val.y, -50000, 50000)) };
      if (typeof val.group === 'string' && val.group.trim()) frame.group = clip(val.group.trim(), 40);
      nextFrames[key] = frame;
    }
    const keys = Object.keys(nextFrames);
    if (keys.length > 64) {
      for (const oldKey of keys.slice(0, keys.length - 64)) delete nextFrames[oldKey];
    }
    base.frames = nextFrames;
  }
  return { ok: true, canvasLayout: base };
}

module.exports = {
  PRJ_ID_RE,
  ATT_ID_RE,
  REQ_ID_RE,
  ALLOWED_MIMES,
  MAX_ATTACHMENT_BYTES,
  canonicalCwd,
  projectIdForCwd,
  ensureProject,
  migrateProjects,
  validateMagicBytes,
  saveAttachment,
  readAttachment,
  extractPdfText,
  deleteAttachment,
  deleteProjectAttachments,
  projectKeyPath,
  readProjectKey,
  ensureProjectKey,
  deleteProjectKey,
  addRequirement,
  deleteRequirement,
  sanitizeCanvasLayout,
};
