import Store from 'electron-store';
import {
    ASR_VERIFICATION_MODES,
    AUDIO_JUDGE_MODES,
    DEFAULT_EMOTION_SETTINGS,
    DEFAULT_OPENROUTER_DECISION_MODEL,
    DEFAULT_STT_SETTINGS,
    EMOTION_ANALYSIS_MODES,
    EMOTION_ENGINES,
    REFERENCE_SCOPES,
    resetStudioSection,
    SCENE_FRAME_VERIFICATION_MODES,
    STT_ENGINES,
    STT_MODELS,
    type AudioJudgeMode,
    type EmotionAnalysisMode,
    type EmotionEngine,
    type ReferenceScope,
    type SceneFrameVerificationMode
} from '../../shared/studio-presets';
import type { AsrVerificationMode, SttEngine, SttModelSize } from '../modules/dubbing/stt.service';

export { STUDIO_PRESETS, detectStudioPreset, type StudioPresetId } from '../../shared/studio-presets';

// Configuration keys interface for type safety
export type AiProvider = 'openai' | 'openrouter';
export const DEFAULT_OPENROUTER_MODEL = 'openai/gpt-5.6-luna';
export type MangaProvider = 'openrouter' | 'openai' | 'local';
export type LlmTaskKey = 'translate' | 'analyze' | 'shorten' | 'embedding';

export interface OpenRouterTaskModels {
    translate?: string;
    analyze?: string;
    shorten?: string;
    embedding?: string;
}

export interface TranslationRule {
    id: string;
    title: string;
    description: string;
    promptText: string;
    enabled: boolean;
    builtIn: boolean;
}

// Recognize saved copies of the previous defaults while keeping user-edited prompts.
const previousDefaultPrompts = new Map([
    ['tr-natural-dub',
        `Adapt every line the way a real Turkish native actor in a professional studio dubbing booth would actually say it in that exact situation and emotion — NEVER word-for-word "translate-ese"! ` +
        `Rewrite the underlying meaning in natural Turkish rather than mirroring English grammar/modals (like "won't have to", "be going to", "make sure to"). ` +
        `Prefer natural "-emem/-amam" over stiff "-meyeceğim" in emotional/protective lines; match intimacy ("Özür dilerim" vs "Affedersiniz", consistent "sen/siz"); use natural Turkish idioms ("Geçti, geçti", "Helal sana!", "Çeneni kapa!", "Hıncını benden çıkarma!", "Ben geldim!", "Yok artık!", "Boş ver", "Hay Allah"); keep recurring world/fantasy terms strictly consistent; ignore inline fansub/editor comments inside {braces}.`],
    ['duration-budget',
        `STRICT DUBBING LENGTH BUDGET: Each item includes a target "maxChars" derived from its real spoken duration (~13.5 Turkish chars/sec). ` +
        `NEVER exceed "maxChars" by more than ~10% on tight lines (< 2.8s). Drop redundant pronouns ("ben/sen/biz/o" when already in the verb suffix) and filler words, and choose punchy, concise spoken Turkish phrases so the voice actor NEVER rushes or gets clipped at the end.`],
    ['honorifics-strip',
        `VOCATIVES & HONORIFICS: NEVER keep Japanese suffixes (-chan, -kun, -san, -sama) in Turkish dubbing (e.g. "Rudy-chan" -> "Rudy"). "Dear!" / "Honey!" -> "Canım!" / "Hayatım!" (NEVER adjective-only "Sevgili!"). For maids/servants, translate "Master / Young Master" as "Efendim / Genç Efendi" (NOT "Usta", which is for martial/magic masters).`],
    ['keep-nonverbal',
        `KEEP ORIGINAL AUDIO (NON-VERBAL, SONGS & PREVIEWS): Return literally "[ORİJİNAL]" as translatedText in ALL of these cases: ` +
        `(a) PURELY short non-verbal vocalizations, grunts, gasps, sighs, laughs ("Huh?", "Eh?", "Uh...", "Hmm", "Hmph!", "Tch", "Ugh", "Agh", "Whoa", "Haha", "Hehe", "[sighs]", "(gasps)", "..."). ` +
        `(b) SONG LYRICS — Opening (OP), Ending (ED), insert songs, or speaker "OP"/"ED". NEVER translate song lyrics! ` +
        `(c) NEXT-EPISODE PREVIEW / META MARKERS ("Preview", "Next time", "ED START", "OP START"). ` +
        `Do NOT use "[ORİJİNAL]" for meaningful dialogue words like "No!", "Wait!", "Why?", "What?!", "Stop!", "Hey!".`]
]);

