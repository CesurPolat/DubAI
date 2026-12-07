export type VoiceGender = 'female' | 'male';
export type VoiceAgeGroup = 'young' | 'adult' | 'mature';
export type VoiceProviderGroup = 'openai' | 'gemini';
export type CalibrationEmotion = 'neutral' | 'angry' | 'sad' | 'excited';

export interface VoiceCatalogEntry {
  id: string;
  label: string;
  gender: VoiceGender;
  ageGroup: VoiceAgeGroup;
  provider: VoiceProviderGroup;
  estimatedPitchHz: number;
  /** Legacy tts-1 fallback for newer gpt-4o-mini-tts voices */
  tts1Fallback?: string;
  /** Corresponding Gemini voice when studio OpenAI voice ID is used on a Gemini model */
  geminiEquivalent?: string;
}

export interface CalibrationEmotionPrompt {
  emotion: CalibrationEmotion;
  text: string;
  instructions: string;
}

/**
 * 4 distinct vocal/emotional states per voice so each TTS voice is represented by
 * an emotion-invariant centroid + multi-prototype cloud + pitch envelope [min..max].
 * This prevents angry/shouted or soft/sad speech from jumping to a different voice.
 */
export const CALIBRATION_EMOTION_PROMPTS: CalibrationEmotionPrompt[] = [
  {
    emotion: 'neutral',
    text: 'Bugün hava oldukça sakin görünüyor, her şey planladığımız gibi ilerliyor.',
    instructions: 'Speak in a natural, calm, neutral conversational tone.'
  },
  {
    emotion: 'angry',
    text: 'Yeter artık! Bunu bana nasıl yapabildin, hemen buradan çık git!',
    instructions: 'Speak with strong anger, intensity, raised voice, and urgency.'
  },
  {
    emotion: 'sad',
    text: 'Keşke her şey farklı olsaydı... Artık ne yapacağımı gerçekten bilmiyorum.',
    instructions: 'Speak softly with deep sadness, hesitation, and quiet emotion.'
  },
  {
    emotion: 'excited',
    text: 'İnanamıyorum! Gerçekten başardık, bu hayatımın en güzel günü!',
    instructions: 'Speak with high energy, excitement, joy, and expressive pitch.'
  }
];

export const OPENAI_VOICE_CATALOG: VoiceCatalogEntry[] = [
  // Female (7)
  {
    id: 'nova',
    label: 'Nova (Doğal Yetişkin Kadın)',
    gender: 'female',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 205,
    geminiEquivalent: 'Kore'
  },
  {
    id: 'shimmer',
    label: 'Shimmer (Genç / Enerjik Kadın)',
    gender: 'female',
    ageGroup: 'young',
    provider: 'openai',
    estimatedPitchHz: 235,
    geminiEquivalent: 'Aoede'
  },
  {
    id: 'alloy',
    label: 'Alloy (Sakin / Nötr Kadın)',
    gender: 'female',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 195,
    geminiEquivalent: 'Zephyr'
  },
  {
    id: 'coral',
    label: 'Coral (Sıcak / Samimi Kadın)',
    gender: 'female',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 212,
    geminiEquivalent: 'Callirrhoe'
  },
  {
    id: 'sage',
    label: 'Sage (Olgun / Bilge Kadın)',
    gender: 'female',
    ageGroup: 'mature',
    provider: 'openai',
    estimatedPitchHz: 185,
    geminiEquivalent: 'Gacrux'
  },
  {
    id: 'marin',
    label: 'Marin (Net / Genç Kadın)',
    gender: 'female',
    ageGroup: 'young',
    provider: 'openai',
    estimatedPitchHz: 222,
    tts1Fallback: 'nova',
    geminiEquivalent: 'Leda'
  },
  {
    id: 'ballad',
    label: 'Ballad (Duygusal / Yumuşak Kadın)',
    gender: 'female',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 200,
    tts1Fallback: 'alloy',
    geminiEquivalent: 'Despina'
  },
  // Male (6)
  {
    id: 'echo',
    label: 'Echo (Sıcak Yetişkin Erkek)',
    gender: 'male',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 130,
    geminiEquivalent: 'Fenrir'
  },
  {
    id: 'onyx',
    label: 'Onyx (Derin / Otoriter Erkek)',
    gender: 'male',
    ageGroup: 'mature',
    provider: 'openai',
    estimatedPitchHz: 105,
    geminiEquivalent: 'Charon'
  },
  {
    id: 'fable',
    label: 'Fable (Genç / Anlatıcı Erkek)',
    gender: 'male',
    ageGroup: 'young',
    provider: 'openai',
    estimatedPitchHz: 155,
    geminiEquivalent: 'Puck'
  },
  {
    id: 'ash',
    label: 'Ash (Sert / Karakterli Erkek)',
    gender: 'male',
    ageGroup: 'adult',
    provider: 'openai',
    estimatedPitchHz: 120,
    geminiEquivalent: 'Orus'
  },
  {
    id: 'verse',
    label: 'Verse (Dinamik / Akıcı Erkek)',
    gender: 'male',
    ageGroup: 'young',
    provider: 'openai',
    estimatedPitchHz: 145,
    tts1Fallback: 'echo',
    geminiEquivalent: 'Achird'
  },
  {
    id: 'cedar',
    label: 'Cedar (Tok / Doğal Erkek)',
    gender: 'male',
    ageGroup: 'mature',
    provider: 'openai',
    estimatedPitchHz: 112,
    tts1Fallback: 'onyx',
    geminiEquivalent: 'Enceladus'
  }
];

