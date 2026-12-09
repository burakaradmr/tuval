# Güvenlik notları — 20.11.2026 (güncelleme: 04.12.2026, Sprint 9 + Codex denetimi)

Bu sürümde, bağımsız bir kod incelemesinin (Qwen4-Max, tam kaynak + test incelemesi) ve
elle yapılan denetimin bulduğu açıklar kapatıldı. Aşağıda neyin değiştiği, nasıl
doğrulandığı ve **hâlâ neyin sınır olduğu** yazıyor. Son bölümü okumadan "fail-closed
güvenlik kapısı" iddiasını paylaşma.

## Kapatılan açıklar

### 1. Alt ajan (Task/Agent) kaçışı
`Task` ve `Agent` salt-okunur araç listesindeydi; kapıya hiç girmiyorlardı. Claude Code'da
alt ajan kendi araç çağrılarını ana oturumun kararını devralmadan yapabildiği için bu,
kapının tamamen atlanması demekti.
**Değişiklik:** `src/hook.js` — `Task` ve `Agent` izin listesinden çıkarıldı; artık plan
onaylanmadan deny alıyorlar.
**Test:** `src/test/cekirdek-guven.test.js` H1 — `Task`/`Agent` için `deny` beklentisi.

### 2. MCP yazma araçları kapsam denetimini deliyordu
`scopeCheck` yalnız `Write/Edit/MultiEdit/NotebookEdit` için çalışıyordu; onaydan sonra
`mcp__filesystem__write_file` gibi bir araç planın dosya kapsamını tamamen atlıyordu.
**Değişiklik:** `src/server.js` — adında `write|edit|create|delete|remove|append|patch|move|rename`
geçen `mcp__*` araçları `mcp_scope_unknown` ile reddediliyor. Okuma amaçlı MCP araçları serbest.
**Test:** `src/test/server.test.js` — "MCP yazma aracı onaydan sonra da kapsam dışı sayılır".

### 3. Antigravity köprüsünde boş çıktı = izin
`agy-hook.js` boş stdout'u `allow` olarak çeviriyordu. Kanca çökerse kapı sessizce açılıyordu.
**Değişiklik:** Kanca artık "karar yok" durumunu `{"tuval_pass":true}` işaretçisiyle açıkça
bildiriyor (`TUVAL_HOOK_MARKER=1`). İşaretçi yoksa ve çıktı boşsa **deny**.
**Test:** `src/test/agy-hook.test.js` 13 — `empty → deny`, `tuval_pass → allow`.

### 4. Ajan anahtarı sabit zamanlı karşılaştırılmıyordu
`x-tuval-token` düz `!==` ile karşılaştırılıyordu; aynı dosyada `matches()` (timingSafeEqual)
vardı ama anahtar için kullanılmıyordu.
**Değişiklik:** `src/server.js` — `matches(hdr, tok)`.

### 5. Windows cmd `%VAR%` genişletmesi muafiyet alıyordu
`%` tokenizer'ın meta karakter kümesinde yoktu; `type %USERPROFILE%\.tuval\data\token`
gibi bir komut salt-okunur sayılabiliyordu.
**Değişiklik:** `src/hook.js` tokenize — `%` meta karakter listesine eklendi.
**Test:** `src/test/denetim-kacak.test.js` — cmd ve PowerShell varyantları.

### 6. Statik önizleme sunucusu kimliksizdi, gizli dosya sunuyordu ve çökertilebiliyordu (01.12.2026)
Proje kökünü `127.0.0.1:<rastgele port>`'tan sunan statik önizleme sunucusunda elle doğrulanan
beş açık: (a) kimlik doğrulama yoktu; (b) `/.env`, `/.git/config` sunuluyordu; (c) proje içindeki
symlink/junction kök dışındaki dosyaları açıyordu; (d) `Host` başlığı denetlenmiyordu (DNS rebinding);
(e) `/a%00b` isteği yakalanmamış istisnayla **tüm Tuval servisini** çökertiyordu.
**Değişiklik:** `src/server.js` `createStaticHandler`. Oturuma ve sunucu ömrüne özel 32 baytlık
anahtar (`?k=`, sabit zamanlı karşılaştırma); anahtar `s.previewUrl`'de saklanmaz, yalnız yakalama
anında eklenir, API'ye ve görüntü meta verisine dönmez. Çerez yok (çerezler porta bağlı değildir).
`Host` yalnız `127.0.0.1`/`localhost` + aynı port (421). İstek yolunda ve realpath sonrası gerçek
yolda `..` ve nokta ile başlayan parça, NUL, ters bölü, `:` reddedilir. Dosya akışla gönderilir;
`HEAD` yalnız `stat` yapar; işleyici hiçbir girdide süreci düşürmez (500).
Codex bağımsız denetimi ayrıca çerezin başka porta sızabileceğini, kök içi `config.txt → .env`
takma adını, `logo..dark.svg` yanlış pozitifini ve büyük dosyada bellek baskısını buldu; dördü de
düzeltildi.
**Test:** `src/test/statik-onizleme-guvenlik.test.js` (4 test), `src/test/statik-codex.test.js`.

### 7. Codex kurulum kilidi çökmeden sonra kalıcı kalıyordu (01.12.2026)
`src/install-codex.js` kilidi yalnız `openSync(lock, 'wx')` ile alıyordu; kurulum çökerse
`.codex/.tuval-install.lock` kalıyor, sonraki her kurulum `EEXIST` ile düşüyordu. Kilit artık PID
taşıyor; sahibi ölmüş ya da 10 dakikadan eski kilit bir kez temizleniyor, canlı sürecin kilidi
korunuyor. **Test:** `src/test/install-codex.test.js` (13 test).