export const DEFAULT_TRANSLATION_RULES: TranslationRule[] = [
    {
        id: 'tr-natural-dub',
        title: 'Doğal Türkçe Dublaj Adaptasyonu',
        description: 'Çeviri kokan kalıplar yerine gerçek oyuncu ağzıyla doğal Türkçe, deyimler ve sen/siz tutarlılığı.',
        enabled: true,
        builtIn: true,
        promptText:
            previousDefaultPrompts.get('tr-natural-dub') +
            ` Keep comma-separated vocatives (e.g. "..., Eris?!") as second-person direct address ("sen/sana" where explicit). Keep "Eris" as the person being addressed and never turn it into a third-person reference such as "Eris'e".`
    },
    {
        id: 'duration-budget',
        title: 'Süre Bütçesine Göre Sıkı Çeviri (maxChars)',
        description: 'Kısa sürelerde gereksiz kelime/zamirleri atarak Türkçe metni maxChars hedefine sığdırır, kesilmeyi önler.',
        enabled: true,
        builtIn: true,
        promptText:
            `STRICT DUBBING LENGTH BUDGET: Each item includes a target "maxChars" derived from its real spoken duration (~13.5 Turkish chars/sec). ` +
            `When durationSec >= 2.0, preserve the verbs and full meaning. Choose natural phrasing that fits "maxChars". ` +
            `Only compress tight lines (durationSec < 2.0): stay within about 10% of "maxChars" by dropping redundant pronouns and filler words and choosing shorter spoken phrases.`
    },
    {
        id: 'prosody-pauses',
        title: 'Ritim, Duraklama & Kekeleme (...)',
        description: 'Kekelemeleri Türkçeye uyarlar; yavaş/tereddütlü veya uzun süreli kısa repliklerde TTS için "..." duraklamaları ekler.',
        enabled: true,
        builtIn: true,
        promptText:
            `PROSODY, PAUSES & STUTTERS FOR TTS: Adapt stutters onto the Turkish word ("A-A beast-person!" -> "B-Bir hayvan-insan!", NEVER "A-A bir..."). For interrupted English words ("more than I can mana—"), infer the full intended word before adapting. ` +
            `When a line is hesitant, stuttering, trailing off, OR has very few words stretched over a long durationSec (slow/spaced delivery), insert natural "..." pause markers (e.g. "B-Ben... şey... gerçekten bilmiyorum...") so TTS paces the line slowly with natural breaths instead of rushing it.`
    },
    {
        id: 'keep-nonverbal',
        title: 'Sözsüz Sesler & Şarkıları [ORİJİNAL] Bırak',
        description: 'OP/ED şarkı sözlerini, sözsüz sesleri, bölüm önizlemelerini ve çevrilmemiş kurmaca/fantastik dildeki replikleri orijinal seste bırakır.',
        enabled: true,
        builtIn: true,
        promptText:
            previousDefaultPrompts.get('keep-nonverbal') +
            ` (d) UNTRANSLATED FANTASY / FICTIONAL / FOREIGN LANGUAGES — Unintelligible in-world fantasy/constructed languages or intentionally untranslated foreign utterances (e.g. Demon/Beast/new-world speech left untranslated in source subtitles). Return "[ORİJİNAL]" instead of copying gibberish or letting TTS mispronounce them.`
    },
    {
        id: 'keep-long-shouts',
        title: 'Uzun İsim & Çığlıkları [ORİJİNAL] Bırak',
        description: '2+ sn süren tek kelimelik isim veya çığlık bağırmalarını ("Eriiiiiis!", "Rudy!") orijinal oyuncunun sesiyle bırakır.',
        enabled: true,
        builtIn: true,
        promptText:
            `LONG DRAWN-OUT NAME CALLS & SCREAMS: If a line consists ONLY of a character's name or a single drawn-out scream/exclamation (1-2 words, e.g. "Eris!", "Rudy!", "Paul!", "Gaaaah!") AND its durationSec is >= 2.0 seconds (meaning the original actor is holding a long emotional yell like "Eriiiiiiiis!"), return "[ORİJİNAL]" so the authentic original scream plays untouched instead of a flat TTS reading.`
    },
    {
        id: 'honorifics-strip',
        title: 'Japonca Ekleri Temizle',
        description: '-chan, -kun, -san, -sama eklerini kaldırır; hizmetçi/usta hitaplarını doğal Türkçeye çevirir.',
        enabled: true,
        builtIn: true,
        promptText:
            `VOCATIVES & HONORIFICS: NEVER keep Japanese suffixes (-chan, -kun, -san, -sama) in Turkish dubbing (e.g. "Rudy-chan" -> "Rudy"). "Dear!" / "Honey!" -> "Canım!" / "Hayatım!" (NEVER adjective-only "Sevgili!"). ` +
            `Do not drop "Master" or "Young Master" arbitrarily. Match the relationship: maid or servant addressing a noble, "Efendi / Genç Efendi / Efendim"; student addressing a teacher or mentor, "Usta / Hocam"; knight or retainer addressing a lord, "Lord / Efendim".`
    },
    {
        id: 'continuous-split',
        title: 'Bölünmüş Cümleleri Akıcı Dağıt',
        description: 'Aynı konuşmacının arka arkaya bölünmüş cümlelerini (continuesNext) önce tam Türkçe kurup akıcı böler.',
        enabled: true,
        builtIn: true,
        promptText:
            `CONTINUOUS SENTENCES: When consecutive lines by the same speaker form one continuous sentence (especially when "continuesNext": true), adapt the FULL sentence naturally in Turkish word order first, then split it smoothly across those line IDs so it flows seamlessly when spoken aloud.`
    },
    {
        id: 'inline-emotion-tags',
        title: 'TTS Duygu ve Ses Efekti Etiketleri',
        description: 'Güçlü oyunculuk gerektiren repliklere [angry] veya [sighs] gibi kısa İngilizce ses etiketleri ekler.',
        enabled: false,
        builtIn: true,
        promptText:
            `INLINE PERFORMANCE TAGS: When strong vocal acting is warranted, optionally place one concise English square-bracket tag directly before the phrase it affects. ` +
            `ONLY use tags from this exact supported set: [angry], [sad], [excited], [whispering], [softly], [shouting], [laughs], [sighs], [gasps], [nervous], [crying]. ` +
            `NEVER invent other tags (such as [thought], [firm], [mockingly], [proudly], or [somberly]). ` +
            `Use tags sparingly and do not stack them. Count only spoken text toward "maxChars". Leave standalone "[ORİJİNAL]" markers unchanged.`
    }
];

