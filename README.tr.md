# Tuval

**AI kodlama ajanları için yerel görsel tasarım stüdyosu ve kod öncesi onay kapısı.**  
**Claude Code**, **OpenAI Codex**, **Antigravity** ve **omp** ile çalışır.

[English](README.md) · [Tasarım Sistemi](DESIGN-SYSTEM.md) · [Güvenlik Sınırları](docs/guvenlik-notlari.md) · [Üçüncü Taraf Atıfları](THIRD_PARTY.md)

> **Durum:** Erken açık kaynak sürümü (`v0.1.0`, deneysel). Aktif geliştirme aşamasındadır; güvenlik sınırları aşağıda açıkça belirtilmiştir.

---

## Tuval ne çözer?

Kodlama ajanları çoğu zaman ekranın nasıl görüneceği veya davranacağı konusunda kullanıcıyla uzlaşmadan onlarca dosyayı değiştirir. **Tuval**, ajan tek bir proje dosyasına dokunmadan önce araya girer:

1. Ajan hemen dosya düzenlemek yerine planını ve çok sayfalı HTML/CSS tasarım prototipini yerel Tuval servisine gönderir (`tuval_plan`).
2. Tuval, prototipi **ayrı bir yerel yakalama tarayıcısında** (headless Chromium/Edge) çizer (ajan HTML'i Tuval arayüzünde asla çalıştırılmaz) ve masaüstü/mobil önizleme olarak sunar.
3. Kullanıcı sayfaları inceler, **tahribatsız tasarım katmanlarını** açıp kapatır veya beğendiklerini **kilitler**, sahneye **not (pin)** bırakır ya da seçili bileşenin kararını düzenler.
4. Kullanıcı açıkça **Onayla ve devam et** diyene kadar `PreToolUse` kancası dosya yazma ve kabuk araçlarını **fail-closed** olarak reddeder.

![Tuval Masaüstü Görsel Tasarım Stüdyosu](docs/images/studio-desktop.png)

---

## Temel Yetenekler

- **Görsel Tasarım Stüdyosu (Masaüstü ve Mobil):** Tek 42 px birleşik üst başlık, noktalı tuval, kenar çubuğunu gizleyen **Odak** modu, `devicePixelRatio > 1.25` ekranlarda HiDPI (`2x`) Retina önizleme netliği, mobilde ikonlu alt navigasyon ve önizlemeyi aşağı itmeyen **Araçlar** overlay çekmecesi.
- **Tahribatsız Tasarım Katmanları ve Kilitleme:** Her tasarım değişikliğini bağımsız olarak açma, kapatma, sıralama, silme ve kilitleme; mümkün olduğunda ek model çağrısı olmadan deterministik birleştirme, çakışma tespiti ve Chromium çalışma zamanı CSS ezilme uyarısı.
- **Artboard, Durum Varyantları ve Ortak Bileşenler:** Tüm sayfaları tek bakışta görme, aynı sayfanın farklı durumları (*Varsayılan* / *Sepet açık* vb.) arasında geçiş ve `nav` / `footer` gibi ortak bileşenlerin etki alanını izleme.
- **Görsel Revizyon Turu ve Uygulama Sadakati:** Sahnede bırakılan pin notlarını tek pakette ajana gönderip kod yazılmadan yalnız prototipi güncelleme; onay sonrası yazılan gerçek uygulamayı onaylı tasarımla perde kaydırıcısı üzerinden karşılaştırma.
- **Sıfır Çalışma Zamanı Bağımlılığı ve Yerel Gizlilik:** Yalnız **Node.js `>= 22`** ile çalışır, dış npm paketi yoktur. `127.0.0.1` üzerinde dinler ve Tailscale aktifse doğrulanmış `100.64.0.0/10` Tailscale arayüzünü otomatik ekler (`--no-tailscale` veya `TUVAL_TAILSCALE=0` ile kapatılabilir; `0.0.0.0` asla dinlenmez), tek kullanımlık `/bootstrap?key=...` oturum bağlantısı kullanır. Tuval telemetri göndermez ve dış model çağrısı yapmaz.

| Mobil Önizleme (Tam Genişlik 2x) | Mobil Katmanlar ve Kontroller |
|---|---|
| ![Tuval Mobil Önizleme](docs/images/studio-mobile.png) | ![Tuval Mobil Katmanlar](docs/images/studio-mobile-layers.png) |

---

## Hızlı Başlangıç

Gereksinim: **Node.js `>= 22`** (`npm install` gerekmez).

```bash
git clone https://github.com/burakaradmr/tuval.git
cd tuval

# 1) Etkileşimli stüdyo demosunu hemen dene (hiçbir proje dosyasına dokunmaz):
npm run demo

# 2) CLI'ı bağla ve istediğin projede Tuval'i başlat:
npm link
cd /projenin/klasoru
tuval
```

### Sık Kullanılan Komutlar

```bash
tuval                       # Projeyi .tuval ile işaretler, yerel servisi başlatır ve tek kullanımlık bağlantı verir
tuval demo                  # Etkileşimli örnek stüdyo oturumu açar
tuval doctor                # Node, servis, tarayıcı, kanca ve MCP bağlantısını salt-okunur teşhis eder
tuval browser install       # Sudo gerektirmeden kullanıcı alanına doğrulanmış Chromium kurar
tuval kafes -- claude       # Linux: ajanı Landlock + seccomp kafesinde çalıştırır
tuval status / tuval stop   # Arka plan servisini izler veya durdurur
tuval off                   # Mevcut projede Tuval kapısını kapatır
```

### Testleri Çalıştırma

```bash
npm test
```

Çekirdek protokol, `PreToolUse` kapı güvenliği, kanca köprüleri, katman motoru ve gerçek Chromium arayüz regresyonlarını kapsayan 390+ otomatik testi çalıştırır (sistemde Chromium/Edge bulunduğunda tarayıcı testleri otomatik çalışır).

---

## Güvenlik Sınırları (Ne Yapar, Neyi Garanti Etmez?)

Tuval bir **insan onay kapısıdır**, tek başına işletim sistemi veya kriptografik sandbox değildir. Ayrıntılı tehdit modeli ve regresyon kanıtları: [docs/guvenlik-notlari.md](docs/guvenlik-notlari.md).

- **Onay öncesi engelleme:** Etkinleştirilmiş projede (`.tuval`) ajan kancaları kurulu ve güvenilir olduğunda `Write`, `Edit`, `MultiEdit`, `Bash` ve MCP yazma araçları onay verilene kadar **fail-closed** reddedilir.
- **Onay sonrası dosya kapsamı:** Onaylanan plan `files` listesi içeriyorsa dosya araçları bu kapsamla sınırlanır.
- **Kabuk komutları sınırı:** Tam onay sonrası `Bash`/`PowerShell` komutlarının yazacağı dosyalar statik olarak sınırlandırılamaz. Git depolarında Tuval gözlemlediği plan dışı değişiklikleri **sonradan raporlar** (engelleme değildir). İsteğe bağlı `--siki-bash` bayrağı kabuk komutlarını yalın test komutlarıyla sınırlar; işletim sistemi düzeyinde yazma izolasyonu için `tuval kafes` (Linux) veya VM/konteyner kullanılmalıdır.
- **Kanca şeffaflığı:** Oturumda ajandan gerçek bir `PreToolUse` sinyali alınmadıysa Tuval yazmanın engellendiğini iddia etmez; açıkça *"Kanca yok"* uyarısı gösterir.

---

## Tasarım Sistemi ve Üçüncü Taraf Atıflar

Tuval'in görsel tasarım sistemi [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) dosyasında, tüm üçüncü taraf lisans ve atıf bildirimleri ise [THIRD_PARTY.md](THIRD_PARTY.md) dosyasında yer alır:

- [meta/astryx](https://github.com/meta/astryx) (MIT)
- [pbakaus/impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0)
- [heydamir/unslop](https://github.com/heydamir/unslop) (CC-BY-4.0, Damir Sokolovsky)
- [nutlope/hallmark](https://github.com/nutlope/hallmark) (MIT)

## Lisans

[MIT](LICENSE) © 2026 Burak Karademir
