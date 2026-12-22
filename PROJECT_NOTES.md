# DubAI — Güncel Mimari ve Teknik Notlar

Bu doküman, **DubAI** projesinin güncel Modular Monolith mimarisini, 4 adımlı dublaj boru hattını, Wiki-First Series Brain / Manga VLM sistemlerini, yerel MCP sunucusunu ve sıradaki teknik öncelikleri özetler.

---

## 1. Genel Bakış ve Teknoloji Yığını

**DubAI**, anime/video içerikleri için uçtan uca **UVR vokal ayrıştırma, CAM++ konuşmacı kümeleme, bölüm bağlamlı doğal Türkçe çeviri, zero-shot ses klonlamalı TTS dublaj, paylaşımlı Series Brain (Wiki + LN RAG) ve VLM tabanlı Manga stüdyosu** sunan bir **Angular 22 + Electron 45** masaüstü uygulamasıdır.

| Katman | Teknoloji / Paket |
| :--- | :--- |
| **Frontend** | Angular `^22.3.0` (standalone bileşenler), RxJS `~7.8.0` |
| **Stil & Animasyon** | Tailwind CSS `^4.3.5`, GSAP `^3.15.1`, `@ng-icons/material-icons` |
| **Masaüstü / Backend** | Electron `^45.5.0`, TypeScript `~6.0.0`, `esbuild` (CJS bundle), `electron-store` `^12.0.0` |
| **Belge & Medya** | `pdf-lib`, `pdfjs-dist`, `ffmpeg` / `ffprobe`, `yt-dlp` |
| **Yerel Ses ML (Opsiyonel)** | Python `audio-separator` (UVR vokal/enstrümantal), `CAM++` konuşmacı vektörleri |
| **AI & Ajan Protokolü** | OpenRouter (LLM / TTS / Embedding), OpenAI, Gemini, Streamable HTTP MCP (`2025-03-26`) |
| **Geliştirme / Build** | `npm run dev` (`ng serve` + `esbuild` + `electron .`) · `npm run build` |

---

## 2. Modular Monolith Dizin Yapısı

Electron backend'deki 5 büyük servis ince birer facade olarak `electron/services/` altında bırakılmış, alan mantığı `electron/modules/` altına modüler olarak ayrılmıştır (`DUB-32`).

### Electron Katmanı (`electron/`)
* `electron/main.ts` & `electron/preload.ts` — Pencere yaşam döngüsü, servis başlatma, IPC köprüsü ve MCP sunucusu açılışı.
* `electron/services/` — İnce facade ve çekirdek altyapı servisleri:
  * `config.service.ts` — `electron-store` tabanlı ayarlar, 5 gruplu `StudioSettings` (31 ince ayar + clamp + sıfırlama), `TranslationRule[]` ve 4 görevlik OpenRouter model override'ı (`translate`/`analyze`/`shorten`/`embedding`).
  * `setup.service.ts` — Kurulum kontrolü, önbellekli canlı OpenRouter LLM (`/api/v1/models`) ve TTS (`/api/v1/audio/speech/models`) katalog çekimi, arka plan `getSystemStatus` taraması.
  * `usage-ledger.service.ts` — Uygulama geneli tek harcama/token defteri (`.dubai-work/usage-ledger.jsonl`) + OpenRouter bakiye sorgusu + işlem öncesi maliyet tahmini.
  * `llm-trace.service.ts` — Proje bazlı LLM ve RAG çağrı izleri (`llm-traces.jsonl`) + sağ panel 🔍 İz Modalı veri kaynağı.
  * `voice-catalog.ts`, `voice-calibration.service.ts`, `speaker-embed-script.ts` — Sabit ses kataloğu, 4-duygulu kalibrasyon ve Python CAM++ köprüsü.
  * `dubbing.service.ts`, `gpt.service.ts`, `series-brain.service.ts`, `manga.service.ts`, `mcp-server.service.ts` — İnce facade giriş noktaları.
* `electron/modules/` — Alan modülleri:
  * `ai/` — `llm-client.service.ts`, `tts-client.service.ts`, `ai.types.ts` (ephemeral prompt cache, 19K LN prefix paylaşımı, stateless `input_references` ses klonlama, HTTP 400 kademeli fallback).
  * `dubbing/` — `uvr-vocal.service.ts`, `diarization.service.ts`, `translation.service.ts`, `tts-reference.service.ts`, `audio-mix.service.ts`, `dubbing-context.ts`, `dubbing.types.ts`.
  * `series-brain/` — `series-registry.ts`, `wiki.service.ts`, `ln-rag.service.ts`, `episode-context.service.ts`, `series-prompt-context.service.ts`, `series-brain.types.ts`, `series-brain.utils.ts`.
  * `manga/` — `manga-io.service.ts`, `manga-vlm.service.ts`, `manga-colorize.service.ts`, `manga.types.ts`.
  * `mcp/` — `mcp-http.ts`, `mcp.types.ts`, `tools/dubbing.tools.ts`, `tools/series-manga.tools.ts`, `tools/frame-capture.tools.ts`.

