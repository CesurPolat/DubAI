import type {
  LlmTaskKey,
  OpenRouterTaskModels,
  PartialStudioSettings,
  StudioDubbingSettings,
  StudioRagSettings,
  StudioSettings,
  StudioSettingsSection,
  StudioSpeakerSettings,
  StudioTranslationSettings,
  StudioUvrSettings,
  UvrKaraokeModel,
  UvrKaraokePassMode,
  UvrTailRecoveryMode,
  UiLanguage
} from '../../../../electron/services/config.service';

export type {
  LlmTaskKey,
  OpenRouterTaskModels,
  PartialStudioSettings,
  StudioDubbingSettings,
  StudioRagSettings,
  StudioSettings,
  StudioSettingsSection,
  StudioSpeakerSettings,
  StudioTranslationSettings,
  StudioUvrSettings,
  UvrKaraokeModel,
  UvrKaraokePassMode,
  UvrTailRecoveryMode,
  UiLanguage
};

export type SegmentStatus = 'draft' | 'translated' | 'dubbed';

export type AudioMixMode = 'original' | 'vocal' | 'instrumental' | 'mix' | 'dubbed';

export type SubtitleOverlayMode = 'both' | 'translated' | 'original' | 'off';

export type InspectorTab = 'segments' | 'vectors' | 'media';

export interface VoiceVectorPoint {
  segmentId: string;
  clusterId: string;
  x: number;
  y: number;
  pitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  centroidSim: number;
  nearest: Array<{ id: string; sim: number }>;
  matchedSpeaker: string | null;
}

export interface VoiceVectorCluster {
  clusterId: string;
  count: number;
  x: number;
  y: number;
  medianPitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  similarities: Record<string, number>;
  matchedSpeaker: string | null;
  matchedVoice: string | null;
  matchScore: number | null;
  centroid?: number[];
}

export interface VoiceVectorMapResult {
  points: VoiceVectorPoint[];
  clusters: VoiceVectorCluster[];
  totalSegments: number;
  embeddedSegments: number;
  cached: boolean;
}

export interface EmbeddedSubtitleTrack {
  streamIndex: number;
  codec: string;
  language: string;
  title: string;
  isTextBased: boolean;
}

export interface MediaProbeResult {
  filePath: string;
  fileName: string;
  fileSize: number;
  duration: number;
  resolution: string;
  videoCodec: string;
  audioCodec: string;
  hasVideo: boolean;
  hasAudio: boolean;
  subtitleTracks: EmbeddedSubtitleTrack[];
}

export interface PipelineProgressEvent {
  stage: string;
  label: string;
  progress: number;
  paused?: boolean;
}

export interface DubFitInfo {
  needsReview?: boolean;
  reviewReason?: string;
  /** Seconds from the start of the fitted audio clip. */
  wordTimings?: Array<{ word: string; start: number; end: number }>;
  status: 'fit' | 'sped' | 'clipped';
  tempo: number;
  trimmedSec?: number;
  snappedStartDelta?: number;
  snappedEndDelta?: number;
}

export interface SubtitleSegment {
  id: string;
  start: number; // seconds
  end: number;   // seconds
  rawStart?: number;
  rawEnd?: number;
  speaker: string;
  originalText: string;
  translatedText: string;
  voice: string;
  speakingStyle?: string;
  speakerReason?: string;
  prosodyHint?: string;
  audioEmotion?: string;
  forceInstructions?: boolean;
  volume?: number; // 0.15..1.50 (1.0 = 100% / 0 dB)
  dubFit?: DubFitInfo;
  status: SegmentStatus;
}

export interface MediaAsset {
  id: string;
  title: string;
  sourceType: 'url' | 'local' | 'demo';
  sourcePathOrUrl: string;
  localFilePath?: string;
  previewUrl?: string;
  objectUrl?: string;
  dubTrackPath?: string;
  dubTrackUrl?: string;
  instrumentalPath?: string;
  instrumentalUrl?: string;
  backingVocalPath?: string;
  cleanBackgroundPath?: string;
  vocalPath?: string;
  vocalUrl?: string;
  thumbnailUrl?: string;
  duration: number; // seconds
  resolution?: string;
  videoCodec?: string;
  audioCodec?: string;
  uploader?: string;
  formatLabel?: string;
  fileSizeBytes?: number;
  subtitleTracks?: EmbeddedSubtitleTrack[];
  activeSubtitleTrackIndex?: number | null;
  addedAt: string;
}

export interface TrackState {
  id: 'video' | 'originalAudio' | 'dubAudio' | 'subtitles';
  label: string;
  code: string;
  muted: boolean;
  solo: boolean;
  locked: boolean;
}

export interface StudioProject {
  id: string;
  name: string;
  sourceLang: string;
  targetLang: string;
  seriesId?: string;
  episodeKey?: string;
  updatedAt: string;
  mediaAssets: MediaAsset[];
  activeMediaId: string | null;
  segments: SubtitleSegment[];
  appliedPipelineOutput?: { runId: string; revision: number };
}

