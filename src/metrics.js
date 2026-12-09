'use strict';
// Tuval değer ölçümü (saf): olay kaydından "kaç kez işe yaradı, kaç kez yalnız yavaşlattı" hesaplar.
// Birim: PLAN REVİZYONU (onay bekleyen tek tur). plan_submitted ya da onaydan sonraki kullanıcı değişikliği yeni tur açar;
// onay/ret turu kapatır. Olay sırasından bağımsız: tur ilk geçerli olayda açılır.
// Dürüstlük kuralları:
//  - YAKALAMA = onaydan önce kullanıcının AJAN PLANINI değiştirmesi/reddetmesi + kapının plan dışı/onaysız parça yazmasını
//    durdurması (tekilleştirilmiş). Kullanıcının kendi yeni isteği (user_request_*) yakalama DEĞİL, "inisiyatif"tir.
//  - Politika etkileri (dar mod, süre dolması) ve karar değişimi teslimi ayrı sayılır, yakalamaya girmez.

const DEGISTIRME = new Set(['decision_edited', 'decision_rejected']);
const INISIYATIF = new Set(['user_request_added', 'user_request_removed']);
const YAKALAMA_KAPI = ['out_of_plan', 'part_not_approved'];
const DIGER_KAPI = ['auto_narrow', 'auto_expired', 'decisions_changed', 'stale_op', 'no_plan', 'rejected'];

function medyan(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function ozetle(events, now, gun, opts) {
  const sinir = now - (gun || 14) * 86400000;
  const durum = new Map(); // sid -> açık tur { t, degistirme, inisiyatif }
  const kapanan = []; // { sonuc: 'onay'|'otomatik'|'ret', bekleme, degistirme, inisiyatif }
  const kapi = Object.fromEntries(YAKALAMA_KAPI.concat(DIGER_KAPI).map((k) => [k, 0]));
  const gorulen = new Set(); // tekilleştirme: sid|code|dosya
  const sonOtomatik = new Map(); // sid -> son otomatik onay zamanı
  let ilk = null;
  const sirali = (events || []).filter((e) => e && e.session_id && !String(e.session_id).startsWith('_') && e.ts)
    .map((e) => [Date.parse(e.ts), e]).filter(([t]) => t >= sinir).sort((a, b) => a[0] - b[0] || (a[1].seq || 0) - (b[1].seq || 0));
  const ac = (sid, t) => { let o = durum.get(sid); if (!o) { o = { t, degistirme: false, inisiyatif: false }; durum.set(sid, o); } return o; };
  for (const [t, e] of sirali) {
    ilk = ilk == null ? t : Math.min(ilk, t);
    const sid = e.session_id;
    if (e.type === 'plan_submitted') {
      // Eski kayıtlarda otomatik onay olayı plan_submitted'dan ÖNCE yazılmıştı: aynı anda kapanmış otomatik tur yeniden açılmaz.
      if (sonOtomatik.get(sid) != null && Math.abs(t - sonOtomatik.get(sid)) <= 1000) { sonOtomatik.delete(sid); continue; }
      ac(sid, t); continue;
    }
    if (DEGISTIRME.has(e.type)) {
      const o = ac(sid, t); o.degistirme = true;
      if (e.type === 'decision_rejected') { kapanan.push({ sonuc: 'ret', bekleme: Math.round((t - o.t) / 1000), degistirme: true, inisiyatif: o.inisiyatif }); durum.delete(sid); }
      continue;
    }
    if (INISIYATIF.has(e.type)) { ac(sid, t).inisiyatif = true; continue; }
    if (e.type === 'decision_auto_revoked') { durum.set(sid, { t, degistirme: false, inisiyatif: false }); continue; }
    if (e.type === 'decision_approved' && e.from_auto) continue; // otomatik onayı elle kesinleştirme yeni tur değildir
    if (e.type === 'decision_approved' || e.type === 'decision_auto_approved') {
      const o = ac(sid, t);
      if (e.type === 'decision_auto_approved') sonOtomatik.set(sid, t);
      kapanan.push({ sonuc: e.type === 'decision_auto_approved' ? 'otomatik' : 'onay', bekleme: Math.round((t - o.t) / 1000), degistirme: o.degistirme, inisiyatif: o.inisiyatif });
      durum.delete(sid);
      continue;
    }
    if (e.type === 'gate_result' && e.action === 'deny' && e.code in kapi) {
      const anahtar = sid + '|' + e.code + '|' + (e.file || e.tool || '');
      if (gorulen.has(anahtar)) continue;
      gorulen.add(anahtar); kapi[e.code]++;
    }
  }
  const onayli = kapanan.filter((k) => k.sonuc !== 'ret');
  const elle = onayli.filter((k) => k.sonuc === 'onay');
  const mudahalesiz = elle.filter((k) => !k.degistirme && !k.inisiyatif).map((k) => k.bekleme).filter((x) => x >= 0);
  const turSayisi = kapanan.length + durum.size;
  const degistirilen = kapanan.filter((k) => k.degistirme).length + [...durum.values()].filter((o) => o.degistirme).length;
  const kapiYakalama = YAKALAMA_KAPI.reduce((a, k) => a + kapi[k], 0);
  const digerKapi = DIGER_KAPI.reduce((a, k) => a + kapi[k], 0);
  return {
    gun: gun || 14,
    tur: turSayisi, // plan revizyonu (onay bekleyen tur) sayısı
    onayli: onayli.length,
    otomatikOnay: onayli.length - elle.length,
    reddedilen: kapanan.filter((k) => k.sonuc === 'ret').length,
    bekleyen: durum.size,
    degistirilen, // ajan planını onaydan önce değiştirdiği/reddettiği tur sayısı
    degistirmeOrani: turSayisi ? Math.round((degistirilen / turSayisi) * 100) : null,
    inisiyatif: kapanan.filter((k) => k.inisiyatif).length + [...durum.values()].filter((o) => o.inisiyatif).length, // kullanıcının kendi eklediği istek turu
    mudahalesizBekleme: { adet: mudahalesiz.length, medyanSn: medyan(mudahalesiz), toplamSn: mudahalesiz.reduce((a, b) => a + b, 0) },
    kapi, kapiYakalama, digerKapi,
    yakalama: degistirilen + kapiYakalama,
    kirpildi: Boolean(opts && opts.kirpildi),
    ilkOlay: ilk ? new Date(ilk).toISOString() : null,
  };
}

module.exports = { ozetle };