### 8. Dosya kapsamında büyük/küçük harf ve symlink kaçışı (03.12.2026, Sprint 9)
`scopeCheck` yolları her platformda küçük harfe çevirip karşılaştırıyordu ve `realpath` kullanmıyordu.
Linux'ta `src/a.js` onaylanınca ayrı bir dosya olan `SRC/A.js` de yazılabiliyordu; proje içindeki
`link -> /etc` gibi bir symlink ile `link/x` planda görünüp kök dışına yazılabiliyordu.
**Değişiklik:** `src/server.js` — plan yolları her platformda harf dahil **tam** eşleşir (Codex denetimi:
harf duyarlı APFS birimleri ve NTFS dizinleri var; platformdan duyarsızlık çıkarmak gevşekti). Yalnız Windows
sürücü harfi ve `\` ayracı normalleşir. Ajan farklı harfle yazarsa red alır, plandaki yazımla yeniden dener.
Göreli dosya yolu ajanın o anki klasörüne göre çözülür (araç da oradan yazar); `..` korunur ve reddedilir.
Planla eşleşen yolun gerçek konumu hesaplanır: dosya henüz yoksa var olan en yakın atanın `realpath`'i + kalan
parçalar (yalnız gerçekten olmayan, `ENOENT`, parçalar için üste çıkılır). Kök dışına çıkıyorsa, kök içinde ama
**planda olmayan** bir dosyaya çıkıyorsa (ör. planlı `src/a.js -> ../gizli.js`) ya da var olup çözülemiyorsa
(sarkan symlink, döngü, erişim yok) yeni ret kodu **`path_escape`**. Bilerek kök dışını gösteren bir symlink altındaki dosyalar
(ör. monorepoda `packages/ortak -> ../../ortak`) artık onaydan sonra yazılamaz; oturumu gerçek kökten başlat.
**Test:** `src/test/guvenlik-durustluk.test.js` (yol testleri).

### 9. Codex `apply_patch` onaydan sonra kapsam denetimine girmiyordu (03.12.2026, Sprint 9)
Codex'in yazma aracı `apply_patch` dosya yolu alanı taşımıyor; kapsam denetimi yalnız `Write/Edit/...`
için çalıştığından onaydan sonra Codex planın `files` kapsamı dışına yazabiliyordu.
**Değişiklik:** `src/hook.js` yamayı katı ayrıştırır (`src/common.js` `patchParse`): `*** Begin Patch` içeren
tam bir metin alanı, Begin/End dışında metin yok, yalnız `Add/Update/Delete File:`, `Move to:` ve `End of File`
başlıkları; yollar kırpılmaz ve normalleştirilmez. Tüm hedefler (taşıma hedefleri dahil) ajanın klasörüne metin
olarak eklenip `file_paths` + `file_paths_total` ile gider; `src/server.js` her yolu denetler. Ayrıştırma
belirsizse, 60'tan fazla hedef varsa ya da gönderilen sayı toplamla tutmuyorsa **tüm yama** `file_path_missing`
ile reddedilir; `..` içeren yol reddedilir. **Sınır:** Codex'in gerçek `PreToolUse` girdisi canlı oturumda
ölçülmedi. Biçim farklıysa sonuç gevşeme değil, kapsamlı planlarda `apply_patch` reddidir. Eski bir Codex eklenti
kopyası (yeni hook alanlarını göndermeyen) kapsamlı planlarda `apply_patch` reddi alır: `npm run codex-kur` ile yenile.
**Test:** `src/test/guvenlik-durustluk.test.js` (apply_patch + hook testi).

### 10. Onay olayı ile model arasında çökme (03.12.2026, Sprint 9)
Onay/ret önce olay günlüğüne (`events.jsonl`, ekleme), sonra `model.json`'a (geçici dosya + `rename`, atomik)
yazılıyor. İki dosya tek işlemde atomik yazılamaz; çökme araya denk gelirse günlükte onay vardı, modelde yoktu.
**Karar:** Sıra korunur (önce olay). Ters sıra çökmede *kaydı olmayan bir onayla* kapıyı açık bırakırdı.
Kapı kararı yalnız modelden verilir. Yüklemede tutarsızlık fail-closed çözülür: modele düşmemiş onay sayılmaz
ve günlüğe **`approval_not_persisted`** yazılır (kullanıcı yeniden onaylar). Modele düşmemiş ret ve otomatik
onay geri alma ise uygulanır (`rejection_recovered`, `revoke_recovered`). Bu kural kapıyı yalnız kapatır.
Adaylar, `model.json`'daki son kayıtlı olay sırasından (`seq`) **sonraki tüm** olaylardır; bellekteki son 500 olay
penceresine bağlı değildir. Kurtarma tekrar çalıştırılabilir: ret/geri alma her yüklemede modele karşı yeniden
uygulanır, işaretçi bir kez yazılır; kurtarma ancak model kaydedilince tamamlanmış sayılır (Codex denetimi).
**Test:** `src/test/guvenlik-durustluk.test.js` (kalıcılık testleri).

### 11. "Önce" görüntüsü son 500 olaya bağlıydı (ARCH-4, 03.12.2026, Sprint 9)
"Bu oturumda uygulamaya yazıldı mı?" sorusu yalnız bellekteki olaylardan (yüklemede son 500, çalışırken
en fazla 1000) cevaplanıyordu. Olaylar taşınca yeni bir cihaz boyutunda değişmiş uygulama "önce" diye
kaydedilebiliyordu. Bu bir kapı açığı değil, yanlış görsel kanıttı. **Değişiklik:** yazma işareti ve son yazma
sırası oturum modelinde kalıcı (`yazildi`, `sonYazmaSeq`); git tespiti de işareti koyar.
**Sınır:** Onay sonrası uygulama özeti (`uygulama`) hâlâ bellekteki olaylardan hesaplanır; çok uzun
oturumlarda eski yazma kanıtları listeden düşebilir.

### 12. Onay sonrası Bash yazmalarını sonradan tespit ve isteğe bağlı sıkı Bash modu (03.12.2026, Sprint 9)
"Hâlâ sınır olan şeyler" listesindeki 1. madde için iki uygulanabilir önlem eklendi; ikisi de varsayılan kapı davranışını gevşetmez:
- **Tespit (engelleme değil):** Planda `files` varsa ve oturum kökü bir git deposundaysa (alt klasör de olur)
  onay anında `git status --porcelain` ve `HEAD` kaydedilir (`src/git-iz.js`). Taban **asenkron** alınır (servis
  bloke olmaz) ve toplam süre bütçesiyle (varsayılan 8 sn) sınırlıdır; bütçe dolunca git süreç grubu `SIGKILL`
  ile öldürülür ve tespit `zaman_asimi` olur. Taban alınana dek o oturumun kapısı **bekler** (ajan tabandan önce
  yazamaz); onay yanıtı da o zaman döner. Tuval depo tanımlı program **çalıştırmaz**: her okumadan önce
  `git config --show-scope --get-regexp '^filter\.'` (yalnız okur) ile `filter.*.clean/smudge/process` aranır.
  Depoya özgü (`local`/`worktree`) ya da ortamdan/komuttan gelen (`command`) bir tanım varsa tespit o depoda
  kapalıdır (`filtre_var`). Kullanıcının kendi genel/sistem yapılandırmasındaki sürücüler (ör. Git LFS) kullanıcının
  kurduğu araçlar sayılır ve tespiti kapatmaz; bu durumda `git status` o aracı Tuval sürecinde çalıştırabilir. `core.fsmonitor` kapatılır, alt modüllere
  girilmez.
  Her Bash/PowerShell çalıştırmasından ve tur sonundan (`Stop`) sonra yeniden okunur; tabana göre değişen,
  silinen ya da (ajan commit ettiyse) iki `HEAD` arasında farklı olan dosyalar planla eşlenir. Plan dışı
  olanlar **`plan_disi_degisiklik`** olayına ve arayüzdeki "Plan dışı (bilgi)" listesine düşer; plandakiler
  `git_degisiklik` olarak "Yapıldı" kanıtı sayılır. Git yoksa ya da depo değilse arayüz/özet bunu açıkça söyler
  (`gitTespiti: depo_degil | git_yok | kapsam_yok | cok_buyuk | zaman_asimi | filtre_var | kismi`). İki `HEAD`
  arasındaki fark alınamaz ya da sınırı aşarsa sonuç `acik` değil **`kismi`** gösterilir (kaçan değişiklik geri gelmez).
- **Sıkı Bash modu (isteğe bağlı):** `tuval --siki-bash` ya da `TUVAL_SIKI_BASH=1`. Tam onayda da
  Bash/PowerShell yalnız otomatik onaydaki yalın test komutlarına açılır; diğerleri **`strict_bash`** ile
  reddedilir. Bu bir **komut izin listesidir, yazma sınırı değildir**: `npm test` proje betiğini, `node --test`
  proje kodunu çalıştırır ve bunlar her dosyaya yazabilir. Karar tam komutla verilir: hook sırrı servise
  göndermez, ama maskeleme komutu değiştirdiyse ya da komut 300 karakteri aşıyorsa `command_exact=false`
  bildirir ve komut güvenli sayılmaz. Varsayılan kapalı, çünkü açık olması mevcut kullanıcıların derleme/kurulum/git komutlarını
  onaydan sonra kırar. Servis ayarı `/api/state` içinde `settings.strictBash` olarak görünür.
**Test:** `src/test/guvenlik-durustluk.test.js` (git tespiti, sıkı mod, CLI).

### 13. Codex eklentisi kurulduğu hâliyle fail-open'dı; güvenilmemiş kanca sessizce kapısızdı (04.12.2026, Sprint 9 canlı)
Gerçek Codex CLI 0.167.1 ile canlı koşuda bulundu (`codex-kurulu` S1/S1b: plan yokken `index.html` yazıldı).
- **Çöküş = izin:** `codex-kur` eklentiye elle yazılmış bir dosya listesi kopyalıyordu; `prototip.js` eksikti. Kanca
  her çağrıda `Cannot find module './prototip'` ile **çıkış 1** verdi. Codex PreToolUse sözleşmesinde yalnız
  **çıkış 2** (gerekçe stderr'de) engeldir; 1 engel sayılmaz, `apply_patch`/kabuk plansız geçti. MCP `tuval_plan` da
  aynı modül yüzünden çalışmadı. (Sözleşme Codex ikilisindeki ileti metinleriyle doğrulandı: "PreToolUse hook
  exited with code 2 but did not write a blocking reason to stderr".)
  **Düzeltme:** (a) kopyalanacak dosyalar giriş noktalarının (`hook.js`, `mcp.js`, `plan.js`) `require` grafiğinden
  çıkarılır; `src/` dışı ya da bulunamayan modül kurulumu durdurur. (b) PreToolUse komutu sarmalanır:
  POSIX `… --codex || { echo '<gerekçe>' >&2; exit 2; }`; Windows'ta `try { … } catch { stderr + exit 2 }` ve
  `$LASTEXITCODE` 0 değilse stderr + `exit 2` (catch `$LASTEXITCODE`'a güvenmez). Bu garanti **sarmalayıcının kendisi
  çalışıp hata kodunu alabildiği** durumlarla sınırlıdır (ör. kabuk/PowerShell hiç başlamazsa sonucu Codex belirler).
  Kanca başlayamazsa (modül eksik, sözdizimi hatası, node yok) Codex **engeller**: güvenilen ve gerçekten çağrılan
  Tuval PreToolUse kancasının kapsadığı araç çağrıları, eklenti kullanıcı düzeyinde olduğundan `.tuval` işaretsiz
  projelerde de engellenir (bilinçli fail-closed; teşhis `tuval doctor`). Yalnız
  PreToolUse sarılır: Stop'ta çıkış 2 "devam et" demektir. (c) `hook.js` tasarım taslağı modülünü tembel yükler:
  yüklenemezse taslak muafiyeti yoktur, yazma normal kapıya gider. Proje kipi `install-codex.js` de var olmayan
  `src/codex-hook.js` yerine `src/hook.js --codex`'i aynı sarmalayıcıyla kurar.
- **Güvenilmemiş kanca = kapı yok:** Codex, kullanıcı `/hooks` ile güven vermediyse (config.toml
  `[hooks.state."tuval@tuval-yerel:hooks/hooks.json:pre_tool_use:0:0"] trusted_hash`) eklenti kancalarını **hiç
  çalıştırmaz ve uyarı vermez**. Tuval bunu kanca tarafında engelleyemez (çalışmayan kanca hiçbir şey yapamaz).
  Tuval güncellemesinden sonra kanca komutu değişir, Codex kancayı `modified` sayar ve yeniden güven verilene kadar
  **kapı çalışmaz**; `codex-kur` çıktısı bunu ve güven adımını açıkça söyler.
  `tuval doctor` (denetim sonrası düzeltildi): Codex'in kanca listesini (`codex app-server` → `hooks/list`) **yalnız
  veri olarak** okur; listedeki komutu **asla çalıştırmaz**. Kullanılan `codex` yürütülebilirinin yolunu raporlar;
  yanıt şeması ve boyutu (4 MB) sınırlıdır, `null`/beklenmeyen biçim hata olarak raporlanır, zaman aşımında süreç
  ağacı öldürülür (Windows `taskkill /T`, POSIX süreç grubu); alt süreç asgari ortamla başlar. Eklenti ve proje kipi
  ayrı denetlenir ve üç satır ayrı raporlanır: **güven** (`trustStatus` `trusted`/`managed` ve `enabled`), **kurulu
  komut doğrulaması** (kaynak `plugins/cache/tuval-yerel/tuval` altında ya da `<proje>/.codex/hooks.json`; komut
  metni `codex-kur`/`install-codex`'in ürettiği metinle **birebir** aynı; değilse HATA "kurulu kanca komutu
  beklenenden farklı", hiçbir şey çalıştırılmaz) ve **betik denemesi** (yalnız doğrulanmış kopyadaki `src/hook.js`,
  `process.execPath` ile, sabit argümanlarla, asgari ortamla — PATH/HOME/SystemRoot + geçici TUVAL_DATA, ulaşılamaz
  TUVAL_URL — örnek `apply_patch` girdisiyle; engel beklenir). Betik denemesi sarmalayıcıyı değil betiği dener;
  sarmalayıcıya güven komut metninin birebir doğrulamasından gelir.
  Servis, oturumda **gerçek bir PreToolUse gözlemi** olmadan gelen planı `hook_warning` ile yanıtlar; arayüzün durum
  alanı ve plan aracı çıktısı "kancalar çalışmıyor olabilir" uyarısı gösterir. Uyarıyı yalnız kapı isteği
  (`/api/gate`) ya da kapının muaf yollarda (plan aracı, `plan.js`) gönderdiği `pretool_seen` olayı kaldırır;
  `prompt_submit` ve diğer olaylar kaldırmaz (yalnız istem kancası çalışıyor olabilir). Bu uyarı bir **sezgidir**:
  kanca oturumda bir kez çalışıp sonra güveni kaldırılırsa (ör. güncelleme sonrası `modified`) görmez.
- **Denetim sonrası geri alınanlar (lider kararı, kapı gevşemez):** Codex `apply_patch` için tasarım taslağı
  muafiyeti, Codex `list_mcp_resources`/`list_mcp_resource_templates` muafiyeti ve olay kaydında `tool_use_id`'nin
  maskelemeden muaf tutulması bu sprint içinde eklenip **kaldırıldı**. `apply_patch` her zaman normal kapıdan geçer;
  MCP kaynak listeleme plandan önce reddedilir; `tool_use_id` diğer alanlar gibi maskelenir (kapı eşleştirmesi ham
  değeri yalnız bellekte kullanır, kayda yazmaz). **Bilinen sınır:** Codex tasarım taslağı dosyası yazamaz; sayfa
  HTML'ini `tuval_plan` çağrısında `prototype.pages[].html` (ve `prototype.css`) içinde satır içi verir.
**Test:** `src/test/statik-codex.test.js` (require grafiği; kurulu kopyada deny, modül eksik/sözdizimi hatasında
çıkış 2; boşluk/`'`/`$`/ters tırnaklı yolla gerçek `sh`; PowerShell catch yapısı), `src/test/install-codex.test.js`,
`src/test/doctor.test.js` (listedeki komut çalıştırılmaz, kaynak/komut doğrulaması, şema/boyut/süreç ağacı, proje
kipi), `src/test/canli-s9.test.js` (geri alınan muafiyetler, uyarının yalnız PreToolUse ile kalkması).