export type UvrKaraokePassMode = 'off' | 'auto' | 'on';
export type UvrKaraokeModel =
    | 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt'
    | 'UVR_MDXNET_KARA_2.onnx';

export const UVR_KARAOKE_MODELS: readonly UvrKaraokeModel[] = [
    'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
    'UVR_MDXNET_KARA_2.onnx'
];

export type UvrTailRecoveryMode = 'off' | 'post_uvr' | 'pre_uvr';

export interface StudioUvrSettings {
    tailRecoveryMode: UvrTailRecoveryMode;
    autoVocalSnap: boolean;
    mode: 'selective' | 'full';
    karaokePass: UvrKaraokePassMode;
    karaokeModel: UvrKaraokeModel;
    snapLeadPaddingMs: number;
    snapTailPaddingMs: number;
    snapMinSafeDurationSec: number;
    snapMinCharsPerSec: number;
}

export interface StudioRagSettings {
    contextMode: 'auto' | 'classic' | 'off';
    episodeTokenBudget: number;
    enablePromptCache: boolean;
    clusterMaxGapChunks: number;
    clusterMinProbeVotes: number;
}

export type { ReferenceScope } from '../../shared/studio-presets';
export type VoiceprintScope = 'project' | 'series' | 'off';

export type OverlapSeparationMode = 'off' | 'mossformer2';

export interface StudioSpeakerSettings {
    overlapSeparation: OverlapSeparationMode;
    voiceprintScope: VoiceprintScope;
    camMode: 'full' | 'hint-only' | 'off';
    audioSource: 'uvr-vocal' | 'original';
    distanceThreshold: number;
    autoDuckOverlap: boolean;
    overlapDuckLevel: number;
    namedCollisionGuard: boolean;
    sceneFrameVerification: SceneFrameVerificationMode;
}

export interface StudioTranslationSettings {
    charsPerSecTarget: number;
    translateBatchSize: number;
    analyzeBatchSize: number;
    translateTemperature: number;
    analyzeTemperature: number;
    shortenTemperature: number;
}

export interface StudioDubbingSettings {
    ttsRefSource: 'uvr-vocal' | 'original';
    ttsRefClipCount: number;
    ttsRefScope: ReferenceScope;
    ttsRefMode: 'fixed' | 'per-line' | 'continuity-3ref';
    sendInstructionsWithRef: boolean;
    autoForceInstructionsShortRef: boolean;
    voiceConsistencyCheck: boolean;
    asrVerification: AsrVerificationMode;
    sttEngine: SttEngine;
    sttModel: SttModelSize;
    openrouterSttModel: string;
    openRouterAudioModel?: string;
    openRouterDecisionModel: string;
    audioJudgeMode: AudioJudgeMode;
    sendRefTranscriptText: boolean;
    maxTtsSpeed: number;
    adjacentFadeMs: number;
    refMinVolumeDb: number;
    normalizeRefLufs: boolean;
    llmTraceMode: 'full' | 'summary' | 'off';
}

