import type { PartialStudioSettings, StudioSettings, StudioSettingsSection } from '../electron/services/config.service';

export const REFERENCE_SCOPES = ['project', 'series', 'off'] as const;
export type ReferenceScope = typeof REFERENCE_SCOPES[number];

export const STT_ENGINES = ['faster-whisper', 'openrouter', 'openai-whisper'] as const;
export const STT_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3-turbo'] as const;
export const ASR_VERIFICATION_MODES = ['off', 'smart', 'all'] as const;
export const EMOTION_ANALYSIS_MODES = ['off', 'smart', 'all'] as const;
export const EMOTION_ENGINES = ['openrouter-audio', 'local-ser'] as const;
export const AUDIO_JUDGE_MODES = ['off', 'decision-hybrid', 'decision-full-scan'] as const;
export const SCENE_FRAME_VERIFICATION_MODES = ['off', 'on-demand', 'decision-hybrid'] as const;
export const DEFAULT_OPENROUTER_DECISION_MODEL = 'google/gemini-decision-2';

export interface OpenRouterDecisionModelInfo {
  id: string;
  name: string;
  provider: string;
  supportsImage: boolean;
  supportsAudio: boolean;
  supportsVideo: boolean;
  isFree: boolean;
  pricingLabel?: string;
}

export const FALLBACK_OPENROUTER_DECISION_MODELS: readonly OpenRouterDecisionModelInfo[] = [
  { id: DEFAULT_OPENROUTER_DECISION_MODEL, name: 'Gemini Decision 2', provider: 'google', supportsImage: true, supportsAudio: true, supportsVideo: true, isFree: false, pricingLabel: '$0.10/M' },
  { id: 'cloudflare/clef-omni', name: 'Clef Omni', provider: 'cloudflare', supportsImage: true, supportsAudio: true, supportsVideo: true, isFree: false },
  { id: 'heygen/heygen-decision-1-turbo', name: 'HeyGen Decision 1 Turbo', provider: 'heygen', supportsImage: true, supportsAudio: true, supportsVideo: true, isFree: false },
  { id: 'openai/gpt-6-luna-decisions', name: 'GPT-6 Luna Decisions', provider: 'openai', supportsImage: true, supportsAudio: false, supportsVideo: false, isFree: false },
  { id: 'typesafe/jev-1.16', name: 'Jev 1.16', provider: 'typesafe', supportsImage: true, supportsAudio: false, supportsVideo: false, isFree: false },
  { id: 'cloudflare/clef-2', name: 'Clef 2', provider: 'cloudflare', supportsImage: true, supportsAudio: false, supportsVideo: false, isFree: false },
  { id: 'perplexity/pplx-decider-v1.3:free', name: 'PPLX Decider V1.3', provider: 'perplexity', supportsImage: true, supportsAudio: false, supportsVideo: false, isFree: true },
  { id: 'perplexity/pplx-decider-flash-v1.3:free', name: 'PPLX Decider Flash V1.3', provider: 'perplexity', supportsImage: true, supportsAudio: false, supportsVideo: false, isFree: true }
];

