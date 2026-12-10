'use strict';
// Tasarim prototipi: ajan kod yazmadan ONCE urunun gercege yakin gorunumunu (sayfa basina HTML + ortak CSS)
// plan ile birlikte gonderir. Tuval bunu proje klasorune DEGIL kendi veri klasorune yazar ve yalniz
// gercek tarayicida, betik kapali (CSP) ve dis ag kapali olarak cizer; kullanici ekran goruntusunu gorur.
// Ajan HTML'i guvenilmez icerik sayilir: arayuz kokeninde asla calistirilmaz.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LIMITS = Object.freeze({
  pages: 24, pageBytes: 200 * 1024, cssBytes: 200 * 1024, totalBytes: 1536 * 1024, title: 80,
  layers: 24, layerCssBytes: 60 * 1024, layerPatches: 24, patchHtmlBytes: 40 * 1024, layerLabel: 80, layerDesc: 240,
});
const STATE_LABEL_LIMIT = 40;
const GROUP_LIMIT = 40;
const DEVICES = new Set(['desktop', 'mobile', 'both']);
const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/; // Windows aygit adlari uzantiyla da ozel yorumlanir
const okPageId = (id) => typeof id === 'string' && PAGE_ID.test(id) && !WIN_RESERVED.test(id);
const CSS_FILE = 'tuval-ortak.css';
const LAYER_STATE_FILE = 'katman-durum.json';
const TARGET_ID = /^[a-zA-Z0-9._:-]{1,60}$/;
const CLASS_NAME = /^[a-zA-Z0-9_-]{1,60}$/;
const HTML_OPS = new Set(['append', 'prepend', 'replaceInner']);
const CLASS_OPS = new Set(['addClass', 'removeClass']);
// Betik yok, dis kaynak yok: gorseller satir ici SVG, CSS ve data: adresleriyle cizilir.
const CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; script-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'";