export interface StudioDiarizationSettings {
    includeSpeakerReason: boolean;
    autoSplitDualVoice: boolean;
    emotionAnalysisMode: EmotionAnalysisMode;
    emotionEngine: EmotionEngine;
    openrouterEmotionModel: string;
}

export interface StudioSettings {
    uvr: StudioUvrSettings;
    rag: StudioRagSettings;
    speaker: StudioSpeakerSettings;
    diarization: StudioDiarizationSettings;
    translation: StudioTranslationSettings;
    dubbing: StudioDubbingSettings;
}

export type StudioSettingsSection = keyof StudioSettings;

export type PartialStudioSettings = {
    [K in keyof StudioSettings]?: Partial<StudioSettings[K]>;
};

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
    uvr: {
        autoVocalSnap: true,
        mode: 'selective',
        karaokePass: 'off',
        tailRecoveryMode: 'off',
        karaokeModel: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
        snapLeadPaddingMs: 50,
        snapTailPaddingMs: 100,
        snapMinSafeDurationSec: 0.45,
        snapMinCharsPerSec: 22
    },
    rag: {
        contextMode: 'auto',
        episodeTokenBudget: 19000,
        enablePromptCache: true,
        clusterMaxGapChunks: 15,
        clusterMinProbeVotes: 2
    },
    speaker: {
        camMode: 'full',
        voiceprintScope: 'project',
        overlapSeparation: 'off',
        audioSource: 'uvr-vocal',
        distanceThreshold: 0.5,
        autoDuckOverlap: true,
        overlapDuckLevel: 0.45,
        namedCollisionGuard: false,
        sceneFrameVerification: 'off'
    },
    diarization: {
        includeSpeakerReason: true,
        autoSplitDualVoice: false,
        ...DEFAULT_EMOTION_SETTINGS
    },
    translation: {
        charsPerSecTarget: 13.5,
        translateBatchSize: 40,
        analyzeBatchSize: 30,
        translateTemperature: 0.35,
        analyzeTemperature: 0.2,
        shortenTemperature: 0.3
    },
    dubbing: {
        ttsRefSource: 'uvr-vocal',
        ttsRefClipCount: 3,
        ttsRefScope: 'project',
        ttsRefMode: 'fixed',
        sendInstructionsWithRef: true,
        autoForceInstructionsShortRef: true,
        voiceConsistencyCheck: true,
        ...DEFAULT_STT_SETTINGS,
        openRouterDecisionModel: DEFAULT_OPENROUTER_DECISION_MODEL,
        audioJudgeMode: 'decision-hybrid',
        sendRefTranscriptText: true,
        maxTtsSpeed: 1.42,
        adjacentFadeMs: 140,
        refMinVolumeDb: -31,
        normalizeRefLufs: true,
        llmTraceMode: 'full'
    }
};

