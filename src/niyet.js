'use strict';
// Tuval dogal dil niyet algilayici (sifir harici bagimlilik, sifir API cagrisi).
// Kullanicinin "Tuval'de goster", "Tuval'i ac", "tasarimi Tuval'de hazirla", "plani Tuval'de inceleyelim"
// gibi dogal dil ifadelerini algilar; olumsuz ifadeleri ve sadece soru/bilgi cumlelerini ayirir.

const TR_MAP = {
  'ç': 'c', 'ğ': 'g', 'ı': 'i', 'İ': 'i', 'I': 'i',
  'ö': 'o', 'ş': 's', 'ü': 'u',
  'Ç': 'c', 'Ğ': 'g', 'Ö': 'o', 'Ş': 's', 'Ü': 'u',
};

function normalize(text) {
  const raw = String(text || '').slice(0, 2000);
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    out += TR_MAP[ch] || ch.toLowerCase();
  }
  return out
    .replace(/['’`´]/g, '')
    .replace(/[^a-z0-9\s/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Tuval kelimesinin gecisi (Turkce ekler dahil: tuval, tuvali, tuvale, tuvalde, tuvalden, tuvalin, tuvalle)
const TUVAL_WORD_RE = /\btuval(?:i|e|de|da|den|dan|in|un|le|la|imiz\w*)?\b/;

// Acik kapatma / pasife alma kaliplari (olumsuz veya durdurma niyeti)
const DEACTIVATE_PATTERNS = [
  /\btuval\w*\s+(?:kapat\w*|durdur\w*|pasif\w*|devre\s*disi\w*|iptal\w*|kald[ie]r\w*|kullanma\w*|gerek\w*\s*(?:yok|degil)|gerekmi\w*|olmadan|cik\w*|sonlandir\w*|birak\w*)/,
  /\b(?:kapat\w*|durdur\w*|pasif\w*|devre\s*disi\w*|cik\w*|sonlandir\w*)\s+\btuval\w*/,
  /\b(?:disable|deactivate|turn\s+off|stop|close|exit|pause|skip|without)\s+tuval\b/,
  /\btuval\b.*\b(?:off|disabled|passive|not\s+needed|no\s+longer\s+needed)\b/,
  /\btuval\w*\s+(?:acma\w*|gosterme\w*|baslatma\w*|gonderme\w*|cizme\w*|hazirlama\w*|inceleme\w*|tasarlama\w*)\b/,
  /\b(?:dont|do\s+not)\s+(?:use|open|show|run|start)\s+(?:in\s+)?tuval\b/,
  /\b(?:artik\s+)?tuval\w*\s+(?:lazim|gerek)\s+degil\b/,
  /\bpasif\s+mod\w*\s+(?:gec\w*|al\w*|don\w*)\b/,
];

// Acik aktivasyon fiil / eylem kokleri (Tuval kelimesiyle ayni cumlede veya yakininda)
const ACTIVATE_VERBS_RE = /\b(?:ac\w*|goster\w*|hazirla\w*|incele\w*|ciz\w*|tasarla\w*|gonder\w*|aktar\w*|baslat\w*|aktif\w*|etkin\w*|kullan\w*|gorelim|gor\w*|bakalim|planla\w*|sun\w*|calistir\w*|yayinla\w*|yapalim|gidelim|onayla\w*|at\b|atalim|getir\w*|acik\s+olsun|show\w*|open\w*|preview\w*|design\w*|review\w*|plan\w*|enable\w*|activate\w*|start\w*|use\b|using\b|render\w*|visualize\w*|inspect\w*)\b/;

// Yalnizca bilgi/soru soran (aktivasyon istemeyen) cumleler icin koruma
const QUESTION_ONLY_RE = /\b(?:tuval\s+nedir|tuval\s+nasil\s+calis|tuval\s+reposu|tuval\s+test|tuval\s+kodu|what\s+is\s+tuval|how\s+does\s+tuval)\b/;

// Dogrudan aktivasyon kaliplari (kisa/net emirler)
const DIRECT_ACTIVATE_RE = [
  /\btuval(?:de|da|e|i|le|la|\s+uzerinden|\s+ile)\b/,
  /\b(?:in|on|with|via|using|open|start|enable|activate)\s+tuval\b/,
  /\btuval\s+(?:ac|baslat|aktif|etkin|modu|onayi)\b/,
];

/**
 * Kullanici isteminden Tuval aktivasyon / pasiflestirme niyetini cikarir.
 * @param {string} prompt
 * @returns {{ intent: 'activate' | 'deactivate' | 'none', confidence: 'high' | 'medium' | 'low', reason: string }}
 */
function detectTuvalIntent(prompt) {
  const norm = normalize(prompt);
  if (!norm) return { intent: 'none', confidence: 'low', reason: 'bos' };

  // Once acik kapatma / olumsuzlama kaliplarini kontrol et (yanlis aktivasyonu onler).
  for (const re of DEACTIVATE_PATTERNS) {
    if (re.test(norm)) {
      return { intent: 'deactivate', confidence: 'high', reason: 'kapatma_kalibi' };
    }
  }

  // Tuval'e acik atif yoksa pasif kal (normal gelistirme islerine mudahale etme).
  if (!TUVAL_WORD_RE.test(norm)) {
    return { intent: 'none', confidence: 'low', reason: 'tuval_atfi_yok' };
  }

  // Sadece Tuval hakkinda bilgi soruluyorsa ve eylem yoksa aktive etme.
  if (QUESTION_ONLY_RE.test(norm) && !/\b(?:ac|goster|hazirla|incele|ciz|baslat|open|show|review)\b/.test(norm)) {
    return { intent: 'none', confidence: 'medium', reason: 'bilgi_sorusu' };
  }

  const hasVerb = ACTIVATE_VERBS_RE.test(norm);
  const hasDirect = DIRECT_ACTIVATE_RE.some((re) => re.test(norm));

  if (hasDirect && hasVerb) {
    return { intent: 'activate', confidence: 'high', reason: 'dogrudan_atif_ve_eylem' };
  }
  if (hasVerb) {
    return { intent: 'activate', confidence: 'high', reason: 'tuval_ve_eylem' };
  }
  if (hasDirect && /\b(?:tasarim\w*|plan\w*|ekran\w*|arayuz\w*|prototip\w*|sayfa\w*|ui|ux|mockup|wireframe|layout)\b/.test(norm)) {
    return { intent: 'activate', confidence: 'medium', reason: 'tuval_ve_tasarim_baglami' };
  }

  return { intent: 'none', confidence: 'low', reason: 'eylem_belirsiz' };
}

module.exports = { normalize, detectTuvalIntent };
