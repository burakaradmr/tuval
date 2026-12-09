'use strict';
// Onay sonrasi sapma denetimi (beyin firtinasi A): onayli plan ogeleri ile gercekte yazilan dosyalari eslestirir.
// SALT OKUR: kapiya (evalGate/scopeCheck) dokunmaz, yeni `deny` uretmez.
// Durumlar: yapildi | dokunulmadi | kapsamsiz (ogede files yok, dogrulanamaz).
// "Plan disi" bir hata degil bilgidir. Bash ile yazilanlar hook'ta dosya olarak gorunmez; git deposunda servis onay
// anindaki durumla karsilastirip degisen dosyalari "git_degisiklik"/"plan_disi_degisiklik" olayi olarak yazar
// (TESPIT, engelleme degil). Git yoksa Bash yazmalari dogrulanamayan sayacinda kalir.

const TEST_RE = /(node\s+--test|npm\s+(run\s+)?test|npx\s+(vitest|jest)|vitest|jest|pytest|go\s+test|cargo\s+test|dotnet\s+test|mocha)/i;
function govde(p) { const b = String(p).split('/').pop().replace(/\*+/g, ''); const i = b.indexOf('.'); return (i > 0 ? b.slice(0, i) : b).toLowerCase(); }

// Kapsam matrisi: hangi arac hangi kaniti uretir (panel bunu acikca soylemeli; sessizce eksik gostermemeli).
const KAPSAM = [
  { arac: 'Write / Edit / MultiEdit / NotebookEdit', olay: 'write_done', dosya: 'evet', icerik: 'sha256 + bayt', not: 'Kapidan gecer, files kapsamina gore denetlenir.' },
  { arac: 'Bash / PowerShell', olay: 'bash_done', dosya: 'yalniz bashEditDiff varsa (en fazla 5 dosya)', icerik: 'sha256 + bayt (varsa)', not: 'Aksi halde yazdiklari gorunmez: dogrulanamadi sayilir.' },
  { arac: 'Bash / PowerShell (git deposu)', olay: 'git_degisiklik / plan_disi_degisiklik', dosya: 'evet (onay anina gore git status + HEAD farki)', icerik: 'yok', not: 'Sonradan tespit: engellemez; .gitignore dosyalari ve degisikligin kaynagi (ajan/kullanici) gorulmez.' },
  { arac: 'mcp__* araclari', olay: 'write_done (dosyasiz)', dosya: 'hayir', icerik: 'yok', not: 'Yazma kapsami belirsiz: dogrulanamadi sayilir.' },
];

function goreli(file, cwd) {
  const base = String(cwd || '').split('\\').join('/').replace(/\/+$/, '');
  let rel = String(file || '').split('\\').join('/');
  // Kapiyla ayni kural: tam eslesme; yalniz Windows surucu harfi normallesir.
  const sh = (p) => p.replace(/^([a-z]):\//, (m, d) => d.toUpperCase() + ':/');
  if (base && sh(rel).startsWith(sh(base) + '/')) rel = rel.slice(base.length + 1);
  return rel;
}

// decisions: onayli planin kararlari; events: oturum olaylari; fileMatches(pattern, rel)
function uygulamaOzeti({ cwd, decisions, events, fileMatches, gitTespiti = null, gitTespitiNeden }) {
  // Git tespiti olaylari (koke gore goreli yollar). Servisin kapsam karari KORUNUR (Codex denetimi S9, bulgu 11):
  // git_degisiklik kapsam icidir ve kararlarla eslenir; plan_disi_degisiklik (ornegin yalniz onaylanmamis bir
  // parcaya ait dosya) yeniden eslenmez, dogrudan "plan disi" listesine gider.
  const gitIci = [], gitDisi = [];
  for (const e of events || []) {
    if ((e.type !== 'git_degisiklik' && e.type !== 'plan_disi_degisiklik') || !Array.isArray(e.files)) continue;
    for (const f of e.files) (e.type === 'git_degisiklik' ? gitIci : gitDisi).push({ seq: e.seq, ts: e.ts, type: 'write_done', tool: 'Bash (git tespiti)', file: String(f), kaynak: 'git', tool_use_id: e.tool_use_id });
  }
  const allWrites = (events || []).filter((e) => e.type === 'write_done');
  const dosyali = allWrites.filter((e) => e.file);
  const dosyasizYazma = allWrites.length - dosyali.length; // mcp__ gibi dosya yolu bildirmeyen GERCEK yazma olaylari
  const writes = dosyali.concat(gitIci);
  const bashDone = (events || []).filter((e) => e.type === 'bash_done');
  const bashKanitli = new Set(writes.filter((e) => e.message === 'bashEditDiff').map((e) => e.tool_use_id));
  const dogrulanamayan = bashDone.filter((e) => !e.tool_use_id || !bashKanitli.has(e.tool_use_id)).length + dosyasizYazma;
  const testKomutlari = bashDone.filter((e) => TEST_RE.test(e.command || '')).slice(-8).map((e) => ({ seq: e.seq, ts: e.ts, command: String(e.command).slice(0, 160) }));
  const kanit = (w, rel) => ({
    rel, tool: w.tool || '', seq: w.seq, ts: w.ts,
    sha: typeof w.sha256 === 'string' ? w.sha256.slice(0, 12) : undefined, bytes: w.bytes,
    gated: w.gated === true,
    kaynak: w.kaynak,
  });
  const eslesen = new Set(); // yazma nesnesi (git olayi birden cok dosya tasir; seq tekil degil)
  const ogeler = (decisions || []).map((d) => {
    const files = d.draw && Array.isArray(d.draw.files) ? d.draw.files : [];
    if (!files.length) return { id: d.id, targetId: d.targetId, durum: 'kapsamsiz', dosyalar: [] };
    const dosyalar = [];
    for (const w of writes) {
      const rel = goreli(w.file, cwd);
      if (files.some((p) => fileMatches(p, rel))) { dosyalar.push(kanit(w, rel)); eslesen.add(w); }
    }
    // Tahmini eslesme: test komutu, ogenin yazilan/bildirilen dosyalarinin govde adini anarsa o ogeye baglanir.
    const govdeler = [...new Set([...dosyalar.map((x) => x.rel), ...files].map(govde).filter((g) => g.length >= 3))];
    const testler = testKomutlari.filter((t) => govdeler.some((g) => t.command.toLowerCase().includes(g)));
    return { id: d.id, targetId: d.targetId, durum: dosyalar.length ? 'yapildi' : 'dokunulmadi', dosyalar: dosyalar.slice(-8), testler };
  });
  const planDisi = [];
  const gorulen = new Set();
  for (const w of gitDisi) {
    const rel = goreli(w.file, cwd);
    if (gorulen.has(rel)) continue;
    gorulen.add(rel); planDisi.push(kanit(w, rel));
  }
  for (const w of writes) {
    if (eslesen.has(w)) continue;
    const rel = goreli(w.file, cwd);
    if (gorulen.has(rel)) continue;
    gorulen.add(rel); planDisi.push(kanit(w, rel));
  }
  return { ogeler, planDisi: planDisi.slice(0, 20), dogrulanamayan, testKomutlari, kapsam: KAPSAM, gitTespiti, gitTespitiNeden };
}

module.exports = { uygulamaOzeti, goreli };