function clampNumber(value: unknown, fallback: number, min: number, max: number, integer = false): number {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) return fallback;
    const clamped = Math.min(max, Math.max(min, num));
    return integer ? Math.round(clamped) : Math.round(clamped * 1000) / 1000;
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function coerceEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function normalizeStudioSettings(raw?: PartialStudioSettings | null): StudioSettings {
    const uvr = raw?.uvr ?? {};
    const rag = raw?.rag ?? {};
    const speaker = raw?.speaker ?? {};
    const diarization = raw?.diarization ?? {};
    const translation = raw?.translation ?? {};
    const dubbing = raw?.dubbing ?? {};
    const def = DEFAULT_STUDIO_SETTINGS;
    const savedJudgeMode: unknown = dubbing.audioJudgeMode;
    const audioJudgeMode = savedJudgeMode === 'audio-llm' ? 'decision-hybrid' : savedJudgeMode;

    return {
        uvr: {
            autoVocalSnap: coerceBoolean(uvr.autoVocalSnap, def.uvr.autoVocalSnap),
            mode: coerceEnum(uvr.mode, ['selective', 'full'] as const, def.uvr.mode),
            tailRecoveryMode: coerceEnum(uvr.tailRecoveryMode, ['off', 'post_uvr', 'pre_uvr'] as const, def.uvr.tailRecoveryMode),
            karaokePass: coerceEnum(uvr.karaokePass, ['off', 'auto', 'on'] as const, def.uvr.karaokePass),
            karaokeModel: coerceEnum(uvr.karaokeModel, UVR_KARAOKE_MODELS, def.uvr.karaokeModel),
            snapLeadPaddingMs: clampNumber(uvr.snapLeadPaddingMs, def.uvr.snapLeadPaddingMs, 0, 300, true),
            snapTailPaddingMs: clampNumber(uvr.snapTailPaddingMs, def.uvr.snapTailPaddingMs, 0, 400, true),
            snapMinSafeDurationSec: clampNumber(uvr.snapMinSafeDurationSec, def.uvr.snapMinSafeDurationSec, 0.2, 1.5),
            snapMinCharsPerSec: clampNumber(uvr.snapMinCharsPerSec, def.uvr.snapMinCharsPerSec, 10, 40, true)
        },
        rag: {
            contextMode: coerceEnum(rag.contextMode, ['auto', 'classic', 'off'] as const, def.rag.contextMode),
            episodeTokenBudget: clampNumber(rag.episodeTokenBudget, def.rag.episodeTokenBudget, 4000, 40000, true),
            enablePromptCache: coerceBoolean(rag.enablePromptCache, def.rag.enablePromptCache),
            clusterMaxGapChunks: clampNumber(rag.clusterMaxGapChunks, def.rag.clusterMaxGapChunks, 3, 40, true),
            clusterMinProbeVotes: clampNumber(rag.clusterMinProbeVotes, def.rag.clusterMinProbeVotes, 1, 5, true)
        },
        speaker: {
            overlapSeparation: coerceEnum(speaker.overlapSeparation, ['off', 'mossformer2'] as const, def.speaker.overlapSeparation),
            voiceprintScope: coerceEnum(speaker.voiceprintScope, ['project', 'series', 'off'] as const, def.speaker.voiceprintScope),
            camMode: coerceEnum(speaker.camMode, ['full', 'hint-only', 'off'] as const, def.speaker.camMode),
            audioSource: coerceEnum(speaker.audioSource, ['uvr-vocal', 'original'] as const, def.speaker.audioSource),
            distanceThreshold: clampNumber(speaker.distanceThreshold, def.speaker.distanceThreshold, 0.25, 0.75),
            autoDuckOverlap: coerceBoolean(speaker.autoDuckOverlap, def.speaker.autoDuckOverlap),
            overlapDuckLevel: clampNumber(speaker.overlapDuckLevel, def.speaker.overlapDuckLevel, 0.15, 0.9),
            namedCollisionGuard: coerceBoolean(speaker.namedCollisionGuard, def.speaker.namedCollisionGuard),
            sceneFrameVerification: coerceEnum(speaker.sceneFrameVerification, SCENE_FRAME_VERIFICATION_MODES, def.speaker.sceneFrameVerification)
        },
        diarization: {
            includeSpeakerReason: coerceBoolean(diarization.includeSpeakerReason, def.diarization.includeSpeakerReason),
            autoSplitDualVoice: coerceBoolean(diarization.autoSplitDualVoice, def.diarization.autoSplitDualVoice),
            emotionAnalysisMode: coerceEnum(diarization.emotionAnalysisMode, EMOTION_ANALYSIS_MODES, def.diarization.emotionAnalysisMode),
            emotionEngine: coerceEnum(diarization.emotionEngine, EMOTION_ENGINES, def.diarization.emotionEngine),
            openrouterEmotionModel: (typeof diarization.openrouterEmotionModel === 'string' && diarization.openrouterEmotionModel.trim() && !/^google\/gemini-2\.5-flash$/i.test(diarization.openrouterEmotionModel.trim()))
                ? diarization.openrouterEmotionModel.trim()
                : def.diarization.openrouterEmotionModel
        },
        translation: {
            charsPerSecTarget: clampNumber(translation.charsPerSecTarget, def.translation.charsPerSecTarget, 8, 22),
            translateBatchSize: clampNumber(translation.translateBatchSize, def.translation.translateBatchSize, 15, 120, true),
            analyzeBatchSize: clampNumber(translation.analyzeBatchSize, def.translation.analyzeBatchSize, 10, 60, true),
            translateTemperature: clampNumber(translation.translateTemperature, def.translation.translateTemperature, 0, 1),
            analyzeTemperature: clampNumber(translation.analyzeTemperature, def.translation.analyzeTemperature, 0, 1),
            shortenTemperature: clampNumber(translation.shortenTemperature, def.translation.shortenTemperature, 0, 1)
        },
        dubbing: {
            ttsRefSource: coerceEnum(dubbing.ttsRefSource, ['uvr-vocal', 'original'] as const, def.dubbing.ttsRefSource),
            ttsRefScope: coerceEnum(dubbing.ttsRefScope, REFERENCE_SCOPES, def.dubbing.ttsRefScope),
            ttsRefMode: coerceEnum(dubbing.ttsRefMode, ['fixed', 'per-line', 'continuity-3ref'] as const, def.dubbing.ttsRefMode),
            ttsRefClipCount: clampNumber(dubbing.ttsRefClipCount, def.dubbing.ttsRefClipCount, 1, 3, true),
            sendInstructionsWithRef: coerceBoolean(dubbing.sendInstructionsWithRef, def.dubbing.sendInstructionsWithRef),
            autoForceInstructionsShortRef: coerceBoolean(dubbing.autoForceInstructionsShortRef, def.dubbing.autoForceInstructionsShortRef),
            voiceConsistencyCheck: coerceBoolean(dubbing.voiceConsistencyCheck, def.dubbing.voiceConsistencyCheck),
            asrVerification: coerceEnum(dubbing.asrVerification, ASR_VERIFICATION_MODES, def.dubbing.asrVerification),
            sttEngine: coerceEnum(dubbing.sttEngine, STT_ENGINES, def.dubbing.sttEngine),
            sttModel: coerceEnum(dubbing.sttModel, STT_MODELS, def.dubbing.sttModel),
            openrouterSttModel: (typeof dubbing.openrouterSttModel === 'string' && dubbing.openrouterSttModel.trim())
                || def.dubbing.openrouterSttModel,
            ...(typeof dubbing.openRouterAudioModel === 'string' && dubbing.openRouterAudioModel.trim()
                ? { openRouterAudioModel: dubbing.openRouterAudioModel.trim() }
                : {}),
            openRouterDecisionModel: (typeof dubbing.openRouterDecisionModel === 'string' && dubbing.openRouterDecisionModel.trim())
                || def.dubbing.openRouterDecisionModel,
            audioJudgeMode: coerceEnum(audioJudgeMode, AUDIO_JUDGE_MODES, def.dubbing.audioJudgeMode),
            sendRefTranscriptText: coerceBoolean(dubbing.sendRefTranscriptText, def.dubbing.sendRefTranscriptText),
            maxTtsSpeed: clampNumber(dubbing.maxTtsSpeed, def.dubbing.maxTtsSpeed, 1.0, 1.8),
            adjacentFadeMs: clampNumber(dubbing.adjacentFadeMs, def.dubbing.adjacentFadeMs, 0, 300, true),
            refMinVolumeDb: clampNumber(dubbing.refMinVolumeDb, def.dubbing.refMinVolumeDb, -50, -15, true),
            normalizeRefLufs: coerceBoolean(dubbing.normalizeRefLufs, def.dubbing.normalizeRefLufs),
            llmTraceMode: coerceEnum(dubbing.llmTraceMode, ['full', 'summary', 'off'] as const, def.dubbing.llmTraceMode)
        }
    };
}

