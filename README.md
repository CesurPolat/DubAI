# DubAI

**AI-powered Anime Dubbing, Manga VLM & Shared Series Brain Desktop Studio** built with **Angular 22**, **Electron 45**, **Tailwind CSS 4**, and a built-in **Streamable HTTP MCP Server**.

DubAI unifies end-to-end video dubbing, speaker diarization, zero-shot voice cloning, Wiki-first Light Novel RAG, and manga panel analysis into a single local desktop workspace designed for both hands-on studio editing and external AI agent orchestration.

---

## Core Capabilities

### 1. Focus Dubbing Studio (`1 UVR › 2 Voices › 3 Translate › 4 Dub`)
- **2-Pass Vocal / Instrumental Separation & Vocal Snap:** Separates vocals and background music via UVR (`audio-separator`) with optional **2nd-pass karaoke backing recovery** (`Mel-Band RoFormer` / `UVR MDX-Net Karaoke 2`) to return crowd/backing vocals to the instrumental track, then tightens SRT boundaries to the actual vocal waveform (`rawStart`/`rawEnd` rollback supported).
- **Hybrid Speaker Diarization, Overlap Separation & Cast-Filtered Voiceprints:** Combines `CAM++` speaker embeddings (extracted from isolated UVR vocals) with optional **`MossFormer2_SS_16K`** (`ClearerVoice-Studio`) overlapping-speaker separation (`≥0.25s`), LLM dialogue reasoning, Wiki character graphs with `(cameo)`/`(silent)` guards, and configurable `project` / `series` (Wiki episode-cast filtered) / `off` voiceprint scopes.
- **Context-Aware Natural Translation:** Modular `TranslationRule` engine (duration budget `maxChars`, natural cadence, `continuesNext` flow, optional inline audio tags, `[ORİJİNAL]` preservation for songs/non-verbals) plus one-click **AI Shorten** for clipped lines.
- **Stateless Zero-Shot Voice Cloning, Quality Gates & Multi-Strategy TTS:**
  - Live OpenRouter LLM & TTS model pickers with non-overwriting **Recommended** quick-pick chips and per-task model overrides (`translate`, `analyze`, `shorten`, `embedding`).
  - Supports stateless `input_references` voice cloning (`fish-audio/drama-3`, `fish-audio/s3-pro:free`, `qwen/qwen-audio-3.1-tts-next`, etc.) as well as preset voice catalogs (OpenAI / Gemini).
  - Three TTS reference strategies: **Fixed**, **Per-Line (`≥2.0s` + echo guard + fallback)**, and **Continuity ×3** (identity + drift-guarded previous dub + current line), paired with a local persistent **`CAM++` Voice Consistency Gate**, Early-EOS abrupt-tail retry, and unified `TTS speed × FFmpeg atempo` tempo budgeting.
  - Surgical partial dubbing (`dub-mix-manifest.json` + overlapping-neighbor remix preservation), `qsin` crossfades, per-segment volume (`% / dB`), and 5 preview/export audio modes: `Original`, `Vocal`, `Instrumental`, `Mix`, and `Dub`.

### 2. Wiki-First Series Brain & Light Novel RAG
- **Shared Universe Memory:** Stores series metadata (`series.json`), per-series **User Notes** (highest-priority prompt injection), Wiki character/episode JSONL graphs (aliases, appearance, personality, relations), visual catalogs, and hybrid LN RAG indices (PDF / EPUB / TXT) shared across Anime and Manga projects.
- **2-Layer Episode Context Blueprint:** Automatically pairs Wiki `Infobox Anime Episode` data (`adaptation`, `Plot`, `Characters`) with TOC-skipping chapter slicing and outlier-guarded RAG Episode-Span fallback—fed into both character analysis and translation with ephemeral prompt caching.