export function getOpenRouterDecisionModelProvider(id: string): string {
  return id.match(/^~?([^/]+)\//)?.[1] ?? 'other';
}

export type EmotionAnalysisMode = typeof EMOTION_ANALYSIS_MODES[number];
export type EmotionEngine = typeof EMOTION_ENGINES[number];
export type AudioJudgeMode = typeof AUDIO_JUDGE_MODES[number];
export type SceneFrameVerificationMode = typeof SCENE_FRAME_VERIFICATION_MODES[number];

export function resetStudioSection(current: StudioSettings, defaults: StudioSettings, section: StudioSettingsSection): StudioSettings {
  const next = { ...current, [section]: { ...defaults[section] } };
  if (section === 'speaker') {
    const { emotionEngine, openrouterEmotionModel } = current.diarization;
    next.diarization = { ...defaults.diarization, emotionEngine, openrouterEmotionModel };
  }
  return next;
}

export const DEFAULT_EMOTION_SETTINGS = {
  emotionAnalysisMode: 'off' as EmotionAnalysisMode,
  emotionEngine: 'openrouter-audio' as EmotionEngine,
  openrouterEmotionModel: 'google/gemini-3.8-flash'
} as const;

export const DEFAULT_STT_SETTINGS = {
  asrVerification: 'off',
  sttEngine: 'faster-whisper',
  sttModel: 'small',
  openrouterSttModel: 'openai/gpt-4o-mini-transcribe'
} as const;

export interface OpenRouterSttModelInfo {
  id: string;
  name: string;
  provider: string;
  isFree: boolean;
  pricingLabel?: string;
}

export const FALLBACK_OPENROUTER_STT_MODELS: readonly OpenRouterSttModelInfo[] = [
  { id: DEFAULT_STT_SETTINGS.openrouterSttModel, name: 'GPT-4o Mini Transcribe', provider: 'openai', isFree: false },
  { id: 'openai/gpt-4o-transcribe', name: 'GPT-4o Transcribe', provider: 'openai', isFree: false },
  { id: 'elevenlabs/scribe', name: 'ElevenLabs Scribe', provider: 'elevenlabs', isFree: false },
  { id: 'mistralai/voxtral', name: 'Mistral Voxtral', provider: 'mistralai', isFree: false },
  { id: 'openai/whisper-1', name: 'OpenAI Whisper 1', provider: 'openai', isFree: false }
];

export type StudioPresetId = 'fast' | 'balanced' | 'studio';

export const STUDIO_PRESET_IDS = ['fast', 'balanced', 'studio'] as const;

export const STUDIO_PRESET_META: Record<StudioPresetId, { icon: string; label: string; subtitle: string }> = {
  fast: { icon: '⚡', label: 'Hızlı / Taslak', subtitle: '10K RAG · CAM++ İpucu · 2 Ref' },
  balanced: { icon: '🎬', label: 'Dengeli', subtitle: '19K RAG · Tam CAM++ · 3 Ref' },
  studio: { icon: '💎', label: 'Stüdyo Maksimum', subtitle: '30K RAG · 2. Pas Karaoke · MossFormer2 · Seri Voiceprint' }
};

export const STUDIO_PRESETS: Record<StudioPresetId, PartialStudioSettings> = {
  fast: {
    uvr: { autoVocalSnap: true, mode: 'selective', karaokePass: 'off', tailRecoveryMode: 'off' },
    rag: { contextMode: 'auto', episodeTokenBudget: 10000, enablePromptCache: true },
    speaker: { camMode: 'hint-only', voiceprintScope: 'project', overlapSeparation: 'off', sceneFrameVerification: 'off' },
    diarization: { includeSpeakerReason: false },
    dubbing: {
      ttsRefScope: 'project', ttsRefMode: 'fixed', ttsRefClipCount: 2, voiceConsistencyCheck: false,
      autoForceInstructionsShortRef: true, llmTraceMode: 'summary', audioJudgeMode: 'off'
    }
  },
  balanced: {
    uvr: { autoVocalSnap: true, mode: 'selective', karaokePass: 'off', tailRecoveryMode: 'off' },
    rag: { contextMode: 'auto', episodeTokenBudget: 19000, enablePromptCache: true },
    speaker: { camMode: 'full', voiceprintScope: 'project', overlapSeparation: 'off', sceneFrameVerification: 'off' },
    diarization: { includeSpeakerReason: true },
    dubbing: {
      ttsRefScope: 'project', ttsRefMode: 'fixed', ttsRefClipCount: 3, voiceConsistencyCheck: true,
      autoForceInstructionsShortRef: true, llmTraceMode: 'full', audioJudgeMode: 'decision-hybrid'
    }
  },
  studio: {
    uvr: {
      autoVocalSnap: true, mode: 'selective', karaokePass: 'auto', tailRecoveryMode: 'off',
      karaokeModel: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt'
    },
    rag: { contextMode: 'auto', episodeTokenBudget: 30000, enablePromptCache: true },
    speaker: { camMode: 'full', voiceprintScope: 'series', overlapSeparation: 'mossformer2', sceneFrameVerification: 'decision-hybrid' },
    diarization: { includeSpeakerReason: true },
    dubbing: {
      ttsRefScope: 'series', ttsRefMode: 'continuity-3ref', ttsRefClipCount: 3, voiceConsistencyCheck: true,
      asrVerification: 'smart', autoForceInstructionsShortRef: true, llmTraceMode: 'full', audioJudgeMode: 'decision-hybrid'
    }
  }
};

export function detectStudioPreset(settings: StudioSettings): StudioPresetId | 'custom' {
  const presetIds: StudioPresetId[] = ['balanced', 'fast', 'studio'];
  for (const id of presetIds) {
    const matches = Object.entries(STUDIO_PRESETS[id]).every(([section, patch]) => {
      const current = settings[section as StudioSettingsSection] as unknown as Record<string, unknown>;
      return Object.entries(patch).every(([key, value]) => current[key] === value);
    });
    if (matches) return id;
  }
  return 'custom';
}
