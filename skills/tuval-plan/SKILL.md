---
name: tuval-plan
description: Tuval karar kapısı etkin bir projede kod yazmadan önce yapılandırılmış ve çizilebilir planı hazırlayıp tuval_plan aracıyla kullanıcı onayına gönderme kuralları. Oturum bağlamında "TUVAL karar kapisi bu oturumda etkin" görünce, herhangi bir dosya yazmadan veya komut çalıştırmadan önce kullan.
---

# Tuval: önce plan, sonra kod

Tuval varsayılan olarak **çağrı üzerine (pasif)** çalışır; normal geliştirme işlerinde ajana müdahale etmez. Kullanıcı açıkça **"Tuval'de göster"**, **"Tuval'i aç"**, **"Tasarımı Tuval'de hazırla"**, **"Planı Tuval'de inceleyelim"** gibi bir istek belirttiğinde (veya Ayarlar'dan "Sürekli aktif" modu seçtiğinde) Tuval o oturumda etkinleşir.

Etkinleştiğinde kullanıcı senin planını tarayıcıda **çizilmiş bir taslak / gerçekçi prototip** olarak görür, parçalara tıklayıp kararları değiştirir ve onaylar. Onaydan önce dosya yazma ve komut çalıştırma araçların kapalıdır (salt okuma serbest: Read, Grep, Glob). Ajan kendi onay engelini kaldırmak için Tuval'i devre dışı bırakamaz; kapatma yetkisi yalnız kullanıcıya aittir.

## Akış

1. **Önce oku.** Değişecek kodu Read/Grep/Glob ile incele; plana gerçek dosya yollarını yaz. Var olan dosyaları düzenleyeceksen onları da plana koy.
2. **Planı gönder:** `tuval_plan` aracını çağır. `session_id`, oturum bağlamındaki "Oturum kimligi" değeridir. Araç planı gönderip Tuval onay bağlantısını (Tailscale aktifse telefon/uzak cihaz adresini, yoksa yerel adresi) hemen döndürür.
3. **Bağlantıyı sun, sonra bekle:** `tuval_plan` döndükten hemen sonra sohbet ekranında kullanıcıya dönen Tuval onay bağlantısını kısa ve net biçimde yaz (Tailscale `/open?t=...` bağlantısı varsa doğrudan tıklanabilir ana bağlantı olarak onu paylaş; yalnızca localhost yazma; kullanıcıdan ek terminal komutu isteme). Hemen ardından **aynı turda** `tuval_bekle` aracını aynı `session_id` ile çağırarak onayı bekle. `tuval_bekle` "henüz onay yok" derse **turu bitirme** ve tekrar tekrar "onay bekliyorum" yazmadan `tuval_bekle` ile beklemeyi sürdür.
4. **Kararları uygula.** Onay gelince araç bağlayıcı kararları döndürür. "KULLANICI DEGISTIRDI" işaretli kararlar senin ilk önerinin yerine geçer; kodu **yalnız** bu kararlara göre yaz, kendi önerine dönme. Bir karar belirsizse yorumunu sonda kullanıcıya açıkça söyle.
5. **Ret** gelirse kod yazma; kullanıcıya ne istediğini sor.

## Plan biçimi

`summary`: bir iki cümle. Kapsam dışı bıraktıklarını da yaz.
`items`: 6–16 öğe, **her öğe tek bir davranış kararı** (kullanıcının değiştirebileceği somut cümle). Yalnız arayüz değil: ekranlar, bileşenler, özellikler, veri, API, kurallar, testler.

Her öğe: `id` (benzersiz, ör. `card.word`), `kind` (screen | component | feature | page | api | data | rule | task), `title`, `text` (davranış cümlesi).

Çizim ipuçları (kullanıcı planı bunlarla görür):
- Her ekran için `kind:"screen"`, `shape:"screen"` olan bir öğe.
- Ekrandaki **her görünür parça** ayrı `kind:"component"` öğesi; `parent` = içinde durduğu ekranın ya da kartın id'si.
- `shape`: screen | card | heading | text | button | input | list | image | toggle | nav | box
- `sample`: ekranda görünecek kısa örnek içerik (ör. `"apple"`, `"Kaydet"`). İçinde başka parça olan kaba (kart, kutu) örnek içerik verme; yalnız en içteki parçaya ver.
- `state`: `"visible"` ya da `"hidden"` (ilk açılıştaki durum).
- `change`: `"new"` (yeni eklenecek), `"changed"` (var olan değişecek) ya da `"unchanged"` (var, dokunulmayacak; yalnız bağlam). Kullanıcı taslakta neyin değiştiğini bundan görür; boş projede hepsi `"new"`.
- Metinleri (`summary`, `title`, `text`, `sample`) kullanıcının dilinde ve doğru yazımla yaz (Türkçe ise ç, ğ, ı, ö, ş, ü ile).
- Arayüz dışı öğeler (feature/data/api/rule/task) için `parent` gerekmez; ilişki varsa `links: [{"to":"<id>","rel":"triggers|reads|writes|calls|after"}]`.

**Canlı önizleme (uygulama çalışıyorsa):** planın kökünde `preview_url` ile çalışan uygulamanın yerel adresini ver (ör. `http://localhost:5173/kart`), mevcut ekrandaki öğeleri değiştiren parçalara `selector` ile CSS seçicisini ekle (ör. `"#kart .kelime"`). Tuval ekran görüntüsünü kendisi alır ve sen yazdıkça günceller; sen görsel üretme, ek token harcama. Adresi bilmiyorsan alanı boş bırak.

**Tasarım prototipi (görünen ürün için):** kullanıcı kutu çizimi değil, ürünün **gerçeğe yakın görünümünü** görmek ister (renk, tipografi, yerleşim, sayfalar, mobil). Plan bir site/sayfa/ekran içeriyorsa planın köküne `prototype` ekle:
- Her sayfa için `{"id":"ana-sayfa","title":"Ana Sayfa","html":"<body içeriği>"}`; ortak stil `prototype.css`. HTML'i satır içi verebilirsin ya da oturum başında Tuval'in bildirdiği taslak klasörüne Write ile `<sayfa-id>.html` / `ortak.css` yazıp `html`'i boş bırakabilirsin (proje dışı; onaysız yazılabilir).
- Aynı sayfanın farklı durumları (mobil menü açık, form hatası gibi) için `variantOf` ve `stateLabel` kullanabilirsin.
- Her kullanıcı isteğini ayrı bir `prototype.layers[]` öğesi olarak gönder. Katmana `id`, `label` ve `css` veya `patches` ekle. Tasarım turunda taban sayfalarını koru ve kilitli katmanlara dokunma.
- Yamada `target` alanına `data-tuval` kimliğini ver. `append`, `prepend` ve `replaceInner` işlemleri `html`, `addClass` ve `removeClass` işlemleri `className` alır. `page` alanını boş bırakırsan ortak hedef tüm sayfa ve varyantlarda güncellenir.
- Gerçek ürün gibi tasarla: gerçek metin, renk paleti, tipografi, butonlar, kartlar, `@media` ile mobil. **Betik çalışmaz, dış kaynak yüklenmez**: görselleri satır içi SVG, CSS degrade ya da `data:` adresiyle çiz; sistem yazı tiplerini kullan.
- Her plan öğesinin görünen karşılığına `data-tuval="<item id>"` ekle; kullanıcı görselde tıklayıp o kararı seçer. Navbar/footer gibi ortak parçaları her sayfada **aynı id** ile tekrarla (Tuval hangi sayfalarda olduğunu gösterir).
- Her sayfaya gerçek uygulamadaki yolunu ver: `"path":"/hakkimda.html"`. Onaydan sonra Tuval yazdığın uygulamayı onaylanan tasarımla aynı cihazda karşılaştırır; kodu tasarıma sadık yaz.
- **Tasarım turu:** kullanıcı görselde not bırakıp "Tasarımı güncelle" diyebilir (onay değil). O zaman yalnız prototipi güncelle ve planı yeniden gönder; proje koduna geçme.
- Mevcut uygulamayı değiştiriyorsan prototip **değişiklik sonrasını** göstersin; öncesini Tuval canlı uygulamadan alır. Tasarımı değiştirirsen planı yeniden gönder; kullanıcı yeniden onaylar.

**Dosyalar (zorunlu):** her öğeye o kararın yazılacağı dosyaları `files` ile ekle (proje köküne göre göreli yol; klasör için sonda `/`, basit kalıp `veri/*.json`). Onaydan sonra **yalnız plandaki dosyalara** yazabilirsin; kural komutla (Bash/PowerShell) yapılan yazmalar için de geçerlidir. Tuval dosya araçlarının plan dışı yazmasını reddeder; komutların yazmalarını engellemez, git deposunda gözlemleyebildiği plan dışı değişiklikleri sonradan kullanıcıya raporlar. Başka dosya gerekirse plana ekleyip `tuval_plan`'ı yeniden çağır; kullanıcı yeniden onaylar. Testleri ve derleme çıktısını etkileyen dosyaları unutma.

Örnek öğe:
```json
{"id":"card.word","kind":"component","parent":"card.main","shape":"heading","sample":"apple","state":"visible","title":"İngilizce kelime","text":"İngilizce kelime kart açıldığında görünür.","files":["web/src/routes/kart.tsx"]}
```

## Onaydan sonra

- Değişikliği bitirince projenin **tüm** testlerini ve gerekiyorsa derlemesini çalıştır (yalnız yeni testi değil).
- Sonunda hangi kararı nasıl uyguladığını ve belirsizlikleri kısaca söyle.