const bytes = (s) => Buffer.byteLength(s, 'utf8');
// Sayfanin gercek uygulamadaki yolu (sadakat karsilastirmasi icin): yalniz yol, koken yok, ust dizin yok.
// Kodlanmis nokta/ayrac (%2e, %2f, %5c) yok: new URL bunlari normallestirip yolu degistirebilir. "." ve ".." parcasi yok.
const okPath = (v) => typeof v === 'string' && v.length <= 200 && /^\/[A-Za-z0-9._~\-\/?=&%#]*$/.test(v) && !/%(?:2e|2f|5c)/i.test(v)
  && !v.split(/[?#]/)[0].split('/').some((x) => x === '.' || x === '..') && !v.startsWith('//');

// Gecerliyse null, degilse kullaniciya/ajana gosterilecek hata metni.
function validate(p) {
  if (p == null) return null;
  if (typeof p !== 'object' || Array.isArray(p)) return 'prototype nesne olmali: { pages: [{ id, title, html }], css? }';
  if (!Array.isArray(p.pages) || p.pages.length < 1 || p.pages.length > LIMITS.pages) return 'prototype.pages 1-' + LIMITS.pages + ' sayfalik dizi olmali';
  if (p.css != null && typeof p.css !== 'string') return 'prototype.css metin olmali';
  if (p.css && bytes(p.css) > LIMITS.cssBytes) return 'prototype.css en cok ' + (LIMITS.cssBytes / 1024) + ' KB olabilir';
  let total = p.css ? bytes(p.css) : 0;
  const pagesById = new Map();
  for (const pg of p.pages) {
    if (!pg || typeof pg !== 'object') return 'prototype.pages ogeleri nesne olmali';
    if (!okPageId(pg.id)) return 'prototype sayfa id gecersiz (kucuk harf, rakam, tire; en cok 40): ' + String(pg.id).slice(0, 40);
    if (pagesById.has(pg.id)) return 'prototype sayfa id tekrarlaniyor: ' + pg.id;
    pagesById.set(pg.id, pg);
    if (typeof pg.title !== 'string' || !pg.title.trim()) return 'prototype sayfa basligi (title) zorunlu: ' + pg.id;
    if (typeof pg.html !== 'string' || !pg.html.trim()) return 'prototype sayfa html zorunlu: ' + pg.id;
    if (pg.path != null && !okPath(pg.path)) return 'prototype sayfa path gecersiz (gercek uygulamadaki yol, "/" ile baslar; or. "/hakkimda.html"): ' + pg.id;
    if (pg.variantOf !== undefined && (!okPageId(pg.variantOf) || pg.variantOf === pg.id)) return 'prototype sayfa variantOf gecersiz: ' + pg.id;
    if (pg.stateLabel !== undefined && (typeof pg.stateLabel !== 'string' || pg.stateLabel.trim().length > STATE_LABEL_LIMIT)) return 'prototype sayfa stateLabel en cok 40 karakterlik metin olmali: ' + pg.id;
    if (pg.group !== undefined && (typeof pg.group !== 'string' || pg.group.trim().length > GROUP_LIMIT)) return 'prototype sayfa group en cok 40 karakterlik metin olmali: ' + pg.id;
    if (pg.device !== undefined && !DEVICES.has(pg.device)) return 'prototype sayfa device desktop|mobile|both olmali: ' + pg.id;
    if (bytes(pg.html) > LIMITS.pageBytes) return 'prototype sayfa en cok ' + (LIMITS.pageBytes / 1024) + ' KB olabilir: ' + pg.id;
    total += bytes(pg.html);
  }
  for (const pg of p.pages) {
    if (pg.variantOf === undefined) continue;
    const base = pagesById.get(pg.variantOf);
    if (!base || base.variantOf !== undefined) return 'prototype sayfa variantOf ana sayfayi gostermeli: ' + pg.id;
  }
  if (p.layers !== undefined) {
    if (!Array.isArray(p.layers) || p.layers.length > LIMITS.layers) return 'prototype.layers en çok 24 katmanlık dizi olmalı';
    const ids = new Set();
    for (const layer of p.layers) {
      if (!layer || !okPageId(layer.id)) return 'Katman id geçersiz';
      if (ids.has(layer.id)) return 'Katman id tekrarlanıyor: ' + layer.id;
      ids.add(layer.id);
      const error = validateLayer(layer);
      if (error) return 'Katman ' + layer.id + ': ' + error;
      total += bytes(layer.css || '');
      for (const patch of layer.patches || []) total += bytes(patch.html || '');
    }
  }
  if (total > LIMITS.totalBytes) return 'prototype toplam en cok ' + Math.round(LIMITS.totalBytes / 1024) + ' KB olabilir';
  return null;
}

function validateLayer(layer) {
  const { id, label, description, enabled, locked, sourceRevision, noteId, requires, css, patches } = layer;
  if (typeof label !== 'string' || !label.trim() || label.trim().length > LIMITS.layerLabel) return 'label 1-80 karakter olmalı';
  if (description !== undefined && (typeof description !== 'string' || description.length > LIMITS.layerDesc)) return 'description en çok 240 karakterlik metin olmalı';
  if (enabled !== undefined && typeof enabled !== 'boolean') return 'enabled boolean olmalı';
  if (locked !== undefined && typeof locked !== 'boolean') return 'locked boolean olmalı';
  if (sourceRevision !== undefined && (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1)) return 'sourceRevision pozitif tam sayı olmalı';
  if (noteId !== undefined && (typeof noteId !== 'string' || noteId.length > 64)) return 'noteId en çok 64 karakterlik metin olmalı';
  if (requires !== undefined && (!Array.isArray(requires) || requires.some((dep) => !okPageId(dep) || dep === id))) return 'requires başka katman kimliklerinden oluşmalı';
  if (css !== undefined && (typeof css !== 'string' || bytes(css) > LIMITS.layerCssBytes)) return 'css en çok 60 KB metin olmalı';
  if (patches !== undefined && (!Array.isArray(patches) || patches.length > LIMITS.layerPatches)) return 'patches en çok 24 öğeli dizi olmalı';
  if (!css?.trim() && !patches?.length) return 'css veya patches gerekli';
  for (const patch of patches || []) {
    if (!patch || typeof patch.target !== 'string' || !TARGET_ID.test(patch.target)) return 'patch.target geçersiz';
    if (patch.page !== undefined && !okPageId(patch.page)) return 'patch.page geçersiz';
    if ((HTML_OPS.has(patch.op) || patch.html !== undefined) &&
        (typeof patch.html !== 'string' || bytes(patch.html) > LIMITS.patchHtmlBytes)) return 'patch.html en çok 40 KB metin olmalı';
    if (CLASS_OPS.has(patch.op)) {
      if (typeof patch.className !== 'string' || !CLASS_NAME.test(patch.className)) return 'patch.className geçersiz';
    } else if (!HTML_OPS.has(patch.op)) return 'patch.op geçersiz';
  }
  return null;
}

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Sayfa belgesi: parca HTML ise tam belgeye sarilir; her durumda viewport meta ve ortak CSS baglanir.
// Betik etiketleri silinmez (CSP zaten calistirmaz); kullaniciya "betik calismaz" bilgisi talimattadir.
function layerCssFile(id) {
  if (!okPageId(id)) throw new Error('Katman kimliği geçersiz');
  return 'katman-' + id + '.css';
}
function pageDocument(pg, hasCss, layerCss = []) {
  const baseLink = hasCss ? '<link rel="stylesheet" href="' + CSS_FILE + '">' : '';
  const link = baseLink + layerCss.map(({ id, locked }) => '<link rel="stylesheet" href="' + layerCssFile(id) +
    '" data-tuval-layer="' + id + '"' + (locked ? ' data-tuval-locked="1"' : '') + '>').join('');
  const meta = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">';
  const html = pg.html;
  if (!/<html[\s>]/i.test(html)) {
    return '<!doctype html><html><head>' + meta + '<title>' + escHtml(pg.title) + '</title>' + link + '</head><body>' + html + '</body></html>';
  }
  const add = (/<meta[^>]+name=["']?viewport/i.test(html) ? '' : meta) + link;
  if (!add) return html;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + add);
  return html.replace(/<html[^>]*>/i, (m) => m + '<head>' + add + '</head>');
}

// Ozet (model.json'a girer): yalniz id/baslik + icerik ozeti. HTML diskte, veri klasorunde.
function summarize(p, layerCss = [], layerHash) {
  const hashPages = [];
  const pages = p.pages.map((pg) => {
    const title = pg.title.trim();
    const page = { id: pg.id, title: title.slice(0, LIMITS.title) };
    const fields = [pg.id, pg.title, pg.html];
    if (pg.path) { page.path = pg.path; fields.push(pg.path); }
    if (pg.variantOf !== undefined) page.variantOf = pg.variantOf;
    const rawLabel = typeof pg.stateLabel === 'string' ? pg.stateLabel.trim() : '';
    if (rawLabel) page.stateLabel = rawLabel;
    else if (pg.variantOf !== undefined) page.stateLabel = title.slice(0, STATE_LABEL_LIMIT);
    if (page.variantOf !== undefined || page.stateLabel !== undefined) {
      fields.push({ variantOf: page.variantOf, stateLabel: page.stateLabel });
    }
    const rawGroup = typeof pg.group === 'string' ? pg.group.trim() : '';
    if (rawGroup) { page.group = rawGroup.slice(0, GROUP_LIMIT); fields.push({ group: page.group }); }
    if (pg.device && DEVICES.has(pg.device)) { page.device = pg.device; fields.push({ device: page.device }); }
    hashPages.push(fields);
    return page;
  });
  const fields = [p.css || '', hashPages];
  if (layerCss.length) fields.push(layerCss.map(({ id, css, locked }) => [id, css, Boolean(locked)]));
  if (layerHash) fields.push(layerHash);
  const hash = sha1(fields);
  return { hash, pages };
}

const sha1 = (value) => crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');

const VOID_TAGS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const RAW_TAGS = new Set('script style title textarea xmp iframe noembed noframes noscript plaintext'.split(' '));

// Find actual attributes, skipping comments, quoted values and raw-text elements.
function* htmlTags(html) {
  const start = /<!--|<!\[CDATA\[|<\/?([a-z][^\s/<>"']*)|<[!?]/gi;
  const tail = /(?:[^<>"']|"[^"]*"|'[^']*')*>/y;
  for (let m; (m = start.exec(html));) {
    if (m[0] === '<!--' || m[0] === '<![CDATA[') {
      const end = m[0] === '<!--' ? /--!?>/g : /\]\]>/g;
      end.lastIndex = start.lastIndex;
      if (!end.test(html)) break;
      start.lastIndex = end.lastIndex;
      continue;
    }
    tail.lastIndex = start.lastIndex;
    const rest = tail.exec(html);
    if (!rest) continue;
    start.lastIndex = tail.lastIndex;
    if (!m[1]) continue;
    const name = m[1].toLowerCase();
    const closing = m[0][1] === '/';
    let slash = rest[0].endsWith('/>');
    const attrs = new Map();
    if (!closing) {
      const attribute = /([^\t\n\f\r />"'=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g;
      for (const a of rest[0].matchAll(attribute)) {
        if (a[4] && a.index + a[0].length === rest[0].length - 1) slash = false;
        const key = a[1].toLowerCase();
        if (key !== 'data-tuval' && key !== 'class') continue;
        if (!attrs.has(key)) attrs.set(key, {
          value: a[2] ?? a[3] ?? a[4] ?? '', quote: a[2] !== undefined ? '"' : a[3] !== undefined ? "'" : '',
          start: rest.index + a.index, end: rest.index + a.index + a[0].length,
        });
      }
    }
    yield { name, closing, selfClosing: !closing && (VOID_TAGS.has(name) || slash), slash, attrs, start: m.index, end: start.lastIndex };
    if (!closing && RAW_TAGS.has(name)) {
      if (name === 'plaintext') break;
      const end = new RegExp('</' + name + '(?=[\\s/>])', 'ig');
      end.lastIndex = start.lastIndex;
      const close = end.exec(html);
      if (!close) break;
      start.lastIndex = close.index;
    }
  }
}

function htmlTargets(html) {
  const targets = new Set();
  for (const tag of htmlTags(html)) {
    const target = tag.attrs.get('data-tuval')?.value;
    if (target && TARGET_ID.test(target)) targets.add(target);
  }
  return targets;
}

function missingLockedTargets(basePages, lockedLayers, activeLayers = lockedLayers) {
  const targets = new Map(basePages.map((pg) => [pg.id, htmlTargets(pg.html)]));
  const allTargets = new Set([...targets.values()].flatMap((page) => [...page]));
  for (const layer of activeLayers || []) {
    if (layer.enabled === false) continue;
    for (const patch of layer.patches || []) {
      if (!HTML_OPS.has(patch.op)) continue;
      const provided = htmlTargets(patch.html);
      for (const t of provided) {
        allTargets.add(t);
        if (patch.page && targets.has(patch.page)) targets.get(patch.page).add(t);
        else if (!patch.page) for (const set of targets.values()) set.add(t);
      }
    }
  }
  const missing = [];
  for (const { id, label, enabled, locked, patches } of lockedLayers) {
    if (!locked || enabled === false) continue;
    for (const { page, target } of patches || []) {
      const available = page ? targets.get(page) : allTargets;
      if (!available?.has(target)) missing.push({ layerId: id, label, target, page: page || '*' });
    }
  }
  return missing;
}

function applyHtmlPatch(html, patch, maxBytes = Infinity) {
  return applyHtmlPatchDetailed(html, patch, maxBytes).html;
}

function applyHtmlPatchDetailed(html, patch, maxBytes = Infinity, { protectTargets } = {}) {
  const blockedLocked = new Set();
  let applied = 0;
  if (!html.includes(patch.target)) return { html, applied, blockedLocked: [] };
  const edits = [];
  const isClass = CLASS_OPS.has(patch.op);
  const protectedStarts = patch.op === 'replaceInner' && protectTargets?.size ? new Map() : null;
  const open = new Map();
  for (const tag of htmlTags(html)) {
    const target = tag.attrs.get('data-tuval')?.value;
    const matching = target === patch.target;
    if (protectedStarts && protectTargets.has(target)) protectedStarts.set(target, tag.start);
    if (isClass) {
      if (!matching) continue;
      const attr = tag.attrs.get('class');
      const classes = (attr?.value || '').split(/[\t\n\f\r ]+/).filter(Boolean);
      const hasClass = classes.includes(patch.className);
      // The class patch applies even if the element already has the desired class state.
      if (hasClass === (patch.op === 'addClass')) { applied++; continue; }
      const next = hasClass ? classes.filter((c) => c !== patch.className) : [...classes, patch.className];
      const insert = tag.end - (tag.slash ? 2 : 1);
      const quote = attr?.quote || '"';
      const value = next.join(' ').replaceAll(quote, quote === '"' ? '&quot;' : '&#39;');
      edits.push({ start: attr?.start ?? insert, end: attr?.end ?? insert, text: (attr ? '' : ' ') + 'class=' + quote + value + quote });
      continue;
    }
    if (tag.selfClosing) continue;
    if (!open.has(tag.name)) open.set(tag.name, []);
    const stack = open.get(tag.name);
    if (!tag.closing) { stack.push(matching ? tag.end : null); continue; }
    const innerStart = stack.pop();
    if (innerStart == null) continue;
    if (protectedStarts?.size) {
      // Tag offsets let us check the inner HTML without rescanning nested containers.
      let blocked = false;
      for (const [protectedTarget, start] of protectedStarts) {
        if (start < innerStart) continue;
        blockedLocked.add(protectedTarget);
        blocked = true;
      }
      if (blocked) continue;
    }
    const start = patch.op === 'append' ? tag.start : innerStart;
    const end = patch.op === 'prepend' ? innerStart : tag.start;
    edits.push({ start, end, text: patch.html });
  }
  if (!edits.length) return { html, applied, blockedLocked: [...blockedLocked] };
  edits.sort((a, b) => a.start - b.start);
  const chunks = [];
  let cursor = 0, total = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue; // An outer replaceInner replaces its matching descendants too.
    const before = html.slice(cursor, edit.start);
    total += bytes(before) + bytes(edit.text);
    if (total > maxBytes) throw layerSizeError();
    chunks.push(before, edit.text);
    cursor = edit.end;
    applied++;
  }
  const rest = html.slice(cursor);
  if (total + bytes(rest) > maxBytes) throw layerSizeError();
  chunks.push(rest);
  return { html: chunks.join(''), applied, blockedLocked: [...blockedLocked] };
}

// CSS delimiters inside strings, comments, selector brackets and functions do not split rules.
const CSS_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{},;:]/g;
const CUSTOM_PROPERTY = /^--(?:[\w-]|[^\x00-\x7f]|\\(?:[0-9a-f]{1,6}\s?|[^\r\n\f]))+$/iu;
function* cssDelimiters(css) {
  let parens = 0, brackets = 0;
  for (const m of css.matchAll(CSS_TOKEN)) {
    switch (m[0]) {
      case '(': parens++; break;
      case ')': parens = Math.max(0, parens - 1); break;
      case '[': brackets++; break;
      case ']': brackets = Math.max(0, brackets - 1); break;
      default: if (!parens && !brackets && m[0].length === 1) yield m;
    }
  }
}

function cssSelectors(text) {
  const selectors = [];
  let start = 0;
  for (const m of cssDelimiters(text)) {
    if (m[0] !== ',') continue;
    selectors.push(text.slice(start, m.index).trim());
    start = m.index + 1;
  }
  selectors.push(text.slice(start).trim());
  return selectors;
}

function cssFamily(property) {
  if (/^border-.*radius$/.test(property)) return 'border-radius';
  if (/^(gap|row-gap|column-gap)$/.test(property)) return 'gap';
  if (/^(inset|top|right|bottom|left)$/.test(property)) return 'inset';
  return /^(background|border|margin|padding|font|outline)/.exec(property)?.[0] || property;
}

function cssDefinitions(css) {
  const definitions = new Map();
  if (!css) return definitions;
  const blocks = [];
  let start = 0, colon = -1, valueBraces = 0;
  const clean = (text) => text.replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g,
    (token) => token.startsWith('/*') ? '' : token).trim();
  for (const m of cssDelimiters(css)) {
    const token = m[0];
    if (valueBraces) {
      if (token === '{') valueBraces++;
      if (token === '}') valueBraces--;
      continue;
    }
    if (token === ':' && colon < 0) colon = m.index;
    const block = blocks.at(-1);
    if (token === '{') {
      if (block && colon >= start && CUSTOM_PROPERTY.test(clean(css.slice(start, colon)))) {
        valueBraces++;
        continue;
      }
      const rule = clean(css.slice(start, m.index));
      const selectors = rule.startsWith('@') ? block || [] : cssSelectors(rule);
      blocks.push(selectors);
    }
    if ((token === ';' || token === '}') && block && colon >= start) {
      const property = clean(css.slice(start, colon));
      const important = /!\s*important\b/i.test(clean(css.slice(colon + 1, m.index)));
      const define = (key, familyKey) => {
        if (!definitions.has(familyKey)) definitions.set(familyKey, { key, important: false, normal: false });
        const definition = definitions.get(familyKey);
        if (important) definition.important = true;
        else definition.normal = true;
      };
      if (CUSTOM_PROPERTY.test(property)) define(property, property);
      else if (/^-?[a-z][\w-]*$/i.test(property)) {
        const name = property.toLowerCase();
        const family = cssFamily(name);
        for (const selector of block) {
          if (!selector) continue;
          const normalized = selector.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\s*[>+~]\s*|\s+/g,
            (token) => token[0] === '"' || token[0] === "'" ? token : token.trim() || ' ');
          define(normalized + ':' + name, normalized + ':' + family);
        }
      }
    }
    if (token === '}') blocks.pop();
    if (token === '{' || token === '}' || token === ';') { start = m.index + 1; colon = -1; }
  }
  return definitions;
}

const patchScope = (patch) => (patch.page || '*') + ':' + patch.target;
const patchScopesOverlap = (a, b) => a.target === b.target && (!a.page || !b.page || a.page === b.page);

function analyzeLayers(basePages, layers) {
  const conflicts = [], dependencies = [];
  const active = layers.filter((layer) => layer.enabled !== false).map((layer) => ({
    layer,
    replaces: (layer.patches || []).filter((p) => p.op === 'replaceInner'),
    classes: (layer.patches || []).filter((p) => CLASS_OPS.has(p.op)),
    css: cssDefinitions(layer.css),
  }));
  for (const [i, a] of active.entries()) {
    for (const b of active.slice(i + 1)) {
      const lockedConflict = Boolean(a.layer.locked || b.layer.locked);
      const recorded = new Set();
      const record = (kind, scope) => {
        const key = kind + ':' + scope;
        if (recorded.has(key)) return;
        recorded.add(key);
        conflicts.push({ a: a.layer.id, b: b.layer.id, scope, kind, lockedConflict });
      };
      for (const patch of a.replaces) {
        if (b.replaces.some((other) => patchScopesOverlap(patch, other))) record('dom_replace', patchScope(patch));
      }
      if (lockedConflict) {
        for (const patch of a.classes) {
          for (const other of b.classes) {
            if (patch.op !== other.op && patch.className === other.className && patchScopesOverlap(patch, other)) {
              record('dom_class_conflict', patchScope(patch.page ? patch : other) + ':' + patch.className);
            }
          }
        }
      }
      // Keep one representative CSS overlap per pair, giving !important overrides precedence.
      const smaller = a.css.size <= b.css.size ? a.css : b.css;
      const larger = smaller === a.css ? b.css : a.css;
      const mixedLocks = Boolean(a.layer.locked) !== Boolean(b.layer.locked);
      const lockedCss = a.layer.locked ? a.css : b.css;
      const unlockedCss = a.layer.locked ? b.css : a.css;
      let overlap, override;
      for (const [familyKey, definition] of smaller) {
        const other = larger.get(familyKey);
        if (!other) continue;
        const scope = (definition.key === other.key ? definition.key : familyKey).slice(0, 200);
        overlap ??= scope;
        if (mixedLocks && unlockedCss.get(familyKey).important && lockedCss.get(familyKey).normal) {
          override = scope;
          break;
        }
        if (!mixedLocks) break;
      }
      if (override) record('css_important_override', override);
      else if (overlap) record('css_overlap', overlap);
    }
  }
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const baseTargets = new Map(basePages.map((pg) => [pg.id, htmlTargets(pg.html)]));
  const providers = new Map();
  for (const layer of layers) {
    const reported = new Set();
    const report = (dependsOn, reason) => {
      if (reported.has(dependsOn)) return;
      reported.add(dependsOn);
      dependencies.push({ layerId: layer.id, dependsOn, reason });
    };
    for (const id of layer.requires || []) {
      const dependency = byId.get(id);
      if (!dependency || dependency.enabled === false) report(id, dependency ? 'disabled' : 'missing');
    }
    if (layer.enabled === false) {
      for (const patch of layer.patches || []) {
        if (!HTML_OPS.has(patch.op)) continue;
        for (const target of htmlTargets(patch.html)) {
          if (!providers.has(target)) providers.set(target, []);
          providers.get(target).push({ id: layer.id, page: patch.page });
        }
      }
      continue;
    }
    for (const patch of layer.patches || []) {
      for (const provider of providers.get(patch.target) || []) {
        const missing = basePages.some((pg) => (!patch.page || patch.page === pg.id) &&
          (!provider.page || provider.page === pg.id) && !baseTargets.get(pg.id).has(patch.target));
        if (missing) report(provider.id, 'disabled');
      }
    }
  }
  return { conflicts, dependencies };
}

function layerSizeError() {
  return Object.assign(new RangeError('Birleştirilmiş prototip boyut sınırını aşıyor'), { code: 'LAYER_INVALID' });
}

function composePrototype(baseProto, layers) {
  const analysis = analyzeLayers(baseProto.pages, layers);
  analysis.lockWarnings = [];
  const blockedAncestors = new Set();
  const lockedHits = new Map();
  const active = layers.filter((layer) => layer.enabled !== false);
  const lockedLayers = active.filter((layer) => layer.locked);
  for (const layer of lockedLayers) {
    for (const patch of layer.patches || []) {
      const key = layer.id + ':' + (patch.page || '*') + ':' + patch.target;
      if (!lockedHits.has(key)) lockedHits.set(key, { layerId: layer.id, target: patch.target, page: patch.page || '*', hits: 0 });
    }
  }
  const locked = new Set(lockedLayers.map((layer) => layer.id));
  const orderedPatches = [...active.filter((layer) => !layer.locked), ...lockedLayers];
  const prioritized = new Set();
  for (const { a, b } of analysis.conflicts) {
    if (locked.has(a) !== locked.has(b)) prioritized.add(locked.has(a) ? a : b);
  }
  const stylesheetOrder = [...active.filter((l) => !prioritized.has(l.id)), ...active.filter((l) => prioritized.has(l.id))];
  const layerCss = stylesheetOrder.filter((layer) => layer.css?.trim()).map(({ id, css, locked }) => ({ id, css, locked: Boolean(locked) }));
  const css = baseProto.css || '';
  let total = bytes(css) + layerCss.reduce((sum, sheet) => sum + bytes(sheet.css), 0);
  const pages = baseProto.pages.map((pg) => {
    const owners = new Map();
    for (const layer of lockedLayers) {
      for (const patch of layer.patches || []) {
        if (patch.page && patch.page !== pg.id) continue;
        if (!owners.has(patch.target)) owners.set(patch.target, new Set());
        owners.get(patch.target).add(layer.id);
      }
    }
    const protectTargets = new Set(owners.keys());
    let html = pg.html;
    for (const layer of orderedPatches) {
      for (const patch of layer.patches || []) {
        if (patch.page && patch.page !== pg.id) continue;
        if (patch.op === 'replaceInner' && !layer.locked && protectTargets.has(patch.target)) continue;
        const result = applyHtmlPatchDetailed(html, patch, LIMITS.totalBytes - total, layer.locked ? undefined : { protectTargets });
        html = result.html;
        for (const target of result.blockedLocked) {
          for (const a of owners.get(target)) {
            const scope = patchScope(patch);
            const key = a + ':' + layer.id + ':' + scope;
            if (blockedAncestors.has(key)) continue;
            blockedAncestors.add(key);
            analysis.conflicts.push({ a, b: layer.id, scope, kind: 'dom_ancestor_lock', lockedConflict: true });
          }
        }
        if (layer.locked && result.applied > 0) {
          const hit = lockedHits.get(layer.id + ':' + (patch.page || '*') + ':' + patch.target);
          if (hit) hit.hits += result.applied;
        }
      }
    }
    total += bytes(html);
    if (total > LIMITS.totalBytes) throw layerSizeError();
    return { ...pg, html };
  });
  for (const entry of lockedHits.values()) {
    if (entry.hits === 0) {
      analysis.lockWarnings.push({ layerId: entry.layerId, target: entry.target, page: entry.page, reason: 'target_missing' });
    }
  }
  const baseHash = summarize(baseProto).hash;
  const layerHash = sha1([baseHash, layers]);
  const summary = summarize({ pages, css }, layerCss, layerHash);
  return { pages, css, layerCss, summary, analysis };
}

// Oturumun prototip klasoru (veri klasoru icinde; oturum kimligi yol parcasi olmaz).
function dirFor(dataDir, sid) {
  return path.join(dataDir, 'prototip', crypto.createHash('sha1').update(String(sid)).digest('hex').slice(0, 24));
}

// Her tasarim surumu kendi klasorunde: <oturum>/<ozet>/ (gecmis surumler karsilastirilabilsin, onaylanan saklansin).
// Ayni ozet zaten varsa yeniden yazilmaz. Gecici klasore yazilip yer degistirilir (yarim surum gorunmesin).
const HASH_DIR = /^[0-9a-f]{40}$/;
function versionDir(dataDir, sid, hash) {
  if (!HASH_DIR.test(String(hash))) throw new Error('gecersiz surum');
  return path.join(dirFor(dataDir, sid), hash);
}
function loadLayerState(dataDir, sid, hash) {
  const file = path.join(dirFor(dataDir, sid), LAYER_STATE_FILE);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (!hash && e.code === 'ENOENT') return null; throw e; }
  if (!hash || state.hash === hash) return { base: state.base, layers: state.layers };
  if (state.previous?.hash === hash) return { base: state.previous.base, layers: state.previous.layers };
  throw new Error('Kayıtlı katman durumu prototip sürümüyle eşleşmiyor');
}
function saveLayerState(dataDir, sid, base, layers, hash, previousHash) {
  const root = dirFor(dataDir, sid);
  fs.mkdirSync(root, { recursive: true });
  const previous = previousHash ? { ...loadLayerState(dataDir, sid, previousHash), hash: previousHash } : undefined;
  const tmp = path.join(root, '.katman-' + crypto.randomUUID());
  try {
    // Keep the preceding state readable if the service stops before model.json commits.
    fs.writeFileSync(tmp, JSON.stringify({ base, layers, hash, previous }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(root, LAYER_STATE_FILE));
  } finally { fs.rmSync(tmp, { force: true }); }
}
function clearLayerState(dataDir, sid) {
  fs.rmSync(path.join(dirFor(dataDir, sid), LAYER_STATE_FILE), { force: true });
}

function materialize(dataDir, sid, p, hash) {
  const root = dirFor(dataDir, sid);
  fs.mkdirSync(root, { recursive: true });
  migrateFlat(dataDir, sid);
  const dir = versionDir(dataDir, sid, hash);
  if (fs.existsSync(dir)) return dir;
  const tmp = path.join(root, '.yeni-' + process.pid + '-' + Date.now());
  fs.mkdirSync(tmp);
  try {
    const hasCss = Boolean(p.css && p.css.trim());
    if (hasCss) fs.writeFileSync(path.join(tmp, CSS_FILE), p.css, { flag: 'wx' });
    const layerCss = p.layerCss || [];
    for (const { id, css } of layerCss) fs.writeFileSync(path.join(tmp, layerCssFile(id)), css, { flag: 'wx' });
    for (const pg of p.pages) fs.writeFileSync(path.join(tmp, pg.id + '.html'), pageDocument(pg, hasCss, layerCss), { flag: 'wx' });
    fs.renameSync(tmp, dir);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return dir;
}
// Sprint 7 duz klasor (sayfalar dogrudan <oturum>/ altinda) -> <oturum>/<ozet>/ : yalniz tek bir surum vardi.
function migrateFlat(dataDir, sid, hash) {
  const root = dirFor(dataDir, sid);
  let names; try { names = fs.readdirSync(root); } catch { return; }
  const flat = names.filter((n) => /\.(html|css)$/.test(n));
  if (!flat.length || !hash) return;
  const dir = versionDir(dataDir, sid, hash);
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir);
  for (const n of flat) fs.renameSync(path.join(root, n), path.join(dir, n));
}
// Tutulacak surumler disindaki klasorleri siler (yalniz ozet bicimli adlar).
function prune(dataDir, sid, keep) {
  const root = dirFor(dataDir, sid);
  let names; try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) if (HASH_DIR.test(n) && !keep.has(n)) fs.rmSync(path.join(root, n), { recursive: true, force: true });
}

// --- Ajanin tasarim taslagi klasoru ---
// Kabuk yolu (plan.js --json '<...>') buyuk HTML tasiyamaz (tek arguman Linux'ta 128 KB, Windows'ta 32 KB; tek tirnak
// yasagi gercek metinle catisir). Ajan sayfalari normal Write araciyla bu klasore yazar; plan yalniz sayfa listesini tasir.
// Klasor Tuval veri klasorundedir (proje disi). Kapi istisnasi YALNIZ bu klasordeki <sayfa-id>.html ve ortak.css icindir.
const DRAFT_CSS = 'ortak.css';
const DRAFT_NAME = /^(?:[a-z0-9][a-z0-9-]{0,39}\.html|ortak\.css|plan\.json)$/;
const PLAN_FILE = 'plan.json'; // plan JSON'u da buraya yazilabilir: kabuk tirnagi/kesme isareti sorunu olmaz
function draftDirFor(dataDir, sid) {
  return path.join(dataDir, 'tasarim-taslak', crypto.createHash('sha1').update(String(sid)).digest('hex').slice(0, 24));
}
function ensureDraftDir(dataDir, sid) {
  const d = draftDirFor(dataDir, sid);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
// Taslak klasoru ve ustu (tasarim-taslak) gercek klasor olmali; hicbiri symlink/junction ile baska yere (or. projeye)
// yonlenmemeli: gercek yol, veri klasorunun gercek yolu + tasarim-taslak/<ozet> ile birebir ayni olmali.
function draftChainOk(dataDir, dir) {
  for (const d of [path.dirname(dir), dir]) { const st = fs.lstatSync(d); if (!st.isDirectory() || st.isSymbolicLink()) return false; }
  return fs.realpathSync(dir) === path.join(fs.realpathSync(dataDir), 'tasarim-taslak', path.basename(dir));
}
// Yazma hedefi bu oturumun taslak klasorunde, izinli adla, symlink olmadan mi? Supheli her durumda false (kapiya gider).
function isDraftWrite(dataDir, sid, filePath) {
  try {
    if (typeof filePath !== 'string' || !filePath || filePath.length > 1000 || /[\0]/.test(filePath)) return false;
    if (!path.isAbsolute(filePath)) return false;
    if (filePath.split(/[\\/]/).includes('..')) return false; // ust dizin parcasi hic kabul edilmez
    const target = path.resolve(filePath);
    if (target !== path.normalize(filePath).replace(/[\\/]+$/, '')) return false; // .. ya da garip bicim
    const dir = draftDirFor(dataDir, sid);
    if (path.dirname(target) !== dir) return false; // yalniz klasorun kendisi, alt klasor yok
    if (!DRAFT_NAME.test(path.basename(target)) || WIN_RESERVED.test(path.basename(target).replace(/\.[a-z]+$/, ''))) return false;
    if (!draftChainOk(dataDir, dir)) return false;
    try {
      const st = fs.lstatSync(target);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) return false; // symlink/hardlink ile proje dosyasina yazilmasin
    } catch (e) { if (e.code !== 'ENOENT') return false; }
    return true;
  } catch { return false; }
}
// Taslak klasorunden guvenli okuma: zincir symlink/junction degil, dosya symlink/hardlink degil, ayni tanitici ile
// denetlenip okunur (adla yeniden acma yarisi yok; destekleyen sistemde symlink izlenmez), boyut sinirli.
function readDraftFile(dataDir, sid, name, maxBytes) {
  if (!DRAFT_NAME.test(name)) throw new Error('taslak dosya adi gecersiz: ' + name);
  const dir = draftDirFor(dataDir, sid);
  let chain = false; try { chain = draftChainOk(dataDir, dir); } catch { /* yok */ }
  if (!chain) throw new Error('Tasarim taslak klasoru yok ya da gecersiz (symlink/junction): ' + dir);
  const f = path.join(dir, name);
  const lst = fs.lstatSync(f);
  if (lst.isSymbolicLink()) throw new Error('taslak dosyasi symlink: ' + name);
  if (!lst.isFile()) throw new Error('taslak dosyasi gecersiz (dosya degil): ' + name); // FIFO/aygit acilirken bloklamasin
  const fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new Error('taslak dosyasi gecersiz (bag): ' + name);
    if (st.size > maxBytes) throw new Error('taslak dosyasi cok buyuk: ' + name);
    const buf = Buffer.alloc(st.size); let off = 0;
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
    return buf.subarray(0, off).toString('utf8');
  } finally { fs.closeSync(fd); }
}
// Plan prototipinde html'i verilmemis sayfalari taslak klasorunden doldurur. Eksik dosya acik hata verir.
function loadDraft(dataDir, sid, proto) {
  if (!proto || typeof proto !== 'object' || !Array.isArray(proto.pages)) return proto;
  if (!proto.pages.some((pg) => pg && typeof pg === 'object' && pg.html == null)) return proto;
  if (proto.pages.length > LIMITS.pages) return proto; // dogrulama hatasini sunucu verir; dosya okunmaz
  const dir = draftDirFor(dataDir, sid);
  let chain = false; try { chain = draftChainOk(dataDir, dir); } catch { /* yok */ }
  if (!chain) throw new Error('Tasarim taslak klasoru yok ya da gecersiz (symlink/junction): ' + dir);
  let total = 0;
  const read = (name) => {
    const txt = readDraftFile(dataDir, sid, name, LIMITS.pageBytes);
    total += Buffer.byteLength(txt); if (total > LIMITS.totalBytes) throw new Error('taslak toplam boyutu asildi');
    return txt;
  };
  const out = Object.assign({}, proto, { pages: proto.pages.map((pg) => {
    if (!pg || typeof pg !== 'object' || pg.html != null) return pg;
    if (!okPageId(pg.id)) return pg; // dogrulama hatasini sunucu verir
    try { return Object.assign({}, pg, { html: read(pg.id + '.html') }); }
    catch (e) { throw new Error('Tasarim sayfasi bulunamadi: ' + path.join(dir, pg.id + '.html') + ' (once Write ile bu dosyaya yaz) [' + (e.code || e.message) + ']'); }
  }) });
  if (out.css == null) { try { out.css = read(DRAFT_CSS); } catch { /* ortak CSS istege bagli */ } }
  return out;
}

// Karsilastirma metni: Turkce I/i katlanir (CSS uppercase lang'a gore İ/I uretir), bosluk ve noktalama yok sayilir
// (bitisik rozet "CheesecakeYENI" = "Cheesecake YENİ"; ’ = '). Yalniz yaprak benzeri kisa metinler: yakalama metni 60
// karakterde keser, kapsayici ogelerin birlesik metni hicbir zaman eslesmez (gercek ajan uygulamasinda olculdu).
const foldText = (t) => String(t || '').toLocaleLowerCase('tr').replace(/[ıİI]/g, 'i').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const inside = (o, e) => [o.x, o.y, o.w, o.h, e.x, e.y, e.w, e.h].every(Number.isFinite)
  && o.x >= e.x - 1 && o.y >= e.y - 1 && o.x + o.w <= e.x + e.w + 1 && o.y + o.h <= e.y + e.h + 1;
function missingTexts(designEls, appEls, opts = {}) {
  const approvedSet = opts.approvedTargets == null ? null : new Set(opts.approvedTargets);
  const appAll = appEls.map((e) => foldText(e.text)).join('\u0000');
  const out = []; const seen = new Set();
  for (const e of designEls) {
    if (approvedSet && e.tv && !approvedSet.has(e.tv)) continue;
    const raw = String(e.text || '');
    if (raw.length >= 60) continue; // kesilmis kapsayici metni
    const t = foldText(raw);
    if (t.length < 3 || seen.has(t)) continue; seen.add(t);
    // Kapsayici: kutusu icinde metnini iceren daha kisa bir oge varsa (yaprak ogeler zaten ayrica denetlenir) atla.
    // Yalniz metin icermesi yetmez: "Projelerimi gör" menudeki "Projeler"i icerir ama onun kapsayicisi degildir.
    if (designEls.some((o) => o !== e && o.text && o.text.length < raw.length && raw.includes(o.text) && foldText(o.text).length >= 3 && inside(o, e))) continue;
    if (!appAll.includes(t)) out.push({ text: raw.slice(0, 80), tag: e.tag, target: e.tv || null });
    if (out.length >= 25) break;
  }
  return out;
}

module.exports = {
  missingTexts, foldText, PLAN_FILE, readDraftFile, LIMITS, PAGE_ID, CSS_FILE, CSP, validate, pageDocument, summarize,
  dirFor, materialize, versionDir, migrateFlat, prune, okPageId, okPath, DRAFT_CSS, draftDirFor, ensureDraftDir,
  isDraftWrite, loadDraft, applyHtmlPatch, applyHtmlPatchDetailed, missingLockedTargets, analyzeLayers, composePrototype, LAYER_STATE_FILE, loadLayerState,
  saveLayerState, clearLayerState,
};