export type UiLanguage = 'tr' | 'en';

interface ConfigSchema {
    uiLanguage?: UiLanguage;
    videosDirectory?: string;
    gptToken?: string;
    aiProvider?: AiProvider;
    ttsProvider?: AiProvider;
    openRouterToken?: string;
    openRouterModel?: string;
    openRouterTaskModels?: OpenRouterTaskModels;
    openRouterTtsModel?: string;
    openRouterTtsVoice?: string;
    openRouterTtsInstructions?: string;
    uvrModel?: string;
    useGpu?: boolean;
    mangaProvider?: MangaProvider;
    mangaOpenRouterModel?: string;
    mangaLocalEndpoint?: string;
    mangaLocalScriptPath?: string;
    translationRules?: TranslationRule[];
    studioSettings?: PartialStudioSettings;
}

// Default configuration values
const DEFAULT_CONFIG: Partial<ConfigSchema> = {

};

export class ConfigService {
    private static store: Store<ConfigSchema>;
    private static instance: ConfigService;

    private constructor() {
        // Private constructor to prevent direct instantiation
    }

    /**
     * Initialize the store (call this once at app startup)
     */

    //Note that this is not intended for security purposes, since the encryption key would be easily 
    //found inside a plain - text Node.js app.
    //
    //Its main use is for obscurity.If a user looks through the config directory and finds the config file, 
    //since it's just a JSON file, they may be tempted to modify it. By providing an encryption key, the
    // file will be obfuscated, which should hopefully deter any users from doing so.

    static initialize(): void {
        if (!this.store) {
            this.store = new Store<ConfigSchema>({
                defaults: DEFAULT_CONFIG,
                name: 'config',
                fileExtension: 'json',
                encryptionKey: 'SBDS9ZB8pr/RUgSeQWnd/tfuocRiNCVmctwsOCFGhUlE36eD+IwaU/Hi9i9t8OdD'
            });
        }
    }

    /**
     * Get a configuration value
     */
    static get<K extends keyof ConfigSchema>(key: K): ConfigSchema[K] {
        this.ensureInitialized();
        return this.store.get(key);
    }

    /**
     * Set a configuration value
     */
    static set<K extends keyof ConfigSchema>(key: K, value: ConfigSchema[K]): void {
        this.ensureInitialized();
        if (value === undefined) {
            this.store.delete(key);
        } else {
            this.store.set(key, value as Exclude<ConfigSchema[K], undefined>);
        }
    }