### 14. Antigravity: plan gönderilemiyordu; köprü açık `allow` veriyordu (04.12.2026, Sprint 9 canlı)
- `tuval init --agy` MCP sunucusu kurmuyordu; kullanıcı eklenti olarak eklese bile agy sunucuyu `tuval_tuval` adıyla
  yüklüyor, köprü yalnız `tuval`'ı tanıyordu → plan aracı `no_plan` ile reddedildi (kilit). Kurulum artık proje-yerel
  eklentiyi (`.agents/plugins/tuval/{plugin.json,mcp_config.json}`) yazar; köprü yalnız `tuval` ve `tuval_tuval`
  adlarını **tam eşleşmeyle** kabul eder. Bu muafiyet **ad temellidir**: agy kanca verisi (`toolCall.args.ServerName`)
  sunucunun kaynağını (hangi eklenti/yapılandırma) taşımaz, bu yüzden kaynak doğrulanamaz. Aynı adla başka bir MCP
  sunucusu yüklenirse onun `tuval_plan`/`tuval_bekle` çağrısı (yalnız bu oturumun kimliğiyle) Tuval kapısından
  geçmeden agy'nin izin akışına (`ask`) gider; agy kendi izin akışını uygular, Tuval açık izin vermez.
  `mcp_config.json`'a bu makineye özgü **mutlak yollar** yazılır (`node`, `src/mcp.js`, verildiyse `TUVAL_DATA`):
  kullanıcı adı ve klasör yapısını içerebilir. `TUVAL_TOKEN` yazılmaz; `TUVAL_URL` yalnız tam olarak
  `http://127.0.0.1:<port>` ise yazılır (kullanıcı bilgisi, sorgu, yol taşıyamaz). Kurulum klasörü projenin yerel
  `.git/info/exclude` dosyasına ekler; projenin `.gitignore`'una onaysız yazmaz.
