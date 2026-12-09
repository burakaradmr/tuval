# Tuval — omp (Oh My Pi) eklentisi

Tuval'in Claude Code kancalarını omp olaylarına bağlar. Kapı mantığı yeniden yazılmaz:
`src/hook.js` aynı girdiyle (`--eklenti`) çalıştırılır, çıkan karar omp kararına çevrilir.

## Ne yapar

| omp olayı | Tuval kancası | Sonuç |
|---|---|---|
| `before_agent_start` | `UserPromptSubmit` | Oturum kaydı + plan talimatı gizli mesaj olarak modele eklenir |
| `tool_call` (salt-okunur olmayan her araç) | `PreToolUse` | Kullanıcı onayı yoksa `block` + gerekçe; salt-okunur komut geçer. Onaydan sonra dosya araçları `files` kapsamıyla sınırlı, komutlar değil |
| `tool_result` | `PostToolUse` | Yazma kanıtı (sha256, bayt) servise işlenir |
| `session_stop` | `Stop` | Plan onayı bekleniyorsa tur bir kez geri çevrilir |

Kapı yalnız proje kökünde `.tuval` dosyası olan projede çalışır (`npm run etkinlestir -- <proje>`).
İşaret yoksa eklenti hiçbir karar vermez.

## Kurulum

1. Tuval servisini kendi terminalinde başlat: `npm start` (proje kökünde).
2. Eklentiyi omp'ye tanıt. Kullanıcı düzeyi (`~/.omp/agent/config.yml`):

   ```yaml
   extensions:
      - <depo kökü>/omp
   extensionHandlers:
      toolCallTimeoutMs: 300000   # onay bekleyen kapı 240 sn'ye kadar bekler
   ```

   Tek oturumluk deneme: `omp --extension <depo kökü>/omp`.
3. MCP plan araçları: `~/.omp/agent/mcp.json` içine `omp/mcp.json` girdisini ekle
   (ya da omp bu dosyayı eklenti paketinden okuyorsa dokunma). Araç adları:
   `mcp__tuval_plan`, `mcp__tuval_bekle`.
4. Hedef projede işareti koy ve yeni bir omp oturumu aç.

## DeepSeek V4.1 Flash alt ajanları (`omp/kos-omp.sh`)

`omp` CLI üzerinden `deepseek/deepseek-flash:high` (DeepSeek V4.1 Flash) modeliyle çalışan
uzman alt ajanlar `omp/ajanlar/*.md` altında tanımlıdır ve `omp/kos-omp.sh` ile koşulur:

| Rol | Varsayılan model | Araçlar | İş |
|---|---|---|---|
| `deepseek-denetci` | `deepseek/deepseek-flash:high` | `read,grep,find` | Fail-open, oturum atlatma ve güvenlik denetimi |
| `deepseek-mimari` | `deepseek/deepseek-flash:high` | `read,grep,find` | Mimari ve protokol uyumu incelemesi |
| `deepseek-test` | `deepseek/deepseek-flash:high` | `read,grep,find` | Test boşlukları ve regresyon senaryosu tasarımı |
| `deepseek-kod` | `deepseek/deepseek-flash:high` | `read,grep,find,edit,write,bash` | Sınırları belirli kod ve test geliştirme |

```powershell
bash omp/kos-omp.sh -a deepseek-denetci -n denetim-1 "src/agy-hook.js ve omp/tuval.mjs dosyalarini denetle"
bash omp/kos-omp.sh -a deepseek-mimari -f gorev.md -b
```

Çıktılar `cikti/omp-<ad>.{log,son.md,durum}` dosyalarına yazılır.

## Antigravity alt ajanları (omp içinden değil)

Antigravity modelleri omp'nin model sağlayıcısı olarak bağlanmaz; ayrı `agy` CLI
süreçleri olarak çalışır. Rol tanımları ve çalıştırıcı: `antigravity/`.

```powershell
bash antigravity/kos-agy.sh -a guvenlik-denetcisi -f gorev.md
bash antigravity/kos-agy.sh -a mimari-danisman "src/hook.js kapisini incele" -b
```

Bu ayrım bilinçli: omp yalnız Tuval kapısını taşır; Antigravity'nin kendi araç döngüsü
ve aboneliği agy sürecinde kalır.

## Bilinen sınırlar

- Eşleme (`omp/tuval.mjs`): `write`/`edit`/`ast_edit`/`patch`/`apply_patch` dosya aracı olarak,
  `bash`/`powershell`/`eval`/`python` komut olarak kapıya girer; salt-okunur listede olmayan diğer
  araçlar `mcp__omp__<ad>` olarak girer. Onaydan önce hepsi reddedilir. Onaydan sonra yalnız dosya
  araçları planın `files` kapsamıyla denetlenir (tek dosya; çok dosyalı yama reddedilir); komutlar
  kapsam denetimine girmez (planda files varsa git deposunda gözlemlenen plan dışı değişiklik sonradan raporlanır, engellenmez; bkz.
  `docs/guvenlik-notlari.md`), `mcp__omp__<ad>` araçları adında write/edit/create/delete/remove/
  append/patch/move/rename geçmiyorsa serbesttir. Claude Code'daki `WebFetch` karşılığı yoktur.
- omp `edit` aracı hashline yaması taşır; kapı özeti dosya yolunu ve yama boyutunu
  gösterir, Claude'daki `old_string`/`new_string` ayrımını göstermez.
- Kapı kararı servise bağlıdır: servis kapalıysa yazma **engellenir** (fail-closed).
- omp MCP adlandırması `mcp__tuval_plan` biçimindedir ve omp bunu `write` aracıyla
  `xd://mcp__tuval_plan` yazarak çağırır; eklenti bu cihazı kapı dışı tutar.
- Antigravity modelleri omp'ye bağlanmaz (bilinçli): güçlü modeller `antigravity/kos-agy.sh`
  ile ayrı `agy` süreçlerinde çalışır.
- Kapı testi 2026-11-11: `mcp__tuval_plan` onaylandı → `write smoke.txt` geçti → dosya
  yazıldı (`hello`). Onay verilmezse/servis yoksa yazma engellenir.
- Test servisi 7790'da çalışıyorsa `~/.omp/agent/.env` ve `mcp.json` aynı
  `TUVAL_URL`/`TUVAL_DATA` değerlerini taşımalı; yoksa kanca 401 alıp fail-closed olur.