export const GEMINI_VOICE_CATALOG: VoiceCatalogEntry[] = [
  // Female (14)
  { id: 'Kore', label: 'Kore (Kararlı Yetişkin Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 205 },
  { id: 'Aoede', label: 'Aoede (Genç / Akıcı Kadın)', gender: 'female', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 230 },
  { id: 'Zephyr', label: 'Zephyr (Parlak / Neşeli Kadın)', gender: 'female', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 225 },
  { id: 'Leda', label: 'Leda (Genç / Canlı Kadın)', gender: 'female', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 238 },
  { id: 'Callirrhoe', label: 'Callirrhoe (Rahat / Sıcak Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 208 },
  { id: 'Autonoe', label: 'Autonoe (Aydınlık / Net Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 215 },
  { id: 'Despina', label: 'Despina (Yumuşak / Pürüzsüz Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 198 },
  { id: 'Erinome', label: 'Erinome (Berrak / Anlatıcı Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 202 },
  { id: 'Laomedeia', label: 'Laomedeia (Enerjik / Hareketli Kadın)', gender: 'female', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 232 },
  { id: 'Achernar', label: 'Achernar (Nazik / Sakin Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 194 },
  { id: 'Gacrux', label: 'Gacrux (Olgun / Ağırbaşlı Kadın)', gender: 'female', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 182 },
  { id: 'Pulcherrima', label: 'Pulcherrima (İddialı / Vurgulu Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 210 },
  { id: 'Vindemiatrix', label: 'Vindemiatrix (Şefkatli / Yumuşak Kadın)', gender: 'female', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 188 },
  { id: 'Sulafat', label: 'Sulafat (Sıcak / Dostane Kadın)', gender: 'female', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 206 },
  // Male (16)
  { id: 'Charon', label: 'Charon (Derin / Bilgilendirici Erkek)', gender: 'male', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 106 },
  { id: 'Fenrir', label: 'Fenrir (Dinamik / Heyecanlı Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 132 },
  { id: 'Puck', label: 'Puck (Genç / Neşeli Erkek)', gender: 'male', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 155 },
  { id: 'Orus', label: 'Orus (Sert / Kararlı Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 118 },
  { id: 'Enceladus', label: 'Enceladus (Nefesli / Tok Erkek)', gender: 'male', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 110 },
  { id: 'Iapetus', label: 'Iapetus (Net / Doğal Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 126 },
  { id: 'Umbriel', label: 'Umbriel (Rahat / Sakin Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 122 },
  { id: 'Algieba', label: 'Algieba (Pürüzsüz / Sıcak Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 128 },
  { id: 'Algenib', label: 'Algenib (Çatallı / Karakterli Erkek)', gender: 'male', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 108 },
  { id: 'Rasalgethi', label: 'Rasalgethi (Ciddi / Anlatıcı Erkek)', gender: 'male', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 114 },
  { id: 'Alnilam', label: 'Alnilam (Güçlü / Otoriter Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 116 },
  { id: 'Schedar', label: 'Schedar (Dengeli / Düz Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 124 },
  { id: 'Achird', label: 'Achird (Samimi / Genç Erkek)', gender: 'male', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 146 },
  { id: 'Zubenelgenubi', label: 'Zubenelgenubi (Gündelik / Doğal Erkek)', gender: 'male', ageGroup: 'adult', provider: 'gemini', estimatedPitchHz: 130 },
  { id: 'Sadachbia', label: 'Sadachbia (Canlı / Hızlı Erkek)', gender: 'male', ageGroup: 'young', provider: 'gemini', estimatedPitchHz: 148 },
  { id: 'Sadaltager', label: 'Sadaltager (Bilge / Olgun Erkek)', gender: 'male', ageGroup: 'mature', provider: 'gemini', estimatedPitchHz: 112 }
];

export const ALL_VOICE_CATALOG: VoiceCatalogEntry[] = [
  ...OPENAI_VOICE_CATALOG,
  ...GEMINI_VOICE_CATALOG
];

const BY_ID_LOWER = new Map<string, VoiceCatalogEntry>();
for (const entry of ALL_VOICE_CATALOG) {
  BY_ID_LOWER.set(entry.id.toLowerCase(), entry);
}

export const OPENAI_VOICE_SET = new Set(OPENAI_VOICE_CATALOG.map((v) => v.id.toLowerCase()));
export const GEMINI_VOICE_SET = new Set(GEMINI_VOICE_CATALOG.map((v) => v.id.toLowerCase()));
export const FEMALE_VOICE_SET = new Set(
  ALL_VOICE_CATALOG.filter((v) => v.gender === 'female').map((v) => v.id.toLowerCase())
);
export const MALE_VOICE_SET = new Set(
  ALL_VOICE_CATALOG.filter((v) => v.gender === 'male').map((v) => v.id.toLowerCase())
);

export const OPENAI_TO_GEMINI_VOICE_MAP: Record<string, string> = Object.fromEntries(
  OPENAI_VOICE_CATALOG.filter((v) => v.geminiEquivalent).map((v) => [
    v.id.toLowerCase(),
    v.geminiEquivalent as string
  ])
);

export function getVoiceEntry(voiceId: string | undefined): VoiceCatalogEntry | undefined {
  if (!voiceId) return undefined;
  return BY_ID_LOWER.get(voiceId.trim().toLowerCase());
}

export function isFemaleVoice(voiceId: string | undefined): boolean {
  if (!voiceId) return false;
  return FEMALE_VOICE_SET.has(voiceId.trim().toLowerCase());
}

export function isMaleVoice(voiceId: string | undefined): boolean {
  if (!voiceId) return false;
  return MALE_VOICE_SET.has(voiceId.trim().toLowerCase());
}

export function getCatalogForProvider(provider: VoiceProviderGroup): VoiceCatalogEntry[] {
  return provider === 'gemini' ? GEMINI_VOICE_CATALOG : OPENAI_VOICE_CATALOG;
}

export function resolveOpenAiVoiceForModel(voiceId: string, model: string): string {
  const entry = getVoiceEntry(voiceId);
  const lowerModel = model.toLowerCase();
  const isGpt4oMiniTts = lowerModel.includes('gpt-4o-mini-tts');

  if (entry && entry.provider === 'openai') {
    if (!isGpt4oMiniTts && entry.tts1Fallback) {
      return entry.tts1Fallback;
    }
    return entry.id;
  }

  // If a Gemini voice ID was selected while using an OpenAI model, map to a same-gender OpenAI voice
  if (entry && entry.provider === 'gemini') {
    return entry.gender === 'female' ? 'nova' : 'echo';
  }

  return 'nova';
}

export function resolveGeminiVoice(voiceId: string, fallbackVoice = 'Zephyr'): string {
  const trimmed = (voiceId || '').trim();
  if (!trimmed) return fallbackVoice;
  const lower = trimmed.toLowerCase();
  const direct = BY_ID_LOWER.get(lower);
  if (direct?.provider === 'gemini') {
    return direct.id;
  }
  if (OPENAI_TO_GEMINI_VOICE_MAP[lower]) {
    return OPENAI_TO_GEMINI_VOICE_MAP[lower];
  }
  if (!OPENAI_VOICE_SET.has(lower)) {
    return trimmed;
  }
  return fallbackVoice;
}
