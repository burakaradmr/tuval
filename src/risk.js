'use strict';
// Plan risk sınıflandırması (saf, salt okur). Yalnız "dusuk" plan otomatik onay politikasına uygundur.
// Fail-closed: emin olunamayan her durum otomatik onaya UYGUN DEĞİL sayılır.
// Seviyeler: dusuk | belirsiz (dosya bildirmeyen öğe: yazması denetlenemez) | yuksek.

const MAX_DOSYA = 4; // toplam farklı dosya sınırı (küçük iş)
const MAX_OGE_DOSYA = 8; // öğe başına dosya sınırı

// Hassas yollar: sır, bağımlılık/kilit, derleme-CI, kapı/eklenti kendisi, git, betikler.
const HASSAS = [
  /(^|\/)\.env(\.|$)/i, /\.(pem|key|p12|pfx|crt|cer)$/i, /(^|\/)id_(rsa|ed25519|ecdsa)/i,
  /(^|\/)package(-lock)?\.json$/i, /(^|\/)(yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/i,
  /(^|\/)\.github\//i, /(^|\/)\.gitlab-ci\.yml$/i, /(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$/i,
  /(^|\/)\.git(\/|$)/i, /(^|\/)\.git(ignore|attributes|modules)$/i,
  /(^|\/)\.claude(\/|$)/i, /(^|\/)\.mcp\.json$/i, /(^|\/)(hooks?|plugins?)\//i,
  /(^|\/)(settings|config)[^/]*\.(json|ya?ml|toml)$/i,
  /(^|\/)(secrets?|credentials?)[^/]*$/i, /\.(sh|ps1|bat|cmd)$/i,
  // Kapının/eklentinin kendi kodu: yazılırsa sonraki çağrıda kapı devre dışı kalabilir (DeepSeek denetimi B1).
  /(^|\/)src\/(server|hook|agy-hook|risk|mcp|plan|plan-core|common|ui|uygulama|onizleme|install[^/]*|etkinlestir)\.(js|html|mjs)$/i,
  /(^|\/)(scripts?|bin|antigravity|omp|claude-codex|skills|deepseek)\//i,
  // Çalıştırılan yapılandırma / derleme dosyaları (B2): sonraki build/install kodu çalıştırır.
  /(^|\/)\.(npmrc|yarnrc(\.yml)?|envrc|nvmrc|editorconfig)$/i, /(^|\/)(\.vscode|\.devcontainer|\.husky)\//i,
  /(^|\/)(makefile|justfile|rakefile|taskfile\.ya?ml|procfile)$/i, /\.gradle(\.kts)?$/i,
  /(^|\/)(pyproject\.toml|setup\.(py|cfg)|requirements[^/]*\.txt|pipfile|cargo\.toml|go\.mod|gemfile|pom\.xml|composer\.json|build\.rs)$/i,
  /(^|\/)[^/]*(config|rc)\.(c|m)?(js|ts)$/i, /(^|\/)\.[a-z]+rc(\.(c|m)?js|\.json|\.ya?ml)?$/i,
];
const SILME = /\b(sil|silin|silme|siler|kald[ıi]r|temizle|yeniden adland[ıi]r|ta[şs][ıi]|delete|remove|drop|rename|truncate|migrat)/i;

function genis(p) { return typeof p === 'string' && (p.includes('*') || p.endsWith('/')); }

function planRisk(decisions) {
  const ds = Array.isArray(decisions) ? decisions : [];
  if (!ds.length) return { seviye: 'yuksek', nedenler: ['plan boş'], dosyaSayisi: 0, otomatikUygun: false };
  const sert = [], belirsiz = [];
  const dosyalar = new Set();
  for (const d of ds) {
    const ad = d.title || d.targetId;
    const files = d.draw && Array.isArray(d.draw.files) ? d.draw.files : [];
    if (!files.length) { belirsiz.push('"' + ad + '" dosya bildirmemiş (yazması denetlenemez)'); continue; }
    if (files.length > MAX_OGE_DOSYA) sert.push('"' + ad + '" ' + files.length + ' dosya (öğe sınırı ' + MAX_OGE_DOSYA + ')');
    for (const f of files) {
      dosyalar.add(String(f));
      if (genis(f)) sert.push('geniş kapsam: ' + f);
      // Windows: sondaki nokta/boşluk yok sayılır; ters bölü eğik çizgiye çevrilir.
      const norm = String(f).split(String.fromCharCode(92)).join('/').replace(/[. ]+$/, '');
      if (HASSAS.some((re) => re.test(norm))) sert.push('hassas dosya: ' + f);
    }
    if (SILME.test((d.title || '') + ' ' + (d.text || ''))) sert.push('"' + ad + '" silme/taşıma/geçiş içeriyor olabilir');
  }
  if (dosyalar.size > MAX_DOSYA) sert.push(dosyalar.size + ' dosya (sınır ' + MAX_DOSYA + ')');
  const u = [...new Set(sert)].slice(0, 8), b = [...new Set(belirsiz)].slice(0, 4);
  const seviye = u.length ? 'yuksek' : b.length ? 'belirsiz' : 'dusuk';
  return { seviye, nedenler: u.concat(b), dosyaSayisi: dosyalar.size, otomatikUygun: seviye === 'dusuk' };
}

module.exports = { planRisk, MAX_DOSYA, MAX_OGE_DOSYA };