export interface PipelineJobState {
  projectId?: string;
  running: boolean;
  label: string;
  progress: number; // 0 - 100
  paused?: boolean;
}

export type AiProvider = 'openai' | 'openrouter';

export type { OpenRouterDecisionModelInfo, OpenRouterSttModelInfo } from '../../../../shared/studio-presets';

export interface OpenRouterTtsModelInfo {
  id: string;
  name: string;
  description?: string;
  supportedVoices: string[];
  supportsAudioReference: boolean;
  maxAudioReferences: number;
  isFree: boolean;
}

export interface OpenRouterLlmModelInfo {
  supportsAudioInput?: boolean;
  id: string;
  name: string;
  provider: string;
  contextLength: number;
  promptPricePerM: number | null;
  isFree: boolean;
}

export interface SystemStatusSummary {
  ffmpegInstalled: boolean;
  uvrInstalled: boolean;
  uvrCudaReady: boolean;
  fasterWhisperReady: boolean;
  clearVoiceReady: boolean;
  serReady: boolean;
  gpuName: string;
  systemStatusChecked: boolean;
}

export interface AppConfigSummary extends Omit<SystemStatusSummary, 'systemStatusChecked'> {
  uiLanguage: UiLanguage;
  videosDirectory: string;
  aiProvider: AiProvider;
  ttsProvider: AiProvider;
  hasGptToken: boolean;
  maskedGptToken: string;
  hasOpenRouterToken: boolean;
  maskedOpenRouterToken: string;
  openRouterModel: string;
  openRouterTaskModels?: OpenRouterTaskModels;
  openRouterTtsModel: string;
  openRouterTtsVoice: string;
  openRouterTtsInstructions: string;
  uvrModel: string;
  useGpu: boolean;
  systemStatusChecked?: boolean;
  studioSettings?: StudioSettings;
}

