import en from '../../core/i18n/en.json';
import tr from '../../core/i18n/tr.json';

export const SETTINGS_SECTION_LABELS = {
  general: 'settings.general',
  ai: 'settings.aiModels',
  studio: 'settings.studioWorkflow',
  rules: 'settings.translationRules',
  system: 'settings.systemSetup'
} as const;

export const STUDIO_TAB_LABELS = {
  uvr: 'studioSettings.tabs.uvr',
  rag: 'studioSettings.tabs.rag',
  speaker: 'studioSettings.tabs.speaker',
  translation: 'studioSettings.tabs.translation',
  dubbing: 'studioSettings.tabs.dubbing'
} as const;

export type SettingsSection = keyof typeof SETTINGS_SECTION_LABELS;
export type StudioSearchTab = keyof typeof STUDIO_TAB_LABELS;

export type SettingsSearchTarget = { id: string; fallbackId?: string } & (
  | { section: 'studio'; tab: StudioSearchTab; advanced?: boolean }
  | { section: Exclude<SettingsSection, 'studio'>; tab?: never; advanced?: never }
);

interface SearchText {
  titles: readonly string[];
  keywords?: string;
  description?: string;
}

type SettingsSearchDefinition = SettingsSearchTarget & {
  titleKey: string;
  keywords?: string;
  descriptionKey?: string;
};

export type SettingsSearchEntry = SettingsSearchDefinition & SearchText;

export const STT_SETTINGS_TARGET = { id: 'stt-settings', section: 'ai' } as const;
export const EMOTION_SETTINGS_TARGET = { id: 'emotion-engine', section: 'ai' } as const;
export const DECISION_SETTINGS_TARGET = { id: 'decision-model', section: 'ai' } as const;

