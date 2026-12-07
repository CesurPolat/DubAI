import * as fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { AiProvider, ConfigService } from './config.service';
import {
  ALL_VOICE_CATALOG,
  FEMALE_VOICE_SET,
  MALE_VOICE_SET,
  OPENAI_VOICE_SET,
  getVoiceEntry,
  resolveGeminiVoice,
  resolveOpenAiVoiceForModel
} from './voice-catalog';
import type { SeriesAnimeTranslationContext } from './series-brain.service';

const execFilePromise = promisify(execFile);

export interface TranslationInputItem {
  id: string;
  text: string;
  start: number;
  end: number;
  spokenDurationSec?: number;
  speaker?: string;
  gapAfterSec?: number;
}

export interface TranslationContextWindow {
  previous?: Array<{ speaker?: string; original: string; translated: string }>;
  next?: Array<{ speaker?: string; original: string }>;
  seriesContext?: SeriesAnimeTranslationContext | null;
}

export interface SeriesCastHint {
  name: string;
  aliases: string[];
  gender: 'female' | 'male' | 'unknown';
  ageGroup: string;
  personality?: string;
  speechStyle?: string;
  preferredVoice?: string;
}

export interface CharacterAnalysisItem {
  id: string;
  text: string;
  start: number;
  end: number;
  pitchHz?: number;
  audioGenderHint?: 'female' | 'male' | 'uncertain';
  clusterId?: string;
  matchedSpeaker?: string;
}

export interface CharacterProfile {
  name: string;
  voice: string;
  gender?: 'female' | 'male';
}

export interface AnalyzedLineResult {
  id: string;
  speaker: string;
  voice: string;
  speakingStyle: string;
}

export const KEEP_ORIGINAL_MARKER = '[ORİJİNAL]';

export function isKeepOriginalText(text: string | undefined | null): boolean {
  if (!text) return false;
  return /^\[(orijinal|orİjİnal|original|skip|ses_koru)\]$/i.test(text.trim());
}

/**
 * Detects pure non-verbal vocalizations, grunts, gasps, laughs, sighs, or sound tags
 * (e.g. "Huh?", "Hmph!", "Ugh...", "Haha", "[sighs]", "(gasps)") that sound unnatural
 * when synthesized by AI TTS and should preserve the original actor's authentic audio.
 */