### Angular Katmanı (`src/app/features/`)
* `welcome/` — İlk kurulum sihirbazı (klasör, API anahtarı, FFmpeg kontrolü).
* `home/` — URL/yerel medya girişi ve çalışma alanı başlangıcı.
* `subtitle-editor/` — **Focus Dubbing Studio**: üst çubuk Proje Popover + Seri/Bölüm seçici + 4 adımlı stepper + canlı Maliyet/MCP rozetleri, 5 ses modlu (`Orijinal | Vokal | Arka Plan | Miks | Dublaj`) oynatıcı & dalga formu, konuşmacı Combobox'lı ve filtreli sağ dublaj paneli.
* `series-brain/` — Wiki-First evren hafızası, karakter grafiği, görsel katalog ve sürükle-bırak LN (PDF/EPUB/TXT) RAG yönetimi.
* `manga/` — VLM sahne analizi, 2-hop Wiki görsel RAG denetleyicisi ve renklendirme çalışma alanı.
* `settings/` — 4 bölümlü sol menülü ayarlar (`AI & Modeller`, `Stüdyo Akışı`, `Çeviri Kuralları`, `Genel & Sistem`).

---

## 3. Dublaj Boru Hattı ve Mimari Özellikler

### 4 Adımlı Stüdyo Akışı
1. **`1 UVR` (Vokal Ayrıştırma & Vocal Snap):** Tek model geçişinde hem `instrumental` hem mono `vocals` üretilir; ardından `snapSegmentsToVocal` ile SRT zaman kodları gerçek vokal zarfına sıkılaştırılır (`rawStart`/`rawEnd` geri alma yedeğiyle).
2. **`2 Sesler` (CAM++ & Karakter Analizi):** CAM++ ses vektörleri varsa `uvr_*_vocals.mp3` üzerinden çıkarılır; `originalText` + Wiki/LN bölüm bağlamı + seri izoleli `voiceprints.json` birleştirilir. Ref-sesli TTS modellerinde `speakingStyle` üretimi token tasarrufu için otomatik atlanır; sabit sesli modellerde 4-duygulu kalibrasyon/eşleştirme otomatik çalışır.
3. **`3 Çevir` (Bağlamlı Doğal Türkçe Çeviri):** 2 katmanlı ortak bölüm bağlamı (Wiki `Infobox Anime Episode` + TOC-atlamalı LN chapter kesici / RAG Episode-Span + `cache_control`) ve modüler `TranslationRule[]` motoruyla süre bütçeli (`maxChars`), `continuesNext` ve `[ORİJİNAL]` destekli çeviri yapılır. Kesilen replikler için sağ panelde tek tıkla **AI Kısalt** vardır.
4. **`4 Dublaj` (TTS & Miks):**
   * **TTS Referans Modları (`ttsRefMode`):** `Sabit` (`fixed`), `Satır Bazlı ≥2sn` (`per-line` + sabit fallback) ve `×3 Süreklilik` (`continuity-3ref`: Kimlik + drift korumalı önceki TR dub + satır).
   * **Cerrahi Kısmi Dublaj:** `dub-mix-manifest.json` ile grup korumalı tek segment / tek konuşmacı yenileme, post-trim `qsin` yumuşak geçişler (dip-dibe `140ms`), segment bazlı `% / dB` ses seviyesi ve `keep_orig` 0-frame MP3 koruması.

### Yerel MCP Sunucusu (`http://127.0.0.1:4891/mcp`)
Uygulama açıkken otomatik başlar (port doluysa +20 port tarar). Harici AI ajanları (Antigravity, Claude Code, Codex) **17 araç** üzerinden projeleri okuyup güncelleyebilir; her değişiklik `mcp:sync` ile açık UI'a anında yansır. Video ve `ani-cli` üzerinden doğrudan sahne karesi yakalama (`capture_video_frames`, `capture_anicli_frames`) dahildir.

---

## 4. Çalışma Alanı Veri Düzeni (`videosDirectory`)

```text
<videosDirectory>/
├── workspace.json                    # Proje listesi ve aktif durum
├── projects/<projectId>/             # SRT, UVR vokal/arka plan, TTS cache, dub-mix-manifest, llm-traces.jsonl
├── DubAI-Manga/                      # Manga cilt/bölüm klasörleri ve VLM/renklendirme çıktıları
└── .dubai-work/
    ├── usage-ledger.jsonl            # Global maliyet ve token defteri
    └── _series_brain/<seriesId>/     # series.json, Wiki JSONL, LN RAG indeksleri, seri bazlı voiceprints.json
```

---

## 5. Bilinen Sınırlar & Sıradaki Öncelikler

Detaylı aktif görev panosu Sanai proje kaydında tutulur; öne çıkan sıradaki teknik başlıklar:
- **`DUB-21` (P1):** Seri `voiceprints.json` eşleştirme havuzunu o bölümün Wiki/LN kadrosuyla daraltma + `(cameo)`/`(silent)` koruması.
- **`DUB-28` (P1):** Kısa (`<=12` krk) repliklerde TTS halüsinasyon / süre anomalisi tespiti ve otomatik kurtarma.
- **`DUB-22` (P2):** `snapSegmentsToVocal` için metin uzunluğuna bağlı minimum süre tabanı + hitap/anlam çeviri kuralı cilaları.
- **`DUB-35` / `DUB-36` / `DUB-37` (P2):** TTS inline `[duygu/efekt]` etiketleri, dinamik `speed` & `word_timings` entegrasyonu ve `<2 sn` kısa referanslı satırlarda otomatik `instructions` zorlama.
- **`DUB-04` / `DUB-05` (P2):** `electron-builder` ile dağıtım paketlemesi ve uçtan uca kararlılık/hata yönetimi kontrolü.