    static getUiLanguage(): UiLanguage {
        return this.get('uiLanguage') === 'en' ? 'en' : 'tr';
    }

    static setUiLanguage(lang: UiLanguage): UiLanguage {
        if (lang !== 'tr' && lang !== 'en') return this.getUiLanguage();
        this.set('uiLanguage', lang);
        return lang;
    }

    /**
     * Check if a configuration key exists
     */
    static has(key: keyof ConfigSchema): boolean {
        this.ensureInitialized();
        return this.store.has(key);
    }

    /**
     * Delete a configuration key
     */
    static delete(key: keyof ConfigSchema): void {
        this.ensureInitialized();
        this.store.delete(key);
    }

    /**
     * Clear all configuration
     */
    static clear(): void {
        this.ensureInitialized();
        this.store.clear();
    }

    /**
     * Get all configuration as an object
     */
    static getAll(): ConfigSchema {
        this.ensureInitialized();
        return this.store.store;
    }

    /**
     * Set multiple configuration values at once
     */
    static setMultiple(config: Partial<ConfigSchema>): void {
        this.ensureInitialized();
        Object.entries(config).forEach(([key, value]) => {
            this.set(key as keyof ConfigSchema, value);
        });
    }

    /**
     * Reset to default configuration
     */
    static resetToDefaults(): void {
        this.ensureInitialized();
        this.store.clear();
        this.setMultiple(DEFAULT_CONFIG);
    }

    /**
     * Get the store file path
     */
    static getStorePath(): string {
        this.ensureInitialized();
        return this.store.path;
    }

    // Specific helper methods for common operations

    /**
     * Videos directory management
     */
    static getVideosDirectory(): string | undefined {
        return this.get('videosDirectory');
    }

    static setVideosDirectory(path: string): void {
        this.set('videosDirectory', path);
    }

    /**
     * GPT Token management
     */
    static getGptToken(): string | undefined {
        return this.get('gptToken');
    }

    static setGptToken(token: string): void {
        this.set('gptToken', token);
    }

    /**
     * Installation status management
     */
    /* static isFFmpegInstalled(): boolean {
      return this.get('ffmpegInstalled') || false;
    } */

    /* static setFFmpegInstalled(installed: boolean): void {
      this.set('ffmpegInstalled', installed);
    } */

    /* static isUVRInstalled(): boolean {
      return this.get('uvrInstalled') || false;
    } */

    /* static setUVRInstalled(installed: boolean): void {
      this.set('uvrInstalled', installed);
    } */

    /**
     * Setup completion checker
     */
    /* static getSetupStatus(): number {
      if (!this.has('videosDirectory')) return -1;
      if (!this.has('gptToken')) return -2;
      if (!this.isFFmpegInstalled()) return -3;
      if (!this.isUVRInstalled()) return -4;
      return 0; // Setup complete
    } */

    /**
     * Check if this is the first launch
     */
    /* static isFirstLaunch(): boolean {
      return this.get('firstLaunch') || true;
    } */

    /* static setFirstLaunchComplete(): void {
      this.set('firstLaunch', false);
    } */

    /**
     * Theme management
     */
    /* static getTheme(): 'light' | 'dark' {
      return this.get('theme') || 'dark';
    } */

    /* static setTheme(theme: 'light' | 'dark'): void {
      this.set('theme', theme);
    } */

    /**
     * Export configuration to JSON string
     */
    static exportConfig(): string {
        return JSON.stringify(this.getAll(), null, 2);
    }

    /**
     * Import configuration from JSON string
     */
    static importConfig(configJson: string): void {
        try {
            const config = JSON.parse(configJson);
            this.setMultiple(config);
        } catch (error) {
            throw new Error('Invalid configuration JSON');
        }
    }

    static getTranslationRules(): TranslationRule[] {
        const saved = this.get('translationRules');
        if (!Array.isArray(saved) || saved.length === 0) {
            return DEFAULT_TRANSLATION_RULES.map((r) => ({ ...r }));
        }
        const savedById = new Map(saved.filter((r) => r && r.id).map((r) => [r.id, r]));
        const merged: TranslationRule[] = DEFAULT_TRANSLATION_RULES.map((def) => {
            const override = savedById.get(def.id);
            if (!override) return { ...def };
            const savedPrompt = override.promptText?.trim();
            return {
                ...def,
                title: (override.title || def.title).trim(),
                description: override.description ?? def.description,
                promptText: savedPrompt && savedPrompt !== previousDefaultPrompts.get(def.id)
                    ? savedPrompt
                    : def.promptText,
                enabled: typeof override.enabled === 'boolean' ? override.enabled : def.enabled,
                builtIn: true
            };
        });
        const builtInIds = new Set(DEFAULT_TRANSLATION_RULES.map((d) => d.id));
        for (const custom of saved) {
            if (!custom || !custom.id || builtInIds.has(custom.id)) continue;
            if (!custom.title?.trim() || !custom.promptText?.trim()) continue;
            merged.push({
                id: custom.id,
                title: custom.title.trim(),
                description: (custom.description || '').trim(),
                promptText: custom.promptText.trim(),
                enabled: typeof custom.enabled === 'boolean' ? custom.enabled : true,
                builtIn: false
            });
        }
        return merged;
    }