- Köprü engellemediği durumlarda (salt-okunur araç, plan aracı, onaylı yazma, `.tuval`'sız proje) agy'ye
  `"decision":"allow"` dönüyordu; agy belgesine göre `allow` "aracı otomatik onayla"dır ve kullanıcının izin akışını
  atlayabilir. Artık her bu durumda **`ask`** döner (izin kararı agy'nin). Not: agy 1.5.23'te boş `{}` "karar yok"
  değil **ret** olarak işlendi (canlı deneme: `tool call denied by pre-tool hook`); bu yüzden boş yanıt kullanılmaz.
  Aynı denemede `-p` kipinde izin isteyen `run_command`, `allow` ile de `ask` ile de otomatik reddedildi; izinli
  `read_file` ikisinde de geçti.
**Test:** `src/test/agy-hook.test.js` (B4/B6 testleri, install-agy URL ve git exclude testleri).

### 15. Linux/VPS: arka plan servisi, denetim soketi ve uzak erişim (08.12.2026, Sprint 10)
Ekransız Linux VPS desteği (`src/ortam.js`, `src/servis.js`, `src/uzak.js`, `src/tarayici.js`) main ile birleştirilirken
aşağıdaki kurallar uygulandı ve bütünleştirmede bulunan açıklar kapatıldı.
- **Ağ yüzeyi:** `0.0.0.0` ve `::` dinlemesi kod düzeyinde reddedilir. Varsayılan tek dinleyici `127.0.0.1`'dir;
  uzak erişim için SSH yerel port yönlendirmesi önerilir. Tailscale yalnız `--tailscale` / `TUVAL_TAILSCALE=1`
  ile açılır: doğrulanmış `100.64.0.0/10` arayüz IP'sine ek dinleyici bağlanır, `Host`/`Origin` yalnız bu IP ve
  MagicDNS adıyla genişler. Tailscale yapılandırmasına (`serve`/`funnel`) dokunulmaz.
- **Bootstrap anahtarı:** Tek kullanımlık `/bootstrap?key=...` bağlantısı `daemon.log`, `journald` ya da diske
  yazılmaz; çalışan servisten yalnız yerel denetim soketiyle (Unix soketi `0600`, Windows named pipe) bellekte
  üretilir. Soket umask `077` altında oluşturulur (listen ile chmod arasında pencere yok).
- **`tuval url` yalnız etkileşimli terminalde (stdin + stdout TTY) bağlantı verir.** VPS çalışmasındaki
  `--print-url` bayrağı kaldırıldı: ajanların kabuk araçları TTY vermez ve bayrakla bu sınır aşılabiliyordu.
  Bağlantı kullanıldığında önceki tarayıcı oturumu düşer (tek oturum); kullanıcının sekmesinin aniden `401`
  alması başka birinin bağlantı ürettiğinin işaretidir.
- **Yapılandırma uyuşmazlığı (S10 bulgusu):** Çalışan servis, istenen güvenlik yapılandırmasıyla
  karşılaştırılmadan yeniden kullanılıyordu: `--siki-bash` arka plan servisine hiç iletilmiyordu (sıkı mod
  sessizce kapalı kalıyordu) ve bir kez `--tailscale` ile kurulan systemd birimi bayraksız `tuval`'de Tailnet
  dinleyicisini açık bırakıyordu. **Değişiklik:** daemon ve systemd birimi Tailscale (iki yönde) ve sıkı Bash
  ayarı farklıysa yeniden başlatılır/kurulur; denetim soketi `status` yanıtı `settings.strictBash` döner.
- **Kapsam denetimi:** VPS çalışmasının kendi `scopeCheck` kopyası birleştirmede S9 sürümünün yanına ikinci
  bir işlev bildirimi olarak düşmüştü (JavaScript'te sonraki bildirim geçerli olur); kaldırıldı, S9'un
  symlink/kısmi onay/`apply_patch` denetimi tek kaynaktır.
- **Tarayıcı indirme ve sandbox:** `tuval browser install` yalnız HTTPS `storage.googleapis.com` kaynağını
  kabul eder, arşivi açmadan önce SHA-256 özetini doğrular ve Zip-Slip denetimi yapar. Chromium sandbox'ı
  kendiliğinden kapatılmaz; açılamıyorsa temel taslak moduna (`wire-canvas`) geçilir.

- **Codex bağımsız denetimi (gpt-6.2-sol, 13 bulgu) ile kapatılanlar:** ana dinleyici artık izin listesiyle
  yalnız `127.0.0.1`/`::1` (IPv6 belirsiz adresin `0:0:0:0:0:0:0:0` gibi yazımları da reddedilir); başlatma
  sonrası çalışan servisin gerçek durumu (port, Tailscale, sıkı Bash) doğrulanır, systemd drop-in'i ya da eski
  süreç "başarılı" sayılmaz; dolu portta çalışan servis istenen sıkı Bash/Tailscale ile doğrulanamazsa çıkış 1;
  `tuval stop` PID dosyasındaki sürece yalnız `/proc/<pid>/cmdline` Tuval `server.js`'ini gösteriyorsa sinyal
  gönderir; yönetilen tarayıcı klasörü `TUVAL_DATA`'nın üstünden türetilmez (`/tmp/browsers` riski) ve kök→ikili
  yolunun her parçası symlink olmamalı, bu kullanıcıya ait ve başkalarınca yazılamaz olmalıdır; arşivden çıkan
  ikili düzenli dosya olmalı ve gerçek yolu çıkarma klasöründe kalmalı; denetim soketi parçalı JSON'u doğru
  birleştirir ve 16 eşzamanlı bağlantıyla sınırlıdır; systemd değerlerinde kontrol karakteri reddedilir, `%`
  kaçışlanır; `KillMode=mixed` + `TimeoutStopSec=10` (ana süreç çökse de Chromium geride kalmaz); port 80'de
  `Host` doğru karşılaştırılır.

**Test:** `src/test/linux-headless-remote.test.js`, `src/test/s10-uzak-guvenlik.test.js`.

### 16. Ajanın kendi planını onaylaması: köken-bağlı oturum ve Linux kafesi (08.12.2026, Sprint 10)

**Sorunlar (ikisi de canlı kanıtlı):**
- **A, çerez başka porta gidiyordu:** Arayüz çerezi `tuval_ui` `127.0.0.1` için veriliyordu ve çerezler porta bağlı
  değildir. Kullanıcı aynı tarayıcıda ajanın `127.0.0.1:<başka port>` sunucusunu açınca çerez oraya da gidiyordu.
  Gerçek Chromium ile eski kodda denendi: saldırgan sunucu çerezi aldı ve tekrar oynatınca `/api/state` 200,
  `approve` 200 döndü (`approvedRevision: 1`).
- **B, aynı kullanıcı:** Kabuğu olan ajan denetim soketinden bağlantı alabiliyordu. Ayrıca `model.json`'u ve Tuval
  kodunu değiştirebiliyordu.

**Değerlendirilen seçenekler:**

| Seçenek | Değerlendirme |
|---|---|
| Ayrı makine adı (`tuval.localhost`) | A'yı yalnız kısmen çözer: ajan da aynı adda başka port açabilir. B'ye etkisi yok. |
| Ayrı OS kullanıcısı | B için en güçlü sınır, ama kurulum `sudo` ister (bu VPS'te yok). Tek seferlik yönetici kurulumu yapılabiliyorsa önerilir. |
| Docker, devcontainer ya da VM | Güçlü, ama bu ortamda Docker erişimi yok. |
| bwrap ya da yetkisiz user namespace | AppArmor engelliyor; Codex'in kendi sandbox'ı da bu yüzden çalışmıyor. |
| WebAuthn ikinci faktör | Aynı kullanıcı Tuval kodunu değiştirebildikçe tek başına anlamsız; kafesle birlikte ileride eklenebilir. |
| macOS `sandbox-exec` ve Windows | Denenmedi. Bu platformlarda B açık kalır. |
| **Seçilen** | A için köken-bağlı başlık sırrı; B için Linux'ta yetkisiz Landlock + seccomp kafesi (`tuval kafes`). |

**A, köken-bağlı oturum:**
- `/bootstrap` artık yönlendirme yapmıyor, küçük bir sayfa dönüyor. Bu sayfa:
  - CSP'si nonce'lı,
  - oturum sırrını `sessionStorage`'a yazar.
- `sessionStorage` yalnız aynı şema + host + **port** tarafından okunabilir.
- Arayüz her istekte sırrı `x-tuval-ui` başlığıyla gönderir. Başka koken bu başlığı preflight olmadan
  ekleyemez.
- Kalan çerez yalnız şu uçlarda geçerlidir: `GET` ve `Path=/api/`, tam beş `.png` ucu.
  - Sızarsa yalnız ajanın kendi ürettiği ekran görüntüleri okunur.
  - JSON, karar ya da onay ucunu açmaz.
- Test: `src/test/ui-cerez-port.browser.test.js` (gerçek Chromium).
  - Çerezin başka porta gittiği gözlenir.
  - Tekrar oynatma 401 alır.
  - Eski kodda aynı senaryo onay üretmişti (negatif kontrol).

**B, Linux kafesi** (`tuval kafes -- claude ...`, `src/kafes.py` + `src/kafes.js`): yetkisizdir, alt süreçlere
geçer ve geri alınamaz.

- **Landlock (dosya sistemi):**
  - Yazılabilir: proje, `/tmp`, ajanların kendi klasörleri (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.npm`) ve
    `tasarim-taslak/`.
  - Salt okunur: sistem klasörleri ve Tuval kodu.
  - Veri klasöründen yalnız `token` okunur.
  - Ev dizininin geri kalanı erişilemez (`~/.ssh`, tarayıcı profilleri, `~/.bashrc`, `~/.config`).
  - İzin listesi veri klasörünü ya da üst klasörlerini kapsarsa kafes başlamaz.
- **Landlock (ağ, ABI ≥ 4):** Tuval portunda `bind` yasak. Ajan servisi öldürüp yerine sahte bir sunucu
  koyamaz.
- **seccomp:** Ölçüldü: yalnız Landlock varken kafesten bir adımda kaçılabiliyordu.
  - `systemd-run --user` (oturum D-Bus'u) kafes dışında komut çalıştırdı.
  - Dışarıdaki bir Node sürecine SIGUSR1 gönderilince V8 denetçisi açıldı.

  Landlock ABI < 6 Unix soketlerini ve sinyalleri kısıtlamaz. Bu yüzden kapatılanlar:
  - AF_UNIX soket oluşturma (`socketpair` serbest),
  - SIGUSR1 gönderme,
  - `TIOCSTI`/`TIOCLINUX`,
  - io_uring,
  - yabancı mimari ve x32 sistem çağrıları.

  Devralınan dosya tanıtıcıları kapatılır. Landlock ya da seccomp kurulamazsa ajan **başlatılmaz**.
- **Denetim soketi kanıtı:** `bootstrap` ve `stop` veri klasöründeki 0600 `ctl.key`'i ister. Kafesteki ajan bu
  dosyayı okuyamaz. Kafes AF_UNIX'i de kapattığı için bu ikinci katmandır.
- **Servis:** `--disable-sigusr1` ile başlar (daemon ve systemd).
- **Önizleme tarayıcısı:** Linux'ta CDP için TCP portu yerine boru (`--remote-debugging-pipe`) kullanır.
  - Eski kodda kafesten dinleyen CDP portu bulunabiliyordu (negatif kontrol). Bu porta bağlanan, kafes
    dışındaki tarayıcıyla dosya okuyabilirdi.
  - Yeni kodda port yok.
- **Kapı kafeste hep etkin:** Kafes ajan ortamına `TUVAL_KAFES_PROJE` koyar. `.tuval` silinse de kancalar
  kapıyı uygular.

**Bağımsız denetimden sonra (Codex `gpt-6.2-sol`) kapatılanlar.** İlk ikisi önce kafeste canlı olarak denendi;
ikisinde de saldırı başarılı oldu:
- **`fcntl(F_SETOWN/F_SETSIG)` + `O_ASYNC` ile dışarıdaki sürece SIGUSR1:** Hedef sinyali aldı. Artık
  `F_SETOWN`, `F_SETSIG`, `F_SETOWN_EX`, `FIOSETOWN`, `SIOCSPGRP` ve `FIOASYNC` kapalı.
- **`socketpair(AF_UNIX, SOCK_DGRAM)` + `sendto` ile dışarıdaki Unix datagram soketine gönderim:** Gönderim
  başarılıydı. Artık `socketpair` yalnız `SOCK_STREAM`.
- **Devralınan tanıtıcılar:** `close_range(3, ~0)` ile kapatılıyor.
- **İzin listesi denetimi gerçek yollar (symlink çözülmüş) üzerinde yapılıyor:**
  - Proje Tuval deposu ya da onun içi olamaz.
  - Ek izinler veri klasörüne ya da `~/.tuval`'a giremez.
  - `TUVAL_DATA` mutlak yol olmalı.
  - `kafes.py` dizin/dosya türünü açılan tanıtıcıdan (`fstat`) okuyor.
- **Ajan yapılandırması kafes dışında kod çalıştıramaz:**
  - Claude Code'da `~/.claude` (ayarlar, kancalar, eklentiler, beceriler) ve `~/.claude.json` (MCP
    sunucuları) **salt okunur**. Yalnız durum klasörleri yazılır. Gerçek `claude -p` ile doğrulandı;
    `settings.json` ve `~/.claude.json` değişmedi.
  - Codex ve Antigravity durum klasörleri dosya bazında ayrılamıyor: Codex, `~/.codex` salt okunurken
    açılmadı (ölçüldü). Bu yüzden çalıştırılabilir yapılandırmaları (`config.toml`, `hooks.json`, `plugins/`,
    `skills/`, agy `settings.json`, `mcp/`, `bin/`) kafes başlamadan kopyalanır. Çıkışta değiştiyse geri
    yüklenir ve uyarılır (canlı denendi). `~/.gemini/config` salt okunur.
  - npm önbelleği kafese özel.
- **Tarayıcıyı açarken tek kullanımlık anahtar süreç argümanına konmuyor:** `/proc/<pid>/cmdline` kafesten
  okunabilir. Tarayıcı veri klasöründeki 0600 yönlendirme dosyasını açar; gerçek Chrome'da yönlendirme
  doğrulandı.
- **Önizleme tarayıcısının geçici profili** `/tmp`'den servisin veri klasörüne taşındı. Kafes dışında çalışan
  tarayıcının profilini ajan değiştiremez.
- **`ctl.key`:** Atomik yayımlanıyor (geçici dosya + `link`). `O_NOFOLLOW` ile açılıp aynı tanıtıcı üzerinde
  denetleniyor.

**Canlı saldırgan senaryoları (VPS, kernel 6.8, Landlock ABI 4):** Kafesteki betik gerçek sistem çağrılarıyla
denedi. Engellenenler:
- `ctl.key` ve `model.json` okuma,
- `model.json` yazma,
- veri klasörünü listeleme,
- `hook.js`'i değiştirme,
- `~/.ssh` ve `~/.config` okuma,
- `~/.bashrc` ve systemd birimi yazma,
- `/proc/<servis>/environ` okuma,
- denetim soketine bağlanma,
- `systemd-run` ve `busctl`,
- SIGUSR1 (9229 kapalı kaldı),
- ptrace,
- anahtarsız `/bootstrap` (403),
- ajan token'ıyla onay (403),
- dinleyen CDP portu arama,
- `.tuval` silinince plansız Write (deny),
- servis öldürüldükten sonra Tuval portunu `127.0.0.1` ve `::1`'de dinleme (EACCES),
- servis yokken Write (deny).

Kafeste gerçek Claude Code (`claude-sonnet-5-5`) ile plan → onay → yazma akışı çalıştı.

**Kafeste bile kalan sınırlar:**
- Ajan servisi öldürebilir ya da durdurabilir (SIGKILL/SIGSTOP). Sonuç hizmet kesintisidir: kapı fail-closed
  reddeder.
- **Sonraki oturumları etkileyen proje yapılandırması (kısmi koruma, tam izolasyon değil).** Kafes, projede
  kafes dışında kendiliğinden kod çalıştırabilen yolların anlık görüntüsünü alır: `.git/hooks`, `.git/config`
  (`core.hooksPath`, `core.fsmonitor`, filtre sürücüleri vb.), `.git/info`, proje `.claude/`, `.codex/`,
  `.agents/`, `.mcp.json`, `.vscode/tasks.json`, `.tuval`. Çıkışta değişen her şey geri yüklenir, ajanın sürümü
  veri klasöründeki `kafes-yedek/<zaman>/` altına (kafesin erişemediği yere) kopyalanır ve uyarı basılır. Canlı
  denendi: kafeste yazılan `pre-commit` kancası, `core.hooksPath` ve `.claude/settings.json` çıkışta geri alındı,
  ajan sürümleri yedekte duruyordu. Geri yükleme sertleştirmesi (üçüncü denetim turu ve kendi incelemem):
  - Ara klasör symlink'e çevrilmişse (ör. `.git` → `~/.ssh`) önce symlink kaldırılır. Eski hali, kafes dışında
    çalışan geri yüklemeyi proje dışındaki dosyaları silip üzerine yazmaya yönlendirebiliyordu (negatif kontrolle
    ölçüldü; yayımlanmış sürümde korunan yollar yalnız ajanın değiştiremediği ev klasörü altındaydı).
  - Çıkış durumu yalnız `lstat` ile alınır; yeni ya da boyutu değişmiş dosya okunmaz. 300 MB'lık dosya geri yüklemeyi
    durdurmadı (canlı). Karşılaştırma hata verirse kök bütünüyle ilk haline kurulur; kurulum da başarısız olursa
    `tuval kafes` 3 koduyla çıkar ve denetlenecek yolları yazar. 64 MB üstü dosyalar yedeklenmez.
  - **Kafes bekçisi:** `kafes.py` kafesi kurmadan önce çatallanır; ebeveyn kafes dışında alt süreç bekçisi
    (`PR_SET_CHILD_SUBREAPER`) olur. Ajan çıkınca geride kalan tüm torunlar (`setsid`, çift çatal) durdurulup
    öldürülür. Böylece arka plandaki bir süreç geri yüklemeden **sonra** kanca yazamaz (eski kodda iki arka plan
    süreci de yazdı, yenisinde yazamadı; test var). Yan etki: ajanın arka planda bıraktığı geliştirme sunucuları da
    ajanla birlikte kapanır.
  - Başlatıcı terminal sinyallerinde (Ctrl-C, terminal kapanması, SIGTERM) ölmez; ajan çıkınca geri yükleme yine
    çalışır (SIGTERM canlı denendi). Başlatıcı SIGKILL ile öldürülürse geri yükleme yapılamaz; açık oturum işareti
    sayesinde sonraki `tuval kafes` başlangıcında yollar uyarıyla listelenir (canlı denendi). Bu yalnız **tespittir**.
  Sınırları:
  - **Oturum süresince açık pencere:** Landlock yalnız izin ekler; yazılabilir proje altında salt okunur bir alt
    klasör tanımlanamaz. Kafes sürerken kullanıcı başka bir terminalde `git commit` çalıştırırsa ya da kafessiz bir
    ajan oturumu açarsa değiştirilmiş kanca/ayar o anda etkili olur.
  - **Kullanıcının bilerek çalıştırdığı proje içeriği korunmaz:** `package.json` betikleri, `Makefile`, test
    dosyaları, `.envrc` vb. projenin kendisidir; ajanın yazdığı değişiklik gözden geçirilmeden çalıştırılırsa kafes
    dışında kod çalışır. `CLAUDE.md`/`AGENTS.md` gibi talimat dosyaları da sonraki oturuma metin olarak taşınır.
  - Listede olmayan araçların otomatik çalıştırma yolları (ör. başka editörlerin görev dosyaları) kapsanmaz.
  - **Landlock ABI < 6 (bu VPS: 6.8 çekirdeği, ABI 4):** Kafesteki ajan aynı kullanıcıdaki başlatıcıya ve bekçiye
    sinyal gönderebilir (yalnız SIGUSR1 engelli). İkisini öldürürse geri yükleme ve artakalan süreç temizliği olmaz;
    yalnız sonraki başlangıçta uyarı çıkar. ABI ≥ 6'da sinyal kapsamı bunu engeller (GitHub Ubuntu koşucusunda
    ölçüldü: kafes dışı süreçlere `kill` EPERM).
  - Yan etki: kafes içinde yapılan meşru `git config`/`git remote` değişiklikleri ve proje `.claude/settings.local.json`
    izinleri de çıkışta geri alınır (yedekte kalır).
  - Proje bir `git worktree` ise asıl `.git` proje dışındadır; kafes ona yazamaz (commit kafeste başarısız olur).
  - Tam çözüm, ajanı proje `.git` ve ayar klasörleri salt okunur bağlanmış ayrı bir bağlama ad alanında ya da ayrı
    OS kullanıcısında/konteynerde çalıştırmaktır. Bu makinede AppArmor kullanıcı ad alanlarını (bwrap) engellediği
    için uygulanmadı.
- TCP bağlantısı kısıtlanmaz. Aynı makinede kimlik doğrulamasız dinleyen başka bir yerel servis (ör. açık
  bırakılmış bir `--inspect` portu) kafes dışına köprü olabilir.
- Ajan proje dosyalarına onaysız yazabilir. Kabuk yazmaları için §"Hâlâ sınır olan şeyler" madde 1 geçerlidir;
  kafes bunu değiştirmez.
- Codex ve Antigravity'nin çalıştırılabilir yapılandırması oturum **sırasında** değiştirilebilir. Bu değişiklik
  yalnız çıkışta geri yüklenir: kafes sürerken kafessiz başlatılan bir Codex/agy oturumu değişmiş yapılandırmayı
  görebilir. Codex'te Tuval kanca kodunun kopyası da `~/.codex/tuval-marketplace` ve eklenti önbelleğindedir;
  kafesteki Codex kendi kapı kodunu oturum içinde değiştirebilir (çıkışta geri yüklenir, korunan listede).
- Görüntü çerezi başka porta gider. Sızarsa yalnız ajanın kendi ürettiği ekran görüntüleri okunur.
- Kafes içi canlı Claude koşularından biri, Claude Code'un kendi izin katmanında `index.html` okumasını reddetti.
  Aynı komut tekrar edilince geçti. Neden belirlenemedi; Landlock reddi olduğuna dair kanıt yok.
- Kafes içinde kapılı akışlar: Antigravity (`gemini-4-neon-low`) ile onay → yazma, ret → yazma yok ve `.tuval`
  silinmişken plansız yazma reddi canlı denendi. Codex ilk denemede kafeste Tuval MCP sunucusunu başlatamadı:
  seccomp `socketpair(AF_UNIX, SOCK_SEQPACKET)`'i reddediyordu (strace ile ölçüldü), `tuval_plan` aracı hiç
  yüklenmedi; kapı kapalı kaldı (yazma olmadı). Düzeltme: bağlantılı `SOCK_SEQPACKET` çiftine izin verildi
  (adresli `sendto` yok sayılıyor, veri yalnız eşe gidiyor; ölçüldü), `SOCK_DGRAM` kapalı. Düzeltmeden sonra kafeste gerçek Codex
  (`gpt-6.2-sol`, `low`) ile plan → onay → yazma çalıştı (`write_done` sha256 diskteki dosyayla aynı) ve ret
  sonrası dosya yazılmadı. **Kafeste plansız `apply_patch` reddi doğrulanmadı:** model kapı bağlamını görünce aracı
  hiç çağırmadı; bu ret yalnız kafessiz koşuda gözlendi.
- Landlock ABI ≥ 6 olan çekirdeklerde (GitHub Ubuntu koşucusu) sinyal kapsamı da açılır: kafes dışındaki hiçbir
  sürece sinyal gönderilemez (ABI 4'te yalnız SIGUSR1 seccomp ile engelli).
- Kafes yalnız Linux'tadır. macOS ve Windows'ta B açıktır.
- Windows ACL (CI'da ölçüldü, yönetici hesabı): `token` ve `ctl.key` yalnız SYSTEM, Administrators ve kullanıcıya
  açık. Denetim borusunun varsayılan DACL'i Everyone ve Anonymous'a salt okuma (`0x120089`) veriyor; komut
  gönderilemez, yalnız bağlantı örneği meşgul edilebilir (hizmet kesintisi). Standart kullanıcı hesabında ölçülmedi.
- Ön planda `tuval` (daemon değil) SIGUSR1 bayrağını alamaz. Kafes SIGUSR1'i zaten engeller.

## Hâlâ sınır olan şeyler (dürüst liste)

1. **Tam onaydan sonra Bash/PowerShell komutları dosya kapsamı denetimine GİRMEZ.** Bir kabuk komutunun
   hangi dosyaya yazacağı önceden güvenilir biçimde bilinemez (`sh -c`, betikler, derleyiciler, `git`).
   Onaydan sonra kapsam yalnız dosya araçları için zorlanır: Claude Code `Write/Edit/MultiEdit/NotebookEdit`,
   Codex `apply_patch`, Antigravity `write_file/edit_file/...`, omp `write/edit/patch/...`. Kabuk komutu
   (Claude/Codex `Bash`/`PowerShell`, Antigravity `run_command`, omp `bash/eval/python`) plan dışı dosyaya
   yazabilir. Bunu yalnız dar mod (otomatik onay) ve isteğe bağlı sıkı Bash modu engeller. Git deposunda
   yapılan değişiklik **sonradan tespit edilir**; bu engelleme değildir, dosya çoktan değişmiştir.
   Tespitin görmedikleri: `.gitignore`'daki dosyalar, git dışı projeler, proje kökü dışına yazılan dosyalar,
   gözlem anları arasında değiştirilip geri alınan dosyalar, onaydan önce zaten kirli olup aynı boyut ve zaman
   damgasıyla yeniden yazılan dosyalar, ve değişikliği kimin yaptığı (ajan mı, aynı anda düzenleyen kullanıcı mı).
   Filtre sürücüsü denetimi ile `git status` arasında yapılandırmayı değiştiren eşzamanlı bir süreç (yarış)
   yakalanmaz. Sıkı Bash modu bir komut izin listesidir; izinli test komutları da proje kodunu çalıştırır.
2. **Onaydan sonra MCP araçları ad kuralıyla ayrılır.** Adında write/edit/create/delete/remove/append/patch/
   move/rename geçen `mcp__*` araçları reddedilir; geçmeyen (ör. `mcp__db__execute`) serbesttir ve yan etkisi
   denetlenmez. Antigravity'nin ve omp'nin bilinmeyen araçları da aynı kurala tabidir.
3. **Symlink denetimi yarışa açıktır (TOCTOU).** Kapı kararı ile gerçek yazma arasında kök içinde yazma izni
   olan biri (ör. onaylı bir Bash komutu) bir klasörü symlink'e çevirebilir.

4. **Kapı bir güvenlik sınırı değil, bir onay kapısıdır.** `PreToolUse` hook'ları Claude Code
   tarafında bilinen kaçışlara açıktır (sessiz başarısızlık, modelin kendi hook'unu
   değiştirmesi). Gerçek izolasyon isteniyorsa ajan devcontainer/VM içinde çalışmalı.
   **Aynı OS kullanıcısı:** ajan kafessiz çalışıyorsa (macOS, Windows, ya da Linux'ta `tuval kafes` kullanılmadan)
   kabuğu olan bir süreç Tuval'in veri klasörünü, kodunu ve `ctl.key`'i okuyup yazabilir; dolayısıyla kendi planını
   onaylayabilir. Bu platformlarda güvence yalnız ajanın kabuğu yokken geçerlidir. Linux'taki önlem için bkz. §16.
   Kafes içinde bile kalan sınırlar §16'nın sonunda listelenmiştir.
   Denetim soketi yarışı: canlı bir soket 500 ms içinde yanıt vermezse ikinci bir Tuval süreci onu eski sayıp
   silebilir (aynı veri klasörüyle iki servis; aynı kullanıcı gerektirir).
   Codex ikinci tur denetiminde kısmen kapalı kalanlar: yönetilen tarayıcı yolunun sahiplik denetimi tarayıcı
   klasöründen başlar, üst klasörler denetlenmez (varsayılan `~/.tuval/browsers`); arşiv çıkarma sırasında
   `unzip`'in symlink davranışı ayrıca sınırlanmaz (arşiv sabit SHA-256 ile doğrulanır); `/proc` olmayan
   sistemlerde soket yanıt vermezse `tuval stop` PID ile durdurmaz, ve kimlik denetimi ile sinyal arasında PID
   yeniden kullanımı yarışı vardır.
5. **Statik önizleme anahtarı yerel gizlilik önlemidir.** Aynı OS kullanıcısıyla çalışan bir
   süreç Tuval'in belleğini/ağ trafiğini okuyarak anahtarı alabilir. Kök içinde yazma izni olan
   biri `realpath` denetimi ile okuma arasında yarış (TOCTOU) deneyebilir. (Alt kaynakların
   yüklenmemesi sorunu Sprint 2'de giderildi; bkz. kapatılan açık 6.)
6. **(Düzeltildi, 01.12.2026) Tarayıcı testleri CI'da atlanmıyor.** Eski not yanlıştı: GitHub
   Actions `ubuntu-latest` imajında `/usr/bin/google-chrome` var ve 20.11 koşusunda tarayıcı
   testleri ubuntu, Windows ve macOS'ta çalıştı (`skipped 0`). Asıl sorun main'in ubuntu'da 2
   gerçek tarayıcı testiyle kırmızı olmasıydı (yük altında önizleme süresi); `src/onizleme.js`
   düzeltildi, regresyon `src/test/onizleme-sure.test.js`.
7. **(Düzeltildi, 01.12.2026) `install-codex.js` artık testli** (13 test; bkz. kapatılan açık 7). Git kökü
   veya worktree keşfi kurulumda yok: kurulum verilen klasöre yazar (test bunu doğrular).
8. **Canlı önizleme motoru bir ağ izolasyonu / sandbox DEĞİLDİR (Sprint 2, 01.12.2026).**
   Önizlenen sayfa gerçek bir headless Chromium/Edge içinde çalışır ve JavaScript'i yürütülür.
   Tuval tarayıcının isteklerini **en iyi çabayla** kısıtlar; tam ağ izolasyonu sağlamaz. Önizlenen
   kodu güvenilmeyen kod gibi çalıştırmak gerekiyorsa Tuval'i ve tarayıcıyı ağ erişimi kısıtlı bir
   VM/konteyner içinde çalıştır.
   - **Ne yapılıyor:** HTTP(S) istekleri CDP `Fetch` ile durdurulur (yalnız loopback; Tuval portu
     yasak; statik modda yalnız statik köken, anahtar sayfanın göremediği başlıkta). Loopback dışı
     ad çözümlemesi kapalıdır (`--host-resolver-rules`; IP adreslerini de kapsadığı ölçüldü).
     Servis çalışanı atlanır, popup/yeni pencere kapalıdır, statik modda ana belgedeki WebSocket
     sayfa betiklerinden önce kapatılır.
   - **Ölçülmüş açık — Worker içinden WebSocket:** CDP `Fetch` WebSocket el sıkışmasını yakalamaz;
     `Network.setBlockedURLs` de Edge 158'de WebSocket'i durdurmadı. Ana belge koruması Worker'lara
     uygulanmadığı için statik modda bir **Worker içinden açılan WebSocket başka bir loopback
     portuna ulaşabilir** (`src/test/onizleme-kanal.test.js` bunu ölçer ve raporlar). Dış adreslere
     ad çözümlemesi kapalı olduğu için açık loopback ile sınırlıdır.
   - **Ölçülmemiş — WebRTC:** proxy'siz UDP `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`
     ile kapatılmak istendi; WebRTC'nin DNS ve `Fetch` dışından bir IP adresine UDP gönderip
     gönderemediği **ölçülmedi**. Kapalı olduğunu varsayma.
   - **Geliştirme modu:** loopback'teki diğer portlara (ör. yerel API) bilinçli olarak izin verilir;
     Tuval portuna WebSocket ağ katmanında kesilmez (Tuval sunucusu `upgrade` isteklerini zaten kabul
     etmez).
   - **Sandbox:** Chromium sandbox'ı Windows ve macOS'ta açıktır; Linux'ta yalnız root olarak ya da
     `TUVAL_BROWSER_NO_SANDBOX=1` ile kapatılır (GitHub ubuntu CI'da açıkça kapalı).
9. **UI testlerinin bir kısmı davranış değil kaynak metni doğruluyor** (CSS seçici regex'i).
   CSS yeniden adlandırıldığında test kırılır, arayüz bozulsa geçebilir.

## Doğrulama

```bash
npm test
# Sonuçlar ortama ve Chromium kurulumuna göre değişebilir; güncel GitHub Actions raporunu doğrula.
```
