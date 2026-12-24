import type { PartialStudioSettings, StudioSettings, StudioSettingsSection } from '../electron/services/config.service';

export const STT_ENGINES = ['faster-whisper', 'openrouter', 'openai-whisper'] as const;
export const STT_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3-turbo'] as const;
export const ASR_VERIFICATION_MODES = ['off', 'smart', 'all'] as const;

export const DEFAULT_STT_SETTINGS = {
  asrVerification: 'off',
  sttEngine: 'faster-whisper',
  sttModel: 'small',
  openrouterSttModel: 'openai/gpt-4o-mini-transcribe'
} as const;

export const FALLBACK_OPENROUTER_STT_MODELS = [
  DEFAULT_STT_SETTINGS.openrouterSttModel,
  'openai/gpt-4o-transcribe',
  'elevenlabs/scribe',
  'mistralai/voxtral',
  'openai/whisper-1'
] as const;

export type StudioPresetId = 'fast' | 'balanced' | 'studio';

export const STUDIO_PRESET_IDS = ['fast', 'balanced', 'studio'] as const;

export const STUDIO_PRESET_META: Record<StudioPresetId, { icon: string; label: string; subtitle: string }> = {
  fast: { icon: '⚡', label: 'Hızlı / Taslak', subtitle: '10K RAG · CAM++ İpucu · 2 Ref' },
  balanced: { icon: '🎬', label: 'Dengeli', subtitle: '19K RAG · Tam CAM++ · 3 Ref' },
  studio: { icon: '💎', label: 'Stüdyo Maksimum', subtitle: '30K RAG · 2. Pas Karaoke · MossFormer2 · Seri Voiceprint' }
};

export const STUDIO_PRESETS: Record<StudioPresetId, PartialStudioSettings> = {
  fast: {
    uvr: { autoVocalSnap: true, mode: 'selective', karaokePass: 'off' },
    rag: { contextMode: 'auto', episodeTokenBudget: 10000, enablePromptCache: true },
    speaker: { camMode: 'hint-only', voiceprintScope: 'project', overlapSeparation: 'off' },
    diarization: { includeSpeakerReason: false },
    dubbing: {
      ttsRefMode: 'fixed', ttsRefClipCount: 2, voiceConsistencyCheck: false,
      autoForceInstructionsShortRef: true, llmTraceMode: 'summary'
    }
  },
  balanced: {
    uvr: { autoVocalSnap: true, mode: 'selective', karaokePass: 'off' },
    rag: { contextMode: 'auto', episodeTokenBudget: 19000, enablePromptCache: true },
    speaker: { camMode: 'full', voiceprintScope: 'project', overlapSeparation: 'off' },
    diarization: { includeSpeakerReason: true },
    dubbing: {
      ttsRefMode: 'fixed', ttsRefClipCount: 3, voiceConsistencyCheck: true,
      autoForceInstructionsShortRef: true, llmTraceMode: 'full'
    }
  },
  studio: {
    uvr: {
      autoVocalSnap: true, mode: 'selective', karaokePass: 'on',
      karaokeModel: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt'
    },
    rag: { contextMode: 'auto', episodeTokenBudget: 30000, enablePromptCache: true },
    speaker: { camMode: 'full', voiceprintScope: 'series', overlapSeparation: 'mossformer2' },
    diarization: { includeSpeakerReason: true },
    dubbing: {
      ttsRefMode: 'continuity-3ref', ttsRefClipCount: 3, voiceConsistencyCheck: true,
      autoForceInstructionsShortRef: true, llmTraceMode: 'full'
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
