export type MangaProvider = 'openrouter' | 'openai' | 'local';

export type MangaPageStatus = 'pending' | 'processing' | 'done' | 'already-colored' | 'error';

export type MangaViewMode = 'split' | 'colorized' | 'original' | 'side-by-side';

export type MangaInspectorTab = 'adjust' | 'style' | 'rag' | 'engine';

export interface MangaStylePreset {
  id: string;
  name: string;
  subtitle: string;
  swatches: [string, string, string];
  prompt: string;
}

export interface MangaCharacterPalette {
  id: string;
  name: string;
  hairColor: string;
  hairHex: string;
  eyeColor: string;
  eyeHex: string;
  outfitColor: string;
  outfitHex: string;
  skinTone: string;
  notes: string;
  referenceImagePath?: string;
  referenceImageUrl?: string;
  enabled: boolean;
}

export interface MangaUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  isEstimated?: boolean;
}

export interface MangaChapterUsageStats {
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface MangaRevisionPin {
  id: string;
  xPct: number; // 0 - 100
  yPct: number; // 0 - 100
  note: string;
}

export type MangaRevisionBaseMode = 'original' | 'active-version' | 'hybrid';

export interface MangaPageVersion {
  id: string;
  versionNumber: number;
  outputPath: string;
  outputUrl: string;
  createdAt: string;
  styleName: string;
  modelUsed: string;
  usage?: MangaUsageMetrics;
  baseMode: MangaRevisionBaseMode;
  parentVersionId?: string;
  pinsSnapshot?: MangaRevisionPin[];
  customPromptSnapshot?: string;
}

export interface MangaPageItem {
  id: string;
  fileName: string;
  sourcePath: string;
  originalUrl: string;
  colorizedPath?: string;
  colorizedUrl?: string;
  versions?: MangaPageVersion[];
  activeVersionId?: string;
  revisionBaseMode?: MangaRevisionBaseMode;
  extraRefVersionIds?: string[];
  status: MangaPageStatus;
  errorMessage?: string;
  lastStyleName?: string;
  lastModelUsed?: string;
  lastUsage?: MangaUsageMetrics;
  revisionPins?: MangaRevisionPin[];
  useCurrentColorizedAsFixRef?: boolean;
  updatedAt: string;
}

export interface MangaColorizeSettings {
  provider: MangaProvider;
  openRouterModel: string;
  localEndpoint: string;
  localScriptPath: string;
  styleId: string;
  customPrompt: string;
  customPromptRefPath?: string;
  customPromptRefUrl?: string;
  preserveSpeechBubbles: boolean;
  preserveLineArt: boolean;
  usePreviousPageAsRef: boolean;
  inputMaxEdge: number; // 0 = original (no downscale), otherwise max long edge in px before sending to API
}

export interface MangaChapterProject {
  id: string;
  name: string;
  seriesId?: string;
  updatedAt: string;
  pages: MangaPageItem[];
  activePageId: string | null;
  characters: MangaCharacterPalette[];
  settings: MangaColorizeSettings;
  usageStats: MangaChapterUsageStats;
}

export interface MangaBatchState {
  running: boolean;
  paused: boolean;
  currentIndex: number;
  total: number;
  currentPageName: string;
  label: string;
  progress: number;
}

export const MANGA_STYLE_PRESETS: MangaStylePreset[] = [
  {
    id: 'none',
    name: 'Stil Yok (Doğal)',
    subtitle: 'Ek stil dayatmaz, orijinal çizime sadık renklendirir',
    swatches: ['#e2e8f0', '#94a3b8', '#475569'],
    prompt: ''
  },
  {
    id: 'anime-cel',
    name: 'Anime Cel-Shaded',
    subtitle: 'Canlı gölgelendirme, temiz anime parlaklığı',
    swatches: ['#38bdf8', '#f472b6', '#facc15'],
    prompt:
      'High-budget modern Japanese anime cel-shading with crisp shadow boundaries, vibrant highlights, subtle rim lighting, and rich atmospheric backgrounds.'
  },
  {
    id: 'webtoon',
    name: 'Webtoon / Manhwa',
    subtitle: 'Yumuşak gradyanlar, parlak ışık efektleri',
    swatches: ['#a78bfa', '#60a5fa', '#fb7185'],
    prompt:
      'Polished Korean webtoon / manhwa digital painting style with smooth airbrushed gradients, glowing ambient lighting, soft skin tones, and luminous effects.'
  },
  {
    id: 'watercolor',
    name: 'Suluboya / Pastel',
    subtitle: 'El boyaması geleneksel Japon illüstrasyonu',
    swatches: ['#fbbf24', '#34d399', '#f9a8d4'],
    prompt:
      'Delicate hand-painted Japanese watercolor manga illustration with soft pigment washes, warm pastel tones, organic paper texture, and gentle color bleeding.'
  },
  {
    id: 'cinematic',
    name: 'Sinematik Seinen',
    subtitle: 'Dramatik ışık-gölge, derin film tonları',
    swatches: ['#0ea5e9', '#f97316', '#1e293b'],
    prompt:
      'Cinematic dark seinen anime color grading with dramatic chiaroscuro lighting, moody deep shadows, realistic material textures, and filmic color harmony.'
  },
  {
    id: 'vivid-shonen',
    name: 'Canlı Shonen',
    subtitle: 'Yüksek kontrast, dinamik aksiyon enerjisi',
    swatches: ['#ef4444', '#f59e0b', '#3b82f6'],
    prompt:
      'Bold official Shonen Jump colored edition look with high-contrast saturated colors, energetic impact highlights, crisp lighting, and punchy action palettes.'
  },
  {
    id: 'retro-90s',
    name: "90'lar Retro Anime",
    subtitle: 'Sıcak nostaljik cel boyama dokusu',
    swatches: ['#f43f5e', '#14b8a6', '#fde047'],
    prompt:
      'Classic 1990s hand-painted anime cel aesthetic with warm vintage palette, subtle halation glow, slightly muted nostalgic tones, and authentic retro atmosphere.'
  }
];

export const MANGA_OPENROUTER_MODELS = [
  {
    id: 'google/gemini-3.1-flash-lite-image',
    label: 'Google: Nano Banana 2 Lite (Gemini 3.1 Flash Lite Image — Önerilen)'
  },
  {
    id: 'google/gemini-3.1-flash-image',
    label: 'Google: Nano Banana 2 (Gemini 3.1 Flash Image)'
  },
  {
    id: 'google/gemini-nano-banana-2.1',
    label: 'Google: Nano Banana 2.1 (En Yeni)'
  },
  {
    id: 'google/gemini-3-pro-image',
    label: 'Google: Nano Banana Pro (Gemini 3 Pro Image)'
  },
  {
    id: 'google/gemini-2.5-flash-image',
    label: 'Google: Nano Banana (Gemini 2.5 Flash Image)'
  },
  {
    id: 'openai/gpt-image-2',
    label: 'OpenAI: GPT Image 2'
  },
  {
    id: 'openai/gpt-image-1',
    label: 'OpenAI: GPT Image 1'
  },
  {
    id: 'bytedance-seed/seedream-5-5',
    label: 'ByteDance Seed: Seedream 5.5'
  },
  {
    id: 'black-forest-labs/flux-3-image',
    label: 'Black Forest Labs: FLUX 3 Image'
  }
];

export const RETIRED_MANGA_MODEL_MAP: Record<string, string> = {
  'google/gemini-2.5-flash-image-preview': 'google/gemini-3.1-flash-lite-image'
};

export const MANGA_INPUT_MAX_EDGE_OPTIONS: Array<{
  value: number;
  label: string;
  desc: string;
}> = [
  { value: 1024, label: '1024', desc: 'En düşük input token (~1K)' },
  { value: 1280, label: '1280', desc: 'Çıktı boyutu (~1K — Önerilen)' },
  { value: 1536, label: '1536', desc: 'Dengeli (Metin & çizgi net)' },
  { value: 2048, label: '2048', desc: 'Yüksek detay (2K)' },
  { value: 0, label: 'Orijinal', desc: 'Küçültme yok (tam çözünürlük)' }
];

export function createDefaultMangaSettings(): MangaColorizeSettings {
  return {
    provider: 'openrouter',
    openRouterModel: 'google/gemini-3.1-flash-lite-image',
    localEndpoint: 'http://127.0.0.1:7860',
    localScriptPath: '',
    styleId: 'anime-cel',
    customPrompt: '',
    preserveSpeechBubbles: true,
    preserveLineArt: true,
    usePreviousPageAsRef: true,
    inputMaxEdge: 1280
  };
}