export function isNonVerbalVocalization(rawText: string | undefined | null): boolean {
  if (!rawText) return false;
  const cleaned = rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\\[^}]+\}/g, ' ')
    .trim();
  if (!cleaned) return true;

  // Entirely bracketed/parenthesized SFX or stage direction: [sighs], (gasps), ♪...♪
  if (/^(?:[\[\(][^\]\)]+[\]\)]|♪[^♪]*♪|\s|[.…,!?\-~–—])+$/.test(cleaned)) {
    return true;
  }

  // Strip surrounding punctuation/whitespace and test pure vocalization tokens
  const stripped = cleaned.replace(/[?!.,…\-~–—"'«»()\[\]♪]+/g, ' ').trim();
  if (!stripped) return true;

  const tokens = stripped.split(/\s+/);
  if (tokens.length > 3) return false;

  const nonVerbalToken =
    /^(h+u+h+|e+h+|u+h+|u+m+|h+m+|h+m+p+h+|t+c+h+|t+s+k+|u+g+h+|a+g+h+|a+r+g+h+|o+o+f+|o+w+|o+u+c+h+|w+h*o+a+h*|m+m+|a+h+|o+h+|o+o+h+|e+e+k+|p+f+f+t+|p+s+s+t+|s+h+h+|g+a+s+p+|s+i+g+h+|g+r+r+|h+e+h+|h+a+h+a+|h+e+h+e+|h+i+h+i+|h+u+h+u+|u+h-?h+u+h+|m+m-?h+m+|u+h-?o+h+|n+g+h+|k+h+|y+a+w+n+|h+ı+h+|h+a+|h+ı+)$/i;

  return tokens.every((t) => nonVerbalToken.test(t));
}

export class RateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

const LANG_NAMES: Record<string, string> = {
  en: 'English',
  tr: 'Turkish',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  ja: 'Japanese'
};

export class GptService {
  private validateAsciiKey(rawKey: string | undefined, label: string, prefixHint: string): string {
    const key = (rawKey || '').trim();
    if (!key) {
      throw new Error(`${label} tanımlı değil. Lütfen Ayarlar sayfasından anahtarınızı kaydedin.`);
    }
    if (!/^[\x21-\x7E]+$/.test(key)) {
      throw new Error(
        `Kayıtlı ${label} geçersiz karakter içeriyor (ASCII dışı veya boşluk). Lütfen Ayarlar sayfasından geçerli "${prefixHint}" anahtarınızı yeniden kaydedin.`
      );
    }
    return key;
  }

  private getOpenAiApiKey(): string {
    return this.validateAsciiKey(ConfigService.get('gptToken'), 'OpenAI API anahtarı', 'sk-...');
  }

  private getTranslationConfig(): {
    provider: AiProvider;
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } {
    const provider: AiProvider = ConfigService.get('aiProvider') || 'openai';

    if (provider === 'openrouter') {
      const apiKey = this.validateAsciiKey(
        ConfigService.get('openRouterToken'),
        'OpenRouter API anahtarı',
        'sk-or-v1-...'
      );
      const model = (ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini').trim();
      return {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey,
        model,
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio'
        }
      };
    }

    return {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: this.getOpenAiApiKey(),
      model: 'gpt-4o-mini',
      extraHeaders: {}
    };
  }

  private parseRetryAfterMs(response: Response, errText: string): number {
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const sec = Number(retryAfter);
      if (Number.isFinite(sec) && sec > 0) return Math.min(sec * 1000, 90_000);
    }

    const resetHeader = response.headers.get('x-ratelimit-reset');
    if (resetHeader) {
      const resetMs = Number(resetHeader);
      if (Number.isFinite(resetMs) && resetMs > Date.now()) {
        return Math.min(Math.max(2000, resetMs - Date.now() + 1000), 90_000);
      }
    }

    // OpenRouter often puts X-RateLimit-Reset inside JSON error metadata
    const match = errText.match(/"X-RateLimit-Reset"\s*:\s*"?(\d{10,14})"?/i);
    if (match) {
      const raw = Number(match[1]);
      const resetMs = raw < 1e12 ? raw * 1000 : raw;
      if (Number.isFinite(resetMs) && resetMs > Date.now()) {
        return Math.min(Math.max(2000, resetMs - Date.now() + 1000), 90_000);
      }
    }

    return 15_000;
  }

  getActiveTtsSignature(): { isFreeModel: boolean; cacheSalt: string } {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    const isOpenRouter = ttsProvider === 'openrouter';
    const model = isOpenRouter
      ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
      : 'tts-1';
    const voice = isOpenRouter ? (ConfigService.get('openRouterTtsVoice') || '').trim() : '';
    const instructions = isOpenRouter
      ? (ConfigService.get('openRouterTtsInstructions') || '').trim()
      : '';
    return {
      isFreeModel: isOpenRouter && model.toLowerCase().includes(':free'),
      cacheSalt: `${ttsProvider}|${model}|${voice}|${instructions}`
    };
  }

  private parseTranslationJson(rawContent: string): Record<string, string> | null {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const tryParse = (candidate: string): Record<string, string> | null => {
      try {
        const parsed = JSON.parse(candidate) as {
          translations?: Array<{ id: string; translatedText: string }>;
        };
        if (!Array.isArray(parsed?.translations)) return null;
        const result: Record<string, string> = {};
        for (const row of parsed.translations) {
          if (row && typeof row.id === 'string' && typeof row.translatedText === 'string') {
            result[row.id] = row.translatedText.trim();
          }
        }
        return result;
      } catch {
        return null;
      }
    };

    // 1. Direct parse
    const direct = tryParse(cleaned);
    if (direct) return direct;

    // 2. Extract outermost JSON object and strip trailing commas
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned
        .slice(firstBrace, lastBrace + 1)
        .replace(/,\s*([}\]])/g, '$1');
      const repaired = tryParse(sliced);
      if (repaired) return repaired;
    }

    // 3. Salvage completed {"id":"...","translatedText":"..."} entries from truncated JSON output
    const salvaged: Record<string, string> = {};
    const entryRegex =
      /\{\s*"id"\s*:\s*"((?:\\.|[^"\\])*)"\s*,\s*"translatedText"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}/g;
    let match: RegExpExecArray | null;
    while ((match = entryRegex.exec(cleaned)) !== null) {
      try {
        const id = JSON.parse(`"${match[1]}"`) as string;
        const text = JSON.parse(`"${match[2]}"`) as string;
        if (id && text.trim()) {
          salvaged[id] = text.trim();
        }
      } catch {
        // skip malformed entry
      }
    }
    if (Object.keys(salvaged).length > 0) {
      return salvaged;
    }

    return null;
  }

  async translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal,
    context?: TranslationContextWindow
  ): Promise<Record<string, string>> {
    if (items.length === 0) return {};

    const cfg = this.getTranslationConfig();
    const srcName = LANG_NAMES[sourceLang] || sourceLang;
    const dstName = LANG_NAMES[targetLang] || targetLang;

    const payload = items.map((item) => {
      const effectiveDur =
        item.spokenDurationSec && item.spokenDurationSec > 0
          ? item.spokenDurationSec
          : item.end - item.start;
      return {
        id: item.id,
        ...(item.speaker ? { speaker: item.speaker } : {}),
        durationSec: Math.max(0.5, Math.round(effectiveDur * 10) / 10),
        ...(item.gapAfterSec !== undefined && item.gapAfterSec <= 0.65
          ? { continuesNext: true }
          : {}),
        text: item.text
      };
    });

    const turkishStyleGuidance =
      targetLang === 'tr'
        ? ` TURKISH DUBBING ADAPTATION RULES (CRITICAL — NEVER SOUND LIKE A LITERAL TRANSLATION): ` +
          `Adapt every line the way a real Turkish native actor in a professional studio dubbing booth would actually say it in that exact situation and emotion — NEVER word-for-word "translate-ese"! ` +
          `Ask yourself: "Bir Türk oyuncu bu sahnede, bu duyguyla bunu gerçek hayatta nasıl söylerdi?" ` +
          `Use natural Turkish idioms, everyday spoken patterns, contractions, and conversational word order instead of English calques: ` +
          `• "I'm home" / "I'm back" -> "Ben geldim!" (NEVER "Evdeyim") ` +
          `• "Or so I say" / ironic self-undercut -> "Dermişim..." (NEVER "Ya da ben öyle diyorum") ` +
          `• "No way!" -> "Yok artık!" / "Hadi canım!" (NEVER "Hiçbir yolu yok") ` +
          `• "I see" -> "Anladım" / "Haa, tamam" (NEVER "Görüyorum") ` +
          `• "What's wrong?" / "What's the matter?" -> "Neyin var?" / "Ne oldu?" (NEVER "Sorun ne?" when personal) ` +
          `• "Leave it to me" -> "Bana bırak" / "Bende o iş" ` +
          `• "Good grief" / "Oh boy" -> "Hay Allah" / "Al işte" ` +
          `• "Thank goodness" -> "Çok şükür" / "İyi ki" ` +
          `• "You've got to be kidding me" -> "Şaka yapıyor olmalısın" / "Ciddi olamazsın" ` +
          `• "Never mind" -> "Boş ver" / "Neyse, önemli değil" ` +
          `• "Long time no see" -> "Ne zamandır görüşmüyoruz" ` +
          `Keep "sen/siz" formality strictly consistent between the same characters across all lines and with previousContext. `
        : '';

    const nonVerbalRule =
      `5) NON-VERBAL / KEEP ORIGINAL AUDIO RULE: If a line is PURELY a short non-verbal vocalization, grunt, gasp, sigh, laugh, or universal reaction sound that sounds robotic when dubbed by AI TTS (such as "Huh?", "Eh?", "Uh...", "Hmm", "Hmph!", "Tch", "Ugh", "Agh", "Whoa", "Haha", "Hehe", "[sighs]", "(gasps)", "..."), return literally "${KEEP_ORIGINAL_MARKER}" as translatedText so the original actor's authentic audio is heard untouched! ` +
      `IMPORTANT: Do NOT use "${KEEP_ORIGINAL_MARKER}" for actual meaningful words like "No!", "Wait!", "Why?", "What?!", "Stop!", "Hey!" — always adapt meaningful words naturally into ${dstName}. `;

    const userPayload: Record<string, unknown> = { items: payload };
    if (context?.previous && context.previous.length > 0) {
      userPayload['previousContext'] = context.previous;
    }
    if (context?.next && context.next.length > 0) {
      userPayload['nextContext'] = context.next;
    }
    if (context?.seriesContext) {
      userPayload['seriesContext'] = context.seriesContext;
    }

    const seriesBrainRule = context?.seriesContext
      ? `6) SERIES BIBLE & LIGHT NOVEL LORE RULE: When "seriesContext" is provided: ` +
        `- STRICTLY use "seriesContext.glossary" targetTerm mappings for every matching skill, place, title, or item. ` +
        `- Follow "seriesContext.characters" speechStyle and "relations" (exact sen/siz formality between specific characters). ` +
        `- Read "seriesContext.ragPassages" (Light Novel excerpts) to understand emotional subtext, inner thoughts, and true intent before adapting dialogue! `
      : '';

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0.35,
      messages: [
        {
          role: 'system',
          content:
            `You are a senior audiovisual dubbing dialogue director and script adapter adapting from ${srcName} into genuinely natural, idiomatic spoken ${dstName} for professional voice acting. ` +
            `Rules: ` +
            `1) Read the whole scene (including optional previousContext and nextContext) for full narrative coherence, emotional subtext, sarcasm/irony, recurring names/terms, tone, and register before adapting. ` +
            `2) When consecutive lines by the same speaker form one continuous sentence (especially when "continuesNext": true), adapt the FULL sentence naturally in ${dstName} word order first, then split it smoothly across those line IDs so it flows seamlessly when spoken aloud. ` +
            `3) Keep each line's spoken length natural for its durationSec so voice actors do not have to rush or clip words. ` +
            turkishStyleGuidance +
            `4) Translate ONLY the "items" array (never include previousContext or nextContext in your output). Escape double quotes cleanly. ` +
            nonVerbalRule +
            seriesBrainRule +
            `Return ONLY raw valid JSON (no markdown fences, no commentary) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`
        },
        {
          role: 'user',
          content: JSON.stringify(userPayload)
        }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    }

    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = cfg.provider === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} çeviri hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('Çeviri yanıtı boş döndü.');
    }

    const parsed = this.parseTranslationJson(rawContent);
    if (parsed) {
      return parsed;
    }

    // If model returned malformed JSON on a multi-item batch, split in half and retry automatically
    if (items.length > 1) {
      const mid = Math.ceil(items.length / 2);
      const left = await this.translateBatch(
        items.slice(0, mid),
        sourceLang,
        targetLang,
        signal,
        context
      );
      const right = await this.translateBatch(
        items.slice(mid),
        sourceLang,
        targetLang,
        signal,
        context
      );
      return { ...left, ...right };
    }

    // Single-item fallback: use cleaned plain text if JSON was malformed
    const fallbackText = rawContent
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .replace(/^[\s"{}[]+|[\s"{}\]]+$/g, '')
      .trim();
    return { [items[0].id]: fallbackText || items[0].text };
  }

  private readonly femaleVoices = FEMALE_VOICE_SET;
  private readonly maleVoices = MALE_VOICE_SET;

  private inferGenderFromSpeakerName(name: string): 'female' | 'male' | null {
    const n = name.toLowerCase();
    if (
      /\b(kadın|kadin|kız|kiz|anne|abla|teyze|hala|nine|hemşire|hemsire|kraliçe|kralice|prenses|hanım|hanim|bayan|woman|girl|female|mother|mom|sister|aunt|nurse|queen|princess|lady|mrs\.?|ms\.?|miss)\b/i.test(
        n
      )
    ) {
      return 'female';
    }
    if (
      /\b(erkek|adam|baba|abi|ağabey|amca|dayı|dede|kral|prens|bay|man|boy|male|father|dad|brother|uncle|king|prince|mr\.?|sir)\b/i.test(
        n
      )
    ) {
      return 'male';
    }
    return null;
  }

  private normalizeVoiceForGender(
    voice: string,
    gender: 'female' | 'male' | null,
    pitchHz?: number
  ): string {
    const entry = getVoiceEntry(voice);
    const canonical = entry ? entry.id : voice.trim();
    const lower = canonical.toLowerCase();
    if (gender === 'female' && !this.femaleVoices.has(lower)) {
      return pitchHz && pitchHz >= 225 ? 'shimmer' : 'nova';
    }
    if (gender === 'male' && !this.maleVoices.has(lower)) {
      return pitchHz && pitchHz <= 115 ? 'onyx' : 'echo';
    }
    return canonical;
  }

  private parseAnalysisJson(
    rawContent: string,
    itemsById?: Map<string, CharacterAnalysisItem>
  ): { characters: CharacterProfile[]; lines: AnalyzedLineResult[] } | null {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const tryParse = (candidate: string) => {
      try {
        const parsed = JSON.parse(candidate) as {
          characters?: Array<{ name?: string; voice?: string; gender?: string }>;
          lines?: Array<{
            id?: string;
            speaker?: string;
            voice?: string;
            gender?: string;
            speakingStyle?: string;
          }>;
        };
        if (!Array.isArray(parsed?.lines)) return null;
        const validVoices = new Set(ALL_VOICE_CATALOG.map((v) => v.id.toLowerCase()));

        const charGenderMap = new Map<string, 'female' | 'male'>();
        const characters: CharacterProfile[] = (parsed.characters || [])
          .filter((c) => c && typeof c.name === 'string' && c.name.trim().length > 0)
          .map((c) => {
            const name = c.name!.trim();
            const rawGender = String(c.gender || '').toLowerCase();
            const explicitGender: 'female' | 'male' | null =
              rawGender === 'female' || rawGender === 'male'
                ? rawGender
                : this.inferGenderFromSpeakerName(name);
            const rawVoiceInput = String(c.voice || '').trim();
            const rawVoice = validVoices.has(rawVoiceInput.toLowerCase())
              ? (getVoiceEntry(rawVoiceInput)?.id ?? rawVoiceInput)
              : explicitGender === 'male'
                ? 'echo'
                : 'nova';
            const voice = this.normalizeVoiceForGender(rawVoice, explicitGender);
            const finalGender: 'female' | 'male' =
              explicitGender ?? (this.femaleVoices.has(voice.toLowerCase()) ? 'female' : 'male');
            charGenderMap.set(name.toLowerCase(), finalGender);
            return { name, voice, gender: finalGender };
          });

        const lines: AnalyzedLineResult[] = parsed.lines
          .filter((l) => l && typeof l.id === 'string')
          .map((l) => {
            const speaker = (l.speaker || 'Konuşmacı 1').trim();
            const item = itemsById?.get(l.id!);
            const rawGender = String(l.gender || '').toLowerCase();
            const explicitGender: 'female' | 'male' | null =
              rawGender === 'female' || rawGender === 'male'
                ? rawGender
                : charGenderMap.get(speaker.toLowerCase()) ??
                  this.inferGenderFromSpeakerName(speaker) ??
                  null;

            const rawVoiceInput = String(l.voice || '').trim();
            const rawVoice = validVoices.has(rawVoiceInput.toLowerCase())
              ? (getVoiceEntry(rawVoiceInput)?.id ?? rawVoiceInput)
              : explicitGender === 'male'
                ? 'echo'
                : 'nova';
            const voice = this.normalizeVoiceForGender(rawVoice, explicitGender, item?.pitchHz);
            return {
              id: l.id!,
              speaker,
              voice,
              speakingStyle: (l.speakingStyle || 'Speak naturally').trim()
            };
          });
        return { characters, lines };
      } catch {
        return null;
      }
    };

    const direct = tryParse(cleaned);
    if (direct) return direct;

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1');
      const repaired = tryParse(sliced);
      if (repaired) return repaired;
    }

    return null;
  }

  async analyzeCharactersBatch(
    items: CharacterAnalysisItem[],
    knownCharacters: CharacterProfile[],
    signal?: AbortSignal,
    seriesCast?: SeriesCastHint[]
  ): Promise<{ characters: CharacterProfile[]; lines: AnalyzedLineResult[] }> {
    if (items.length === 0) return { characters: knownCharacters, lines: [] };

    const itemsById = new Map(items.map((i) => [i.id, i]));
    const cfg = this.getTranslationConfig();
    const seriesCastRule =
      seriesCast && seriesCast.length > 0
        ? `- SERIES BIBLE CAST RULE: "seriesCast" lists the canonical characters of this series (with aliases, gender, ageGroup, personality, speechStyle, preferredVoice). Strongly prefer matching speakers to their canonical name in "seriesCast" (and reuse their preferredVoice and personality-appropriate speakingStyle) instead of inventing generic labels! `
        : '';

    const userAnalysisPayload: Record<string, unknown> = {
      knownCharacters,
      ...(seriesCast && seriesCast.length > 0 ? { seriesCast } : {}),
      lines: items.map((i) => ({
        id: i.id,
        start: i.start,
        end: i.end,
        text: i.text,
        ...(i.clusterId ? { voiceCluster: i.clusterId } : {}),
        ...(i.matchedSpeaker ? { matchedVoiceprint: i.matchedSpeaker } : {}),
        ...(i.pitchHz && i.pitchHz > 0 ? { pitchHz: Math.round(i.pitchHz) } : {})
      }))
    };

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            `You are an expert dubbing casting director and voice director. ` +
            `Given sequential subtitle lines (with real neural voice-embedding speaker clusters "voiceCluster" and optional acoustic pitch "pitchHz" measured from the original video audio) and already-identified characters, infer WHO is speaking each line, their gender, and whether they are an adult or a child. ` +
            `CRITICAL SPEAKER & GENDER RULES: ` +
            `- VOICE CLUSTER RULE: Lines sharing the same "voiceCluster" (e.g. "SPK_1") were acoustically verified by a 512-dim CAM++ speaker embedding model to be the EXACT SAME PERSON. Always assign the exact same speaker name, gender, and voice to all lines with the same "voiceCluster"! ` +
            `- DISTINCT VOICE CLUSTER RULE: Different "voiceCluster" IDs (e.g. "SPK_1" vs "SPK_2" vs "SPK_3") are acoustically DIFFERENT PEOPLE with distinct voices. NEVER assign the same generic speaker name (like "Erkek 1" or "Kadın 1") to two different "voiceCluster" IDs! Give each distinct cluster its own unique character name (actual name if known, or distinct labels like "Erkek 1", "Erkek 2", "Çocuk Erkek 1", "Kadın 1", "Kız Çocuk 1") and vary their voices ("echo" vs "onyx" vs "fable"; "nova" vs "shimmer" vs "alloy"). ` +
            `- If a line includes "matchedVoiceprint" (matched from a previous episode's saved voiceprint), strongly prefer reusing that exact character name. ` +
            seriesCastRule +
            `- FEMALE voices ONLY: "nova" (natural adult), "shimmer" (young/energetic), "alloy" (calm/neutral), "coral" (warm/friendly), "sage" (mature/wise), "marin" (clear/young), "ballad" (soft/emotional). ` +
            `- MALE voices ONLY: "echo" (warm adult), "onyx" (deep/authoritative), "fable" (young/boy/expressive), "ash" (raspy/strong), "verse" (dynamic/youthful), "cedar" (grounded/mature). ` +
            `- NEVER assign a male voice to a female character, and NEVER assign a female voice to a male character! ` +
            `- DO NOT assume high "pitchHz" means female: boys and young male anime/cartoon characters often have high pitch (>=180Hz). Determine gender and age (adult vs child) primarily from dialogue context, names, family terms, and relationships; use "pitchHz" only as a secondary tone clue (e.g., deeper adult male vs younger boy). ` +
            `Assign each distinct character a consistent name (actual character name if mentioned, or "Kadın 1", "Erkek 1", "Doktor", etc.) and reuse the exact same speaker name and voice from knownCharacters. ` +
            `Also write a concise English TTS delivery instruction ("speakingStyle", 2-6 words, e.g. "Speak calmly and warmly", "Speak urgently and tensely", "Whisper nervously"). ` +
            `Return ONLY raw valid JSON (no markdown fences) in this exact shape: ` +
            `{"characters":[{"name":"Elif","gender":"female","voice":"nova"},{"name":"Kerem","gender":"male","voice":"echo"}],"lines":[{"id":"...","speaker":"Elif","gender":"female","voice":"nova","speakingStyle":"Speak urgently"}]}.`
        },
        {
          role: 'user',
          content: JSON.stringify(userAnalysisPayload)
        }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    }

    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = cfg.provider === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} karakter analizi hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('Karakter analizi yanıtı boş döndü.');
    }

    const parsed = this.parseAnalysisJson(rawContent, itemsById);
    if (parsed) {
      return parsed;
    }

    if (items.length > 1) {
      const mid = Math.ceil(items.length / 2);
      const left = await this.analyzeCharactersBatch(items.slice(0, mid), knownCharacters, signal, seriesCast);
      const mergedKnown = [...knownCharacters];
      for (const c of left.characters) {
        if (!mergedKnown.some((k) => k.name.toLowerCase() === c.name.toLowerCase())) {
          mergedKnown.push(c);
        }
      }
      const right = await this.analyzeCharactersBatch(items.slice(mid), mergedKnown, signal, seriesCast);
      return {
        characters: [...mergedKnown, ...right.characters],
        lines: [...left.lines, ...right.lines]
      };
    }

    return {
      characters: knownCharacters,
      lines: [
        {
          id: items[0].id,
          speaker: knownCharacters[0]?.name || 'Konuşmacı 1',
          voice: knownCharacters[0]?.voice || 'nova',
          speakingStyle: 'Speak naturally'
        }
      ]
    };
  }

  async synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string
  ): Promise<void> {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    const openAiVoices = OPENAI_VOICE_SET;

    const isOpenRouter = ttsProvider === 'openrouter';
    const endpoint = isOpenRouter
      ? 'https://openrouter.ai/api/v1/audio/speech'
      : 'https://api.openai.com/v1/audio/speech';
    const apiKey = isOpenRouter
      ? this.validateAsciiKey(
          ConfigService.get('openRouterToken'),
          'OpenRouter API anahtarı',
          'sk-or-v1-...'
        )
      : this.getOpenAiApiKey();
    const model = isOpenRouter
      ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
      : 'tts-1';

    const isGeminiModel = isOpenRouter && model.toLowerCase().includes('gemini');
    let resolvedVoice: string;
    if (!isOpenRouter) {
      resolvedVoice = resolveOpenAiVoiceForModel(voice, model);
    } else {
      const configuredVoice = (ConfigService.get('openRouterTtsVoice') || '').trim();
      const isOpenAiModelOnOr = model.toLowerCase().startsWith('openai/');
      const segVoice = (voice || '').trim();

      if (isGeminiModel) {
        // Map studio OpenAI or direct Gemini voice IDs to distinct Gemini voices
        resolvedVoice = resolveGeminiVoice(segVoice, configuredVoice || 'Zephyr');
      } else if (isOpenAiModelOnOr) {
        resolvedVoice = segVoice
          ? resolveOpenAiVoiceForModel(segVoice, model)
          : resolveOpenAiVoiceForModel(configuredVoice || 'nova', model);
      } else {
        if (segVoice && !openAiVoices.has(segVoice.toLowerCase())) {
          resolvedVoice = segVoice;
        } else if (configuredVoice) {
          resolvedVoice = configuredVoice;
        } else {
          throw new Error(
            `"${model}" modeli OpenAI ses adlarını (${segVoice || 'nova'}) kabul etmiyor. Lütfen Ayarlar > OpenRouter TTS Voice ID alanına bu model için geçerli bir ses/reference ID girin.`
          );
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    };
    if (isOpenRouter) {
      headers['HTTP-Referer'] = 'https://dubai.local';
      headers['X-Title'] = 'DubAI Studio';
    }

    const wantsPcm = isGeminiModel;
    const responseFormat = wantsPcm ? 'pcm' : 'mp3';
    const globalInstructions = isOpenRouter
      ? (ConfigService.get('openRouterTtsInstructions') || '').trim()
      : '';
    const lineInstructions = (segmentInstructions || '').trim();
    const combinedInstructions = [globalInstructions, lineInstructions].filter(Boolean).join('. ');

    const payload: Record<string, unknown> = {
      model,
      voice: resolvedVoice,
      input: text,
      response_format: responseFormat
    };
    if (combinedInstructions) {
      payload['instructions'] = combinedInstructions;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = isOpenRouter ? 'OpenRouter TTS' : 'OpenAI TTS';
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const audioBuffer = Buffer.from(await response.arrayBuffer());

    if (wantsPcm || contentType.includes('pcm') || contentType.includes('l16')) {
      const tmpPcm = `${outputPath}.pcm`;
      fs.writeFileSync(tmpPcm, audioBuffer);
      try {
        await execFilePromise(
          'ffmpeg',
          ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', tmpPcm, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath],
          { maxBuffer: 10 * 1024 * 1024 }
        );
      } finally {
        if (fs.existsSync(tmpPcm)) {
          fs.unlinkSync(tmpPcm);
        }
      }
    } else {
      fs.writeFileSync(outputPath, audioBuffer);
    }
  }
}
