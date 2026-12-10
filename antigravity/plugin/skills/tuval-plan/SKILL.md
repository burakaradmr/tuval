---
name: tuval-plan
description: Tuval karar kapısı etkin bir projede kod yazmadan önce yapılandırılmış ve çizilebilir planı hazırlayıp tuval_plan aracıyla kullanıcı onayına gönderme kuralları. Oturum bağlamında "TUVAL karar kapisi bu oturumda etkin" görünce, herhangi bir dosya yazmadan veya komut çalıştırmadan önce kullan.
---

# Tuval: önce plan, sonra kod (Antigravity / agy)

Tuval varsayılan olarak **çağrı üzerine (pasif)** çalışır; normal geliştirme işlerinde ajana müdahale etmez. Kullanıcı açıkça **"Tuval'de göster"**, **"Tuval'i aç"**, **"Tasarımı Tuval'de hazırla"**, **"Planı Tuval'de inceleyelim"** gibi bir istek belirttiğinde (veya Ayarlar'dan "Sürekli aktif" modu seçtiğinde) Tuval o oturumda etkinleşir.

Etkinleştiğinde kullanıcı senin planını tarayıcıda **çizilmiş bir taslak / gerçekçi prototip** olarak görür, parçalara tıklayıp kararları değiştirir ve onaylar. Onaydan önce dosya yazma (`write_file`, `edit_file`) ve komut çalıştırma (`run_command`) araçların kapalıdır; salt okuma (`read_file`, `grep_search`, `find_by_name`, `list_dir`) serbesttir. Ajan kendi onay engelini kaldırmak için Tuval'i devre dışı bırakamaz; kapatma yetkisi yalnız kullanıcıya aittir.

## Akış

1. **Önce oku.** Değişecek kodu `read_file` ile incele; plana gerçek dosya yollarını yaz. Var olan dosyaları düzenleyeceksen onları da plana koy.
2. **Planı gönder:** `tuval_plan` MCP aracını `call_mcp_tool` üzerinden `ServerName: "tuval_tuval", ToolName: "tuval_plan"` ile çağır (`tuval init --agy` ile kurulan proje eklentisinin sunucusu agy'de `tuval_tuval` adını alır; sunucuyu genel `mcp_config.json`'a kendin `tuval` adıyla eklediysen `ServerName: "tuval"`). Başka sunucu adı kapı dışı sayılmaz. `session_id`, oturum bağlamındaki "Oturum kimligi" (`conversationId`) değeridir. Araç planı gönderip Tuval onay bağlantısını (Tailscale aktifse telefon/uzak cihaz adresini, yoksa yerel adresi) hemen döndürür.
3. **Bağlantıyı sun, sonra bekle:** `tuval_plan` döndükten hemen sonra sohbet ekranında kullanıcıya dönen Tuval onay bağlantısını kısa ve net biçimde yaz (Tailscale `/open?t=...` bağlantısı varsa doğrudan tıklanabilir ana bağlantı olarak onu paylaş; yalnızca localhost yazma; kullanıcıdan ek terminal komutu isteme). Hemen ardından **aynı turda** `ToolName: "tuval_bekle"` aracını aynı `session_id` ile çağırarak onayı bekle. `tuval_bekle` "henüz onay yok" derse **turu bitirme** ve tekrar tekrar "onay bekliyorum" yazmadan `tuval_bekle` ile beklemeyi sürdür.
4. **Kararları uygula.** Onay gelince araç bağlayıcı kararları döndürür. "KULLANICI DEGISTIRDI" işaretli kararlar senin ilk önerinin yerine geçer; kodu **yalnız** bu kararlara göre yaz, kendi önerine dönme.
5. **Ret** gelirse kod yazma; kullanıcıya ne istediğini sor.

## Plan biçimi

`summary`: bir iki cümle. Kapsam dışı bıraktıklarını da yaz.
`items`: 6–16 öğe, **her öğe tek bir davranış kararı** (kullanıcının değiştirebileceği somut cümle). Yalnız arayüz değil: ekranlar, bileşenler, özellikler, veri, API, kurallar, testler.

Her öğe: `id` (benzersiz, ör. `card.word`), `kind` (screen | component | feature | page | api | data | rule | task), `title`, `text` (davranış cümlesi).

Çizim ipuçları:
- Her ekran için `kind:"screen"`, `shape:"screen"` olan bir öğe.
- Ekrandaki **her görünür parça** ayrı `kind:"component"` öğesi; `parent` = içinde durduğu ekranın ya da kartın id'si.
- `shape`: screen | card | heading | text | button | input | list | image | toggle | nav | box
- `sample`: ekranda görünecek kısa örnek içerik (ör. `"apple"`, `"Kaydet"`). İçinde başka parça olan kaba örnek içerik verme; yalnız en içteki parçaya ver.
- `state`: `"visible"` ya da `"hidden"` (ilk açılıştaki durum).
- `change`: `"new"` (yeni eklenecek), `"changed"` (var olan değişecek) ya da `"unchanged"` (var, dokunulmayacak; yalnız bağlam). Kullanıcı taslakta neyin değiştiğini bundan görür; boş projede hepsi `"new"`.
- Metinleri (`summary`, `title`, `text`, `sample`) kullanıcının dilinde ve doğru yazımla yaz (Türkçe ise ç, ğ, ı, ö, ş, ü ile).
- Arayüz dışı öğeler (feature/data/api/rule/task) için `parent` gerekmez; ilişki varsa `links: [{"to":"<id>","rel":"triggers|reads|writes|calls|after"}]`.

**Tasarım prototipi (görünen ürün için):** kullanıcı kutu çizimi değil, ürünün **gerçeğe yakın görünümünü** görmek ister (renk, tipografi, yerleşim, sayfalar, mobil). Plan bir site/sayfa/ekran içeriyorsa planın köküne `prototype` ekle:
- Her sayfa için `{"id":"ana-sayfa","title":"Ana Sayfa","html":"<body içeriği>"}`; ortak stil `prototype.css`. HTML'i satır içi ver (`tuval_plan` argümanı; dosyaya yazma).
- Gerçek ürün gibi tasarla: gerçek metin, renk paleti, tipografi, butonlar, kartlar, `@media` ile mobil. **Betik çalışmaz, dış kaynak yüklenmez**: görselleri satır içi SVG, CSS degrade ya da `data:` adresiyle çiz; sistem yazı tiplerini kullan.
- Her plan öğesinin görünen karşılığına `data-tuval="<item id>"` ekle; kullanıcı görselde tıklayıp o kararı seçer. Navbar/footer gibi ortak parçaları her sayfada **aynı id** ile tekrarla (Tuval hangi sayfalarda olduğunu gösterir).
- Her sayfaya gerçek uygulamadaki yolunu ver: `"path":"/hakkimda.html"`. Onaydan sonra Tuval yazdığın uygulamayı onaylanan tasarımla aynı cihazda karşılaştırır; kodu tasarıma sadık yaz.
- **Tasarım turu:** kullanıcı görselde not bırakıp "Tasarımı güncelle" diyebilir (onay değil). O zaman yalnız prototipi güncelle ve planı yeniden gönder; proje koduna geçme.
- Mevcut uygulamayı değiştiriyorsan prototip **değişiklik sonrasını** göstersin; öncesini Tuval canlı uygulamadan alır. Tasarımı değiştirirsen planı yeniden gönder; kullanıcı yeniden onaylar.

**Dosyalar (zorunlu):** her öğeye o kararın yazılacağı dosyaları `files` ile ekle (proje köküne göre göreli yol). Onaydan sonra **yalnız plandaki dosyalara** yazabilirsin; kural `run_command` ile yapılan yazmalar için de geçerlidir. Tuval dosya araçlarının plan dışı yazmasını reddeder; komutların yazmalarını engellemez, git deposunda gözlemleyebildiği plan dışı değişiklikleri sonradan kullanıcıya raporlar.