    static setTranslationRules(rules: TranslationRule[]): TranslationRule[] {
        const cleaned = (Array.isArray(rules) ? rules : [])
            .filter((r) => r && r.id && r.title?.trim() && r.promptText?.trim())
            .map((r) => ({
                id: String(r.id).trim(),
                title: r.title.trim(),
                description: (r.description || '').trim(),
                promptText: r.promptText.trim(),
                enabled: Boolean(r.enabled),
                builtIn: Boolean(r.builtIn)
            }));
        this.set('translationRules', cleaned);
        return this.getTranslationRules();
    }

    static resetTranslationRules(): TranslationRule[] {
        this.delete('translationRules');
        return this.getTranslationRules();
    }

    static getStudioSettings(): StudioSettings {
        const saved = this.get('studioSettings');
        return normalizeStudioSettings(saved);
    }

    static setStudioSettings(partial: PartialStudioSettings): StudioSettings {
        const current = this.getStudioSettings();
        const merged: PartialStudioSettings = {
            uvr: { ...current.uvr, ...(partial?.uvr ?? {}) },
            rag: { ...current.rag, ...(partial?.rag ?? {}) },
            speaker: { ...current.speaker, ...(partial?.speaker ?? {}) },
            diarization: { ...current.diarization, ...(partial?.diarization ?? {}) },
            translation: { ...current.translation, ...(partial?.translation ?? {}) },
            dubbing: { ...current.dubbing, ...(partial?.dubbing ?? {}) }
        };
        const normalized = normalizeStudioSettings(merged);
        this.set('studioSettings', normalized);
        return normalized;
    }

    static resetStudioSettings(section?: StudioSettingsSection): StudioSettings {
        if (!section) {
            this.delete('studioSettings');
            return this.getStudioSettings();
        }
        const current = this.getStudioSettings();
        const next = resetStudioSection(current, DEFAULT_STUDIO_SETTINGS, section);
        const normalized = normalizeStudioSettings(next);
        this.set('studioSettings', normalized);
        return normalized;
    }

    static getOpenRouterTaskModels(): OpenRouterTaskModels {
        const raw = this.get('openRouterTaskModels');
        if (!raw || typeof raw !== 'object') return {};
        const out: OpenRouterTaskModels = {};
        const keys: LlmTaskKey[] = ['translate', 'analyze', 'shorten', 'embedding'];
        for (const k of keys) {
            const val = raw[k];
            if (typeof val === 'string') {
                const trimmed = val.trim();
                if (trimmed) out[k] = trimmed;
            }
        }
        return out;
    }

    static setOpenRouterTaskModels(models: Partial<OpenRouterTaskModels>): OpenRouterTaskModels {
        const current = this.getOpenRouterTaskModels();
        const next: OpenRouterTaskModels = { ...current };
        const keys: LlmTaskKey[] = ['translate', 'analyze', 'shorten', 'embedding'];
        if (models && typeof models === 'object') {
            for (const k of keys) {
                if (!(k in models)) continue;
                const val = models[k];
                const trimmed = typeof val === 'string' ? val.trim() : '';
                if (trimmed) {
                    next[k] = trimmed;
                } else {
                    delete next[k];
                }
            }
        }
        this.set('openRouterTaskModels', next);
        return this.getOpenRouterTaskModels();
    }

    static resolveOpenRouterModel(task?: 'translate' | 'analyze' | 'shorten'): string {
        if (task) {
            const taskModels = this.getOpenRouterTaskModels();
            if (taskModels[task]) {
                return taskModels[task]!;
            }
        }
        return this.get('openRouterModel')?.trim() || DEFAULT_OPENROUTER_MODEL;
    }

    static resolveEmbeddingModel(isOpenRouter: boolean): string {
        const taskModels = this.getOpenRouterTaskModels();
        if (taskModels.embedding) {
            return taskModels.embedding;
        }
        return isOpenRouter ? 'openai/text-embedding-3-small' : 'text-embedding-3-small';
    }

    /**
     * Ensure store is initialized before use
     */
    private static ensureInitialized(): void {
        if (!this.store) {
            this.initialize();
        }
    }
}