export const UVR_MODELS = [
  { id: 'UVR-MDX-NET-Inst_HQ_3.onnx', label: 'MDX-Net Inst HQ 3' },
  { id: 'UVR_MDXNET_KARA_2.onnx', label: 'MDX-Net Karaoke 2' },
  { id: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt', label: 'BS-Roformer' }
];

export const OPENROUTER_MODELS = [
  { id: 'openai/gpt-4o-mini', label: 'OpenAI GPT-4o Mini (Hızlı & Ekonomik)' },
  { id: 'google/gemini-2.5-flash', label: 'Google Gemini 2.5 Flash' },
  { id: 'anthropic/claude-3.5-haiku', label: 'Anthropic Claude 3.5 Haiku' },
  { id: 'deepseek/deepseek-chat-v3-0324', label: 'DeepSeek V3' },
  { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Meta Llama 3.3 70B' }
];

export const OPENROUTER_TTS_MODELS = [
  { id: 'google/gemini-3.8-flash-lite-tts', label: 'Google Gemini 3.8 Flash Lite TTS', defaultVoice: 'Zephyr', supportsAudioReference: false, isFree: false },
  { id: 'fish-audio/s3-pro:free', label: 'Fish Audio S3 Pro (Ücretsiz)', defaultVoice: '', supportsAudioReference: true, isFree: true },
  { id: 'fish-audio/drama-3', label: 'Fish Audio Drama 3 (Dublaj)', defaultVoice: '', supportsAudioReference: true, isFree: false },
  { id: 'qwen/qwen-audio-3.1-tts-next', label: 'Qwen Audio 3.1 TTS Next', defaultVoice: '', supportsAudioReference: true, isFree: false },
  { id: 'fish-audio/s2.1-pro-free:free', label: 'Fish Audio S2.1 Pro (Ücretsiz)', defaultVoice: '', supportsAudioReference: true, isFree: true },
  { id: 'openai/gpt-4o-mini-tts-2025-12-15', label: 'OpenAI GPT-4o Mini TTS', defaultVoice: 'nova', supportsAudioReference: false, isFree: false }
];

export interface SelectedMediaFile {
  path: string;
  name: string;
  size: number;
  ext: string;
}

export interface AiVoiceOption {
  id: string;
  label: string;
  gender: 'female' | 'male';
  provider: 'openai' | 'gemini';
}

export const AI_VOICES: AiVoiceOption[] = [
  // OpenAI (13 voices: gpt-4o-mini-tts + tts-1 fallback)
  { id: 'nova', label: 'Nova / Kore (Doğal Kadın)', gender: 'female', provider: 'openai' },
  { id: 'shimmer', label: 'Shimmer / Aoede (Genç / Enerjik Kadın)', gender: 'female', provider: 'openai' },
  { id: 'alloy', label: 'Alloy / Zephyr (Sakin Kadın / Nötr)', gender: 'female', provider: 'openai' },
  { id: 'coral', label: 'Coral / Callirrhoe (Sıcak / Samimi Kadın)', gender: 'female', provider: 'openai' },
  { id: 'sage', label: 'Sage / Gacrux (Olgun / Bilge Kadın)', gender: 'female', provider: 'openai' },
  { id: 'marin', label: 'Marin / Leda (Net / Genç Kadın)', gender: 'female', provider: 'openai' },
  { id: 'ballad', label: 'Ballad / Despina (Duygusal / Yumuşak Kadın)', gender: 'female', provider: 'openai' },
  { id: 'echo', label: 'Echo / Fenrir (Sıcak Erkek)', gender: 'male', provider: 'openai' },
  { id: 'onyx', label: 'Onyx / Charon (Derin / Otoriter Erkek)', gender: 'male', provider: 'openai' },
  { id: 'fable', label: 'Fable / Puck (Genç / Anlatıcı Erkek)', gender: 'male', provider: 'openai' },
  { id: 'ash', label: 'Ash / Orus (Sert / Karakterli Erkek)', gender: 'male', provider: 'openai' },
  { id: 'verse', label: 'Verse / Achird (Dinamik / Genç Erkek)', gender: 'male', provider: 'openai' },
  { id: 'cedar', label: 'Cedar / Enceladus (Tok / Doğal Erkek)', gender: 'male', provider: 'openai' },
  // Gemini TTS direct voices (30 voices)
  { id: 'Kore', label: 'Gemini • Kore (Kararlı Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Aoede', label: 'Gemini • Aoede (Genç / Akıcı Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Zephyr', label: 'Gemini • Zephyr (Parlak / Neşeli Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Leda', label: 'Gemini • Leda (Genç / Canlı Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Callirrhoe', label: 'Gemini • Callirrhoe (Rahat / Sıcak Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Autonoe', label: 'Gemini • Autonoe (Aydınlık / Net Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Despina', label: 'Gemini • Despina (Yumuşak / Pürüzsüz Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Erinome', label: 'Gemini • Erinome (Berrak / Anlatıcı Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Laomedeia', label: 'Gemini • Laomedeia (Enerjik / Hareketli Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Achernar', label: 'Gemini • Achernar (Nazik / Sakin Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Gacrux', label: 'Gemini • Gacrux (Olgun / Ağırbaşlı Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Pulcherrima', label: 'Gemini • Pulcherrima (İddialı / Vurgulu Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Vindemiatrix', label: 'Gemini • Vindemiatrix (Şefkatli / Olgun Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Sulafat', label: 'Gemini • Sulafat (Sıcak / Dostane Kadın)', gender: 'female', provider: 'gemini' },
  { id: 'Charon', label: 'Gemini • Charon (Derin / Bilgilendirici Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Fenrir', label: 'Gemini • Fenrir (Dinamik / Heyecanlı Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Puck', label: 'Gemini • Puck (Genç / Neşeli Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Orus', label: 'Gemini • Orus (Sert / Kararlı Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Enceladus', label: 'Gemini • Enceladus (Nefesli / Tok Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Iapetus', label: 'Gemini • Iapetus (Net / Doğal Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Umbriel', label: 'Gemini • Umbriel (Rahat / Sakin Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Algieba', label: 'Gemini • Algieba (Pürüzsüz / Sıcak Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Algenib', label: 'Gemini • Algenib (Çatallı / Karakterli Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Rasalgethi', label: 'Gemini • Rasalgethi (Ciddi / Anlatıcı Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Alnilam', label: 'Gemini • Alnilam (Güçlü / Otoriter Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Schedar', label: 'Gemini • Schedar (Dengeli / Düz Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Achird', label: 'Gemini • Achird (Samimi / Genç Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Zubenelgenubi', label: 'Gemini • Zubenelgenubi (Gündelik / Doğal Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Sadachbia', label: 'Gemini • Sadachbia (Canlı / Hızlı Erkek)', gender: 'male', provider: 'gemini' },
  { id: 'Sadaltager', label: 'Gemini • Sadaltager (Bilge / Olgun Erkek)', gender: 'male', provider: 'gemini' }
];

export const LANGUAGE_OPTIONS = [
  { code: 'en', label: 'İngilizce (EN)' },
  { code: 'tr', label: 'Türkçe (TR)' },
  { code: 'de', label: 'Almanca (DE)' },
  { code: 'es', label: 'İspanyolca (ES)' },
  { code: 'fr', label: 'Fransızca (FR)' },
  { code: 'ja', label: 'Japonca (JA)' }
];

export const KEEP_ORIGINAL_MARKER = '[ORİJİNAL]';

export function isKeepOriginalText(text: string | undefined | null): boolean {
  if (!text) return false;
  return /^\[(orijinal|orİjİnal|original|skip|ses_koru)\]$/i.test(text.trim());
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe % 1) * 100);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function formatShortTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}