### 3. Manga Studio, Studio Presets & Bilingual UI (TR / EN)
- **Manga Studio (VLM & Colorization):** VLM-driven panel and scene analysis backed by 2-hop Wiki graph visual RAG, a dedicated RAG inspector, and character/hair color consistency locks.
- **5-Section Settings & One-Click Studio Presets:** Opens on a clean **General** landing screen with **Studio Presets** (`Fast / Draft`, `Balanced`, `Studio Max` — never overwriting selected models), workspace folder, GPU toggle, and **TR / EN interface language** powered by `@ngx-translate/core` with offline-safe static catalogs.

### 4. Built-in MCP Server, Cost Ledger & LLM Traceability
- **Local Streamable HTTP MCP Server (`http://127.0.0.1:4891/mcp`):** Exposes **17 tools** to external AI agents (Antigravity, Claude Code, Codex) with real-time `mcp:sync` UI updates—including subtitle/speaker edits, partial dubbing, Series Brain queries, and video/`ani-cli` frame capture.
- **Full Observability:** Unified `UsageLedger` (`.dubai-work/usage-ledger.jsonl`), live topbar balance/spend pill, pre-flight cost estimation popover, and per-segment LLM/RAG trace inspection (`llm-traces.jsonl`).

---

## Architecture Overview

DubAI follows a **Modular Monolith** layout: thin Electron service facades delegate to focused domain modules under `electron/modules/`, bridged via typed IPC to an Angular 22 standalone UI.

```text
+-------------------------------------------------------------------+
|  Angular 22 UI (src/app/features/)                                |
|  [welcome] [home] [subtitle-editor] [manga] [series-brain] [set.] |
+-----------------------------+-------------------------------------+
                              | Electron IPC (+ live mcp:sync)
                              v
+-------------------------------------------------------------------+
|  Electron Main & Modules (electron/services/ + electron/modules/) |
|  +------------------+  +------------------+  +------------------+ |
|  | dubbing & ai     |  | voice-catalog &  |  | series-brain &   | |
|  | (UVR, CAM++,     |  | calibration      |  | manga (Wiki/RAG, | |
|  |  trans., TTS)    |  | & usage-ledger   |  |  VLM, colorize)  | |
|  +--------+---------+  +--------+---------+  +--------+---------+ |
|           |                     |                     |           |
|  +--------+---------------------+---------------------+---------+ |
|  | mcp-server (127.0.0.1:4891/mcp — 17 tools + frame capture)   | |
|  +--------------------------------------------------------------+ |
+---------+---------------------------+-----------------------------+
          |                           |
          v                           v
+-------------------------+  +--------------------------------------+
| External Engines / APIs |  | Local Workspace (videosDirectory/)   |
| • OpenRouter (LLM/TTS)  |  | • projects/ · DubAI-Manga/           |
| • FFmpeg · yt-dlp       |  | • _series_brain/ (Wiki, LN RAG, VP)  |
| • Python (UVR · CAM++)  |  | • usage-ledger.jsonl · traces        |
+-------------------------+  +--------------------------------------+
```

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | Angular `^22.3.0` (standalone components), `@ngx-translate/core` (TR/EN i18n), RxJS `~7.8.0`, Tailwind CSS `^4.3.5`, GSAP `^3.15.1`, `@ng-icons/material-icons` |
| **Desktop / Main Process** | Electron `^45.5.0`, TypeScript `~6.0.0`, `esbuild` (CJS bundle), `electron-store` `^12.0.0` |
| **Document & Media Parsing** | `pdf-lib`, `pdfjs-dist`, `ffmpeg` / `ffprobe`, `yt-dlp` |
| **Local Audio ML (Optional)** | Python `audio-separator` (UVR + 2nd-pass karaoke), `CAM++` ONNX speaker embeddings & voice consistency gate, `clearvoice` (`MossFormer2_SS_16K` overlap separation) |
| **AI & Agent Protocols** | OpenRouter API (LLM + TTS + Embeddings), OpenAI / Gemini providers, Streamable HTTP MCP (`2025-03-26`) |

---

## Getting Started