const definitions: readonly SettingsSearchDefinition[] = [
  { id: 'language', section: 'general', titleKey: 'common.interfaceLanguage', keywords: 'dil Turkish English Türkçe İngilizce' },
  { id: 'presets', section: 'general', titleKey: 'settings.studioPresets', keywords: 'hazır profil fast balanced studio hızlı dengeli' },
  { id: 'media-folder', section: 'general', titleKey: 'settings.mediaProjectFolder', keywords: 'directory path working folder dizin konum klasör' },
  { id: 'gpu', section: 'general', titleKey: 'settings.gpuAccelerationCudaNvenc', keywords: 'NVIDIA ekran kartı hızlandırma' },
  { id: 'ai-provider', section: 'ai', titleKey: 'settings.aiProviderSelection', descriptionKey: 'settings.chooseOpenaiOrOpenrouterForTranslationAnd', keywords: 'AI sağlayıcı yapay zekâ' },
  { id: 'translation-provider', section: 'ai', titleKey: 'settings.translationProvider', keywords: 'LLM OpenAI OpenRouter' },
  { id: 'tts-provider', section: 'ai', titleKey: 'settings.dubbingTtsProvider', keywords: 'text to speech ses sentezi OpenAI OpenRouter' },
  { id: 'openrouter-key', section: 'ai', titleKey: 'settings.openrouterApiKeyModel', keywords: 'token anahtar kimlik doğrulama' },
  { id: 'openrouter-llm', section: 'ai', titleKey: 'settings.openrouterTranslationLlmModel', keywords: 'language model çeviri Gemini GPT Claude' },
  { id: 'task-models', section: 'ai', titleKey: 'settings.perTaskModelSelectionOptional', keywords: 'görev bazlı model embedding analyze shorten analiz kısaltma' },
  { id: 'openrouter-tts', section: 'ai', titleKey: 'settings.openrouterDubbingTtsModel', keywords: 'speech synthesis text to speech ses sentezi Fish Drama' },
  { id: 'tts-style', section: 'ai', titleKey: 'settings.ttsSpeakingStyleInstructions', keywords: 'tone emotion prompt konuşma stili ton duygu talimat' },
  { id: 'openai-key', section: 'ai', titleKey: 'settings.openaiApiKey', keywords: 'token şifre api anahtarı GPT' },
  { ...STT_SETTINGS_TARGET, titleKey: 'settings.stt.title', descriptionKey: 'settings.stt.description', keywords: 'ASR Whisper transcription transkripsiyon deşifre altyazı' },
  { id: 'stt-engine', section: 'ai', fallbackId: STT_SETTINGS_TARGET.id, titleKey: 'studioSettings.sttEngine', keywords: 'Faster Whisper OpenRouter OpenAI Whisper local yerel' },
  { id: 'stt-model', section: 'ai', fallbackId: STT_SETTINGS_TARGET.id, titleKey: 'studioSettings.sttModel', keywords: 'Faster Whisper local yerel tiny base small medium large-v3-turbo' },
  { id: 'openrouter-stt', section: 'ai', fallbackId: STT_SETTINGS_TARGET.id, titleKey: 'studioSettings.openRouterSttModel', keywords: 'transcribe audio custom model özel model' },
  { ...EMOTION_SETTINGS_TARGET, titleKey: 'studioSettings.emotionEngine', descriptionKey: 'studioSettings.chooseMultimodalAudioLlmOrLocalSer', keywords: 'openrouter audio local ser emotion2vec funasr duygu motoru' },
  { id: 'emotion-openrouter-model', section: 'ai', titleKey: 'studioSettings.openrouterEmotionModel', descriptionKey: 'studioSettings.multimodalModelWithInputAudioSupport', keywords: 'gemini flash input_audio multimodal model' },
  { ...DECISION_SETTINGS_TARGET, titleKey: 'studioSettings.decisionModel', descriptionKey: 'settings.decision.description', keywords: 'OpenRouter Gemini Clef Luna PPLX DUB-81 DUB-83 karar modeli' },

  { id: 'uvr-model', section: 'studio', tab: 'uvr', titleKey: 'studioSettings.mainUvrModel', keywords: 'audio separator BS-Roformer MDX-Net' },
  { id: 'uvr-scope', section: 'studio', tab: 'uvr', titleKey: 'studioSettings.uvrSeparationScope', keywords: 'global selective tüm bölüm seçici' },
  { id: 'karaoke', section: 'studio', tab: 'uvr', titleKey: 'studioSettings.secondPassKaraoke', keywords: 'karaoke model instrumental enstrümantal' },
  { id: 'tail-recovery', section: 'studio', tab: 'uvr', titleKey: 'studioSettings.tailRecovery', keywords: 'kuyruk kahkaha tepki laughter breath reaction faster-whisper' },
  { id: 'vocal-snap', section: 'studio', tab: 'uvr', titleKey: 'studioSettings.automaticVocalSrtAlignment', keywords: 'auto vocal snap SRT timing zamanlama hizalama' },
  { id: 'snap-duration', section: 'studio', tab: 'uvr', advanced: true, titleKey: 'studioSettings.minimumSafeDuration', keywords: 'vocal snap min safe duration minimum süre' },
  { id: 'rag-mode', section: 'studio', tab: 'rag', titleKey: 'studioSettings.contextMode', keywords: 'LN RAG light novel series brain bağlam modu' },
  { id: 'rag-budget', section: 'studio', tab: 'rag', titleKey: 'studioSettings.episodeContextBudgetTokens', keywords: 'LN RAG token budget belirteç bütçesi' },
  { id: 'rag-cache', section: 'studio', tab: 'rag', titleKey: 'studioSettings.promptCache', keywords: 'LN RAG cache_control önbellek' },
  { id: 'rag-cluster-gap', section: 'studio', tab: 'rag', advanced: true, titleKey: 'studioSettings.maximumClusterChunkGap', keywords: 'LN RAG probe cluster küme' },
  { id: 'cam-mode', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.camMode', keywords: 'CAM++ diarization konuşmacı tespiti karakter analizi' },
  { id: 'scene-frame-verification', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.sceneFrameVerification', descriptionKey: 'studioSettings.sceneFrameVerificationDescription', keywords: 'vision frame scene visual verification konuşmacı sahne kare görsel doğrulama' },
  { id: 'voiceprint', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.voiceprintScope', keywords: 'ses izi ses kimliği voice identity project series' },
  { id: 'overlap-separation', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.overlappingSpeakerSeparation', keywords: 'CAM++ MossFormer2 ClearerVoice clearvoice üst üste' },
  { id: 'overlap-ducking', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.overlapDucking', keywords: 'level attenuation çakışma bastırma seviye' },
  { id: 'emotion-analysis-mode', section: 'studio', tab: 'speaker', titleKey: 'studioSettings.audioEmotionAnalysis', descriptionKey: 'studioSettings.extractsAcousticProsodyAndOptionalEmotion', keywords: 'prosody emotion duygu prozodi akıllı off smart all' },
  { id: 'speaker-threshold', section: 'studio', tab: 'speaker', advanced: true, titleKey: 'studioSettings.similarityDistanceThreshold', keywords: 'CAM++ distance ses benzerliği eşik' },
  { id: 'translation-speed', section: 'studio', tab: 'translation', titleKey: 'studioSettings.targetSpeakingRate', keywords: 'speed characters per second CPS hız süre karakter saniye' },
  { id: 'translation-batch', section: 'studio', tab: 'translation', titleKey: 'studioSettings.translationBatchSize', keywords: 'batch batching toplu çeviri' },
  { id: 'analysis-batch', section: 'studio', tab: 'translation', titleKey: 'studioSettings.analysisBatchSize', keywords: 'batch batching toplu analiz' },
  { id: 'translation-temperature', section: 'studio', tab: 'translation', advanced: true, titleKey: 'studioSettings.translationTemperature', keywords: 'LLM creativity yaratıcılık determinism' },
  { id: 'reference-mode', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.ttsReferenceMode', keywords: 'voice cloning continuity ses klonlama referans modu' },
  { id: 'reference-scope', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.ttsReferenceScope', keywords: 'golden reference series project memory altın referans seri proje kapsam' },
  { id: 'reference-count', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.referenceClipCount', keywords: 'voice cloning ses klonlama referans sayısı' },
  { id: 'voice-consistency', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.voiceConsistencyCheckCam', keywords: 'voice stability CAM++ ses kimliği kontrolü' },
  { id: 'asr-verification', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.asrVerification', keywords: 'speech recognition transcription dublaj denetimi doğrulama' },
  { id: 'audio-judge-mode', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.audioJudgeMode', descriptionKey: 'studioSettings.audioJudgeModeDescription', keywords: 'quality audio judge decision-hybrid flash ses hakemi dublaj denetimi' },
  { id: 'tts-speed', section: 'studio', tab: 'dubbing', titleKey: 'studioSettings.maximumTtsSpeed', keywords: 'speed tempo konuşma hızı süre' },
  { id: 'llm-trace', section: 'studio', tab: 'dubbing', advanced: true, titleKey: 'studioSettings.llmTraceLoggingMode', keywords: 'trace log debug günlük kayıt' },

  { id: 'translation-rules', section: 'rules', titleKey: 'settings.translationDubbingRules', keywords: 'translation rules çeviri kuralları talimat prompt sözlük' },
  { id: 'system-dependencies', section: 'system', titleKey: 'settings.systemDependencies', keywords: 'setup kurulum paket bağımlılık python pip' },
  { id: 'ffmpeg', section: 'system', titleKey: 'settings.dependencies.ffmpeg', descriptionKey: 'settings.audioSeparationAndRendering', keywords: 'render codec video ses' },
  { id: 'uvr-dependency', section: 'system', titleKey: 'settings.uvrAudioSeparator', keywords: 'audio-separator python pip CUDA kurulum install' },
  { id: 'faster-whisper', section: 'system', titleKey: 'settings.dependencies.fasterWhisper', keywords: 'faster_whisper python pip transcription install kurulum' },
  { id: 'clearvoice', section: 'system', titleKey: 'settings.dependencies.clearVoice', keywords: 'clearervoice MossFormer2 overlap separation python pip install kurulum' },
  { id: 'local-ser', section: 'system', titleKey: 'settings.dependencies.localSer', keywords: 'funasr modelscope emotion2vec ser emotion duygu python pip install kurulum' }
];

function catalogText(catalog: Record<string, unknown>, key: string): string {
  let value: unknown = catalog;
  for (const part of key.split('.')) {
    if (!value || typeof value !== 'object') return '';
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'string' ? value : '';
}

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = definitions.map((entry) => ({
  ...entry,
  titles: [catalogText(en, entry.titleKey), catalogText(tr, entry.titleKey)],
  description: entry.descriptionKey
    ? [catalogText(en, entry.descriptionKey), catalogText(tr, entry.descriptionKey)].join(' ')
    : undefined
}));

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replaceAll('ı', 'i').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function filterSettingsSearchEntries<T extends SearchText>(entries: readonly T[], query: string): T[] {
  const phrase = normalizeSearchText(query);
  if (!phrase) return [];
  const terms = phrase.split(' ');

  const matches = entries.flatMap((entry) => {
    const titles = entry.titles.map(normalizeSearchText);
    if (titles.includes(phrase)) return [{ entry, rank: 0 }];
    if (titles.some((title) => title.startsWith(phrase))) return [{ entry, rank: 1 }];
    if (titles.some((title) => terms.every((term) => title.includes(term)))) return [{ entry, rank: 2 }];

    const text = normalizeSearchText([...titles, entry.keywords ?? '', entry.description ?? ''].join(' '));
    return terms.every((term) => text.includes(term)) ? [{ entry, rank: 3 }] : [];
  });

  return matches.sort((left, right) => left.rank - right.rank).map(({ entry }) => entry);
}
