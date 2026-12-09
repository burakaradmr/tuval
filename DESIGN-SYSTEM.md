# Tuval Tasarım Sistemi (Stüdyo v1)

Tuval, sıfır dış bağımlılıkla çalışan yerel bir görsel planlama ve tasarım stüdyosudur. Bu belge, Sprint 13 ile oturtulan tasarım dilini gelecekteki sprintlerde tutarlı biçimde korumak için temel başvuru kaynağıdır.

---

## 1. İlham, Seçilen Araçlar ve Lisans Değerlendirmesi

| Kaynak | Lisans | Tuval'de Kullanım Biçimi |
|---|---|---|
| [`meta/astryx`](https://github.com/meta/astryx) | **MIT** | React 19 + StyleX paket bağımlılığı eklenmeden, `theme:stone` sessiz taş-nötr yüzey merdiveni ve düşük doygunluklu durum renkleri saf CSS değişkenlerine uyarlandı. |
| [`pbakaus/impeccable`](https://github.com/pbakaus/impeccable) | **Apache-2.0** | `distill`, `polish`, `typeset` ilkeleri ve bağımsız `critique` gözden geçirme çerçevesi aktif kullanıldı. |
| [`heydamir/unslop`](https://github.com/heydamir/unslop) | **CC-BY-4.0** (Damir Sokolovsky) | *Quiet Chrome / One Bright Element* yaklaşımı, kart içinde kart ve aşırı yuvarlatma temizliği için uygulama redline rehberi olarak kullanıldı (CC-BY-4.0 gereği atıf korunur). |
| [`nutlope/hallmark`](https://github.com/nutlope/hallmark) | **MIT** | Pazarlama temaları yerine **Floor / Reflex / Finish** kapı disiplini ve temiz bağlamlı (fresh-context) görsel denetçi modeli alındı. |

---

## 2. Temel İlkeler

1. **Quiet Chrome, One Bright Element:** Tuval'in tüm arayüzü (üst şerit, kenar çubuğu, araç şeridi, katmanlar, onay çubuğu) taş-nötr ve sessizdir. Tek görsel odak kullanıcının incelediği **tasarım önizlemesinin kendisidir**.
2. **Varsayılan Açık Tema + Hatırlanan Tercih:** İlk açılışta sistem tercihinden bağımsız olarak **Açık (`light`)** tema gelir. Kullanıcı `Koyu` veya `Sistem` seçtiğinde `localStorage('tuval-theme')` içinde saklanır.
3. **Keskin Mimari Köşeler:** `999px` pill rozetler ve `10–12px` balon düğmeler kullanılmaz.
   - `--radius-inner: 3px` (sekme içi, sürüm etiketi)
   - `--radius-full: 4px` (durum rozetleri)
   - `--radius-element: 5px` (düğme, girdi, seçici, durum çipi)
   - `--radius-container: 6px` (panel, popover, araç şeridi, önizleme çerçevesi)
4. **Kutu İçinde Kutu Yok:** Oturum listesi ve katman listesi kalın çerçeveli kart yığınları yerine `1px solid var(--line)` saç çizgisiyle ayrılan yalın satırlardır.
5. **Tek Temiz Tipografi:** Tüm arayüzde `ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif` (serif yok); kod/dosya yolları `ui-monospace`; sayılar `font-variant-numeric: tabular-nums`.
6. **HiDPI (2x) Önizleme Netliği:** Tarayıcı `devicePixelRatio > 1.25` olduğunda prototip ve sadakat önizlemeleri `?dpr=2` ile 2x Retina çözünürlüğünde yakalanır; kutu/pin koordinatları CSS pikselinde kalır, `%100` modu `shot.width` CSS genişliğinde 1:1 netlik sunar.

---

## 3. Semantik Renk Tokenları (`src/ui.html`)

| Token | Açık Tema | Koyu Tema | Kullanım |
|---|---|---|---|
| `--canvas` / `--bg` | `#f2f2f4` | `#141417` | Noktalı stüdyo tuvali ve ikincil zemin |
| `--panel` | `#ffffff` | `#1b1b1f` | Üst şerit, kenar çubuğu, denetçi, araç çubuğu |
| `--soft` | `#ededf1` | `#24242a` | Seçili satır, pasif sekme şeridi, hafif dolgu |
| `--line` | `#e2e2e8` | `#2c2c34` | 1px saç çizgisi ayırıcılar |
| `--color-border-strong` | `#d1d1da` | `#3b3b45` | Önizleme çerçevesi ve vurgulu kenarlık |
| `--ink` | `#1c1c21` | `#ededf2` | Birincil metin ve birincil eylem düğmesi |
| `--muted` | `#64646c` | `#9595a0` | İkincil metin, meta, yardımcı satır |
| `--blue` / `--blue-soft` | `#1d4ed8` / `#edf3fe` | `#93c5fd` / `#60a5fa24` | Yalnız aktif seçim çerçevesi (`2px`), odak ve aktif çekmece |
| `--amber` / `--amber-soft` | `#7d5a14` / `#f8f1df` | `#e5bf62` / `#e2b85722` | Kilitli katman ve bekleyen değişiklik |
| `--red` / `--red-soft` | `#9f2d2d` / `#fbeded` | `#f09595` / `#e0707024` | Hata, çakışma, kanca uyarısı |
| `--color-text-green` / `--color-success-muted` | `#245e39` / `#ebf5ee` | `#7cc896` / `#69b88524` | Onaylı / doğrulanmış durum |

---

## 4. Gelecek Sprintler İçin Koruma Kuralları

- Yeni bileşen eklerken ham hex renk veya yeni `border-radius` değeri uydurma; yukarıdaki tokenları kullan.
- Stüdyo görünümünde (`body.is-studio`) teknik yönetim kartları (`#metrik-panel`, `#politika-panel`, `#parca-panel`) varsayılan olarak gizlidir; geliştirici kipi (`data-dev="1"`) ve klasik oturumlar etkilenmez.
- Mobilde (`<= 600px`) ikincil araçlar `Araçlar` çekmecesinde kalır, metinler tek satırda kesilmek yerine doğal sarılır, önizleme çerçevesinde kalın cihaz maketi kullanılmaz.
- Her görsel değişiklik gerçek Chromium'da 1440×900 (normal + Odak) ve 390×844 (2x HiDPI) ekran görüntüleriyle gözle doğrulanır.