### Prerequisites
- **Node.js** `20+` and **npm**
- **FFmpeg** (`ffmpeg` & `ffprobe` available in `PATH`)
- **yt-dlp** (optional, for URL media metadata & downloads)
- **Python 3.10+** with `audio-separator` / `torch` (optional, for local UVR vocal separation and `CAM++` speaker clustering; plus optional `clearvoice` for `MossFormer2_SS_16K` overlap separation)
- An **OpenRouter** (recommended) or OpenAI / Gemini API key configured in the app's **Settings**

### Install & Run (Development)

```bash
npm install
npm run dev
```

`npm run dev` starts the Angular dev server (`http://localhost:4200`), bundles the Electron main/preload scripts via `esbuild`, and launches the Electron studio window once ready.

### Build

```bash
# Build both Angular renderer and Electron CJS bundles
npm run build

# Or build individually
npm run build:angular
npm run build:electron
```

### Tests

```bash
npm test              # Angular
npm run test:electron # Headless Electron backend and shared utilities
```

---

## MCP Server Integration

When DubAI is running, its embedded Streamable HTTP MCP server listens on **`http://127.0.0.1:4891/mcp`** (automatically probing up to 20 ports if `4891` is busy). Every mutation made via MCP pushes a `mcp:sync` event to the open Angular UI in real time.

Example MCP client configuration:

```json
{
  "mcpServers": {
    "dubai-studio": {
      "url": "http://127.0.0.1:4891/mcp"
    }
  }
}
```

**Available Tool Groups (17 tools):**
- **Dubbing & Subtitles:** `list_projects`, `get_project_summary`, `read_subtitles`, `update_subtitles`, `list_voices`, `assign_speaker_voice`, `translate_segments`, `run_partial_dub`, `get_llm_traces`
- **Series Brain & Manga:** `list_series`, `get_series`, `create_series`, `search_series_wiki`, `search_series_rag`, `get_manga_state`
- **Visual Frame Capture:** `capture_video_frames`, `capture_anicli_frames`

---

## Repository Layout

```text
DubAI/
├── electron/
│   ├── main.ts                      # Electron entry, IPC registration, MCP startup
│   ├── preload.ts                   # Typed renderer bridge (window.API)
│   ├── services/                    # Thin service facades, config, setup, ledger, traces
│   └── modules/
│       ├── ai/                      # LLM & TTS clients (OpenRouter, OpenAI, Gemini)
│       ├── dubbing/                 # UVR, CAM++ diarization, translation, TTS refs, audio mix
│       ├── series-brain/            # Wiki graph, episode context, LN RAG, registry
│       ├── manga/                   # Manga I/O, VLM analysis, colorization
│       └── mcp/                     # Streamable HTTP handler & 17 tool definitions
├── shared/
│   └── studio-presets.ts            # Shared Studio Preset definitions & detector (Electron + Angular)
├── src/app/
│   ├── core/i18n/                   # Static TR / EN translation catalogs & offline loader
│   └── features/
│       ├── welcome/                 # First-run setup wizard (with TR/EN switcher)
│       ├── home/                    # Focus Dubbing Studio & workspace entry
│       ├── subtitle-editor/         # Dedicated subtitle editor
│       ├── series-brain/            # Wiki, series notes, visual catalog & LN RAG manager
│       ├── manga/                   # Manga VLM & colorization workspace
│       └── settings/                # 5-section settings (General, AI & Models, Studio, Rules, System)
├── PROJECT_NOTES.md                 # Detailed Turkish engineering & architecture notes
└── DESIGN_PREFERENCES.md            # Chromatic Minimalism & Studio Focus UI guide
```

---

## Additional Documentation

- [PROJECT_NOTES.md](PROJECT_NOTES.md) — Detailed architecture, pipeline internals, and engineering notes (Turkish)
- [DESIGN_PREFERENCES.md](DESIGN_PREFERENCES.md) — UI design language, typography, and motion guidelines
