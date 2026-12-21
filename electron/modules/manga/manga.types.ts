import { execFile } from 'child_process';
import { promisify } from 'util';
import type { MangaProvider } from '../../services/config.service';
import type { WikiGraphHopTrace } from '../../services/series-brain.service';

export const execFilePromise = promisify(execFile);

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

export const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
};

export interface SelectedMangaImage {
  path: string;
  name: string;
  size: number;
  ext: string;
}

export interface MangaCharacterPromptRef {
  name: string;
  hairColor?: string;
  eyeColor?: string;
  outfitColor?: string;
  skinTone?: string;
  notes?: string;
  referenceImagePath?: string;
}

export interface MangaRevisionPinRef {
  index: number;
  xPct: number;
  yPct: number;
  region: string;
  note: string;
}

export interface MangaColorizeRequest {
  chapterId: string;
  pageId: string;
  sourcePath: string;
  provider: MangaProvider;
  openRouterModel?: string;
  localEndpoint?: string;
  localScriptPath?: string;
  styleName: string;
  stylePrompt: string;
  customPrompt?: string;
  customPromptRefPath?: string;
  preserveSpeechBubbles: boolean;
  preserveLineArt: boolean;
  characters?: MangaCharacterPromptRef[];
  previousColorizedPath?: string;
  currentColorizedRefPath?: string;
  baseMode?: 'original' | 'active-version' | 'hybrid';
  baseVersionPath?: string;
  extraVersionRefPaths?: Array<{ label: string; path: string }>;
  revisionPins?: MangaRevisionPinRef[];
  inputMaxEdge?: number;
  seriesId?: string;
  volumeTag?: string;
  seriesContextPrompt?: string;
  seriesSceneRefPaths?: Array<{ label: string; path: string }>;
}

export interface MangaUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  isEstimated?: boolean;
}

export interface OpenRouterCreditsSummary {
  ok: boolean;
  totalCredits: number;
  totalUsage: number;
  remainingCredits: number;
  keyLimit: number | null;
  keyLimitRemaining: number | null;
  keyUsageDaily: number;
  keyUsageMonthly: number;
  error?: string;
}

export interface MangaRagDebugTrace {
  pageId: string;
  timestamp: number;
  seriesName?: string;
  vlmModel?: string;
  vlmError?: string;
  detectedScene?: {
    characters: string[];
    relationClues?: string[];
    location: string;
    visualKeywords: string[];
    summary: string;
  } | null;
  wikiGraphHops?: WikiGraphHopTrace[];
  sentCharacterRefs: Array<{
    name: string;
    hairColor?: string;
    eyeColor?: string;
    outfitColor?: string;
    referenceImagePath?: string;
  }>;
  sentSceneRefs: Array<{ label: string; path: string }>;
  matchedLocations: Array<{
    name: string;
    visualAtmosphere: string;
    paletteNotes?: string;
  }>;
  ragPassages: Array<{
    docTitle: string;
    volumeTag?: string;
    text: string;
  }>;
  finalPrompt: string;
}

export interface MangaColorizeResult {
  outputPath: string;
  providerUsed: MangaProvider;
  modelUsed: string;
  usage: MangaUsageMetrics;
  ragTrace?: MangaRagDebugTrace;
}

export interface MangaExportPageItem {
  fileName: string;
  sourcePath: string;
}

export interface MangaLocalCheckResult {
  ok: boolean;
  mode: 'http' | 'python' | 'none';
  message: string;
}

export interface MangaProgressEvent {
  pageId: string;
  stage: string;
  label: string;
  progress: number;
  ragTrace?: MangaRagDebugTrace;
}
