import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { AiProvider, ConfigService } from './config.service';
import { fetchOpenRouterTtsCatalog } from './setup.service';
import {
  ALL_VOICE_CATALOG,
  FEMALE_VOICE_SET,
  MALE_VOICE_SET,
  OPENAI_VOICE_SET,
  getVoiceEntry,
  resolveGeminiVoice,
  resolveOpenAiVoiceForModel
} from './voice-catalog';
import type {
  EpisodeSharedContext,
  SeriesAnimeTranslationContext
} from './series-brain.service';
import {
  estimateLlmCostUsd,
  estimateTtsCostUsd,
  usageLedger
} from './usage-ledger.service';
import { llmTraceService, type LlmTraceRagInfo } from './llm-trace.service';

const execFilePromise = promisify(execFile);

export interface TranslationInputItem {
  id: string;
  text: string;
  start: number;
  end: number;
  spokenDurationSec?: number;
  speaker?: string;
  speakingStyle?: string;
  gapAfterSec?: number;
}

export interface TranslationContextWindow {
  previous?: Array<{ speaker?: string; delivery?: string; original: string; translated: string }>;
  next?: Array<{ speaker?: string; delivery?: string; original: string }>;
  seriesContext?: SeriesAnimeTranslationContext | null;
  episodeContext?: EpisodeSharedContext | null;
  ragTrace?: LlmTraceRagInfo | null;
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
  volume?: number;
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

export interface GptUsageContext {
  projectId?: string;
  projectName?: string;
  ttsOpOverride?: 'tts' | 'calibrate';
}

interface ChatCompletionUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export class GptService {
  private usageContext: GptUsageContext = {};

  setActiveUsageContext(ctx: GptUsageContext): void {
    this.usageContext = { ...ctx };
  }

  private recordChatUsage(
    op: 'translate' | 'analyze',
    provider: AiProvider,
    model: string,
    units: number,
    usage?: ChatCompletionUsagePayload
  ): {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    costUsd: number;
  } {
    const promptTokens = Number(usage?.prompt_tokens || 0);
    const completionTokens = Number(usage?.completion_tokens || 0);
    const reasoningTokens = Number(usage?.completion_tokens_details?.reasoning_tokens || 0);
    const totalTokens = Number(usage?.total_tokens || promptTokens + completionTokens);

    let costUsd = Number(usage?.cost ?? NaN);
    let isEstimated = false;
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      const est = estimateLlmCostUsd(model, promptTokens, completionTokens);
      costUsd = est.costUsd;
      isEstimated = est.isEstimated;
    }

    usageLedger.record({
      area: 'dubbing',
      op,
      projectId: this.usageContext.projectId,
      projectName: this.usageContext.projectName,
      provider,
      model,
      promptTokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      units,
      unitLabel: 'replik',
      costUsd,
      isEstimated
    });

    return { promptTokens, completionTokens, reasoningTokens, totalTokens, costUsd };
  }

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

  private getTranslationConfig(task?: 'translate' | 'analyze' | 'shorten'): {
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
      const model = ConfigService.resolveOpenRouterModel(task);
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

  getActiveTtsSignature(): { isFreeModel: boolean; isOpenRouter: boolean; cacheSalt: string } {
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
      isOpenRouter,
      cacheSalt: `${ttsProvider}|${model}|${voice}|${instructions}`
    };
  }

  async getActiveTtsReferenceCapability(): Promise<{
    supportsAudioReference: boolean;
    maxAudioReferences: number;
    model: string;
  }> {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    if (ttsProvider !== 'openrouter') {
      return { supportsAudioReference: false, maxAudioReferences: 0, model: 'tts-1' };
    }
    const model = (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim();
    try {
      const catalog = await fetchOpenRouterTtsCatalog(false);
      const found = catalog.find((m) => m.id === model);
      if (found) {
        return {
          supportsAudioReference: found.supportsAudioReference,
          maxAudioReferences: found.maxAudioReferences,
          model
        };
      }
    } catch {
      // Offline fallback: infer known stateless audio-reference model families
      const lower = model.toLowerCase();
      if (
        lower.startsWith('fish-audio/') ||
        lower.includes('qwen-audio-3.1-tts-next') ||
        lower.startsWith('bytedance-seed/seed-audio') ||
        lower.startsWith('heygen/heygen-voice')
      ) {
        return {
          supportsAudioReference: true,
          maxAudioReferences: lower.includes('qwen-audio-3.1-tts-next') || lower.includes('seed-audio') ? 3 : 1,
          model
        };
      }
    }
    return { supportsAudioReference: false, maxAudioReferences: 0, model };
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

  private buildEpisodePrefixBlock(ep?: EpisodeSharedContext | null): string {
    if (!ep) return '';
    const parts: string[] = [];
    if (ep.episodeKey || ep.episodeTitle || ep.adaptationRaw) {
      parts.push(
        `EPISODE BLUEPRINT (${ep.seriesName}${ep.episodeKey ? ` · ${ep.episodeKey}` : ''}${ep.episodeTitle ? ` — ${ep.episodeTitle}` : ''}${ep.adaptationRaw ? ` · Source: ${ep.adaptationRaw}` : ''}):`
      );
    }
    if (ep.plot) {
      parts.push(`Episode Plot Summary: ${ep.plot}`);
    }
    if (ep.episodeCharacters && ep.episodeCharacters.length > 0) {
      const charLines = ep.episodeCharacters.slice(0, 18).map((c) => {
        const rels = c.relations?.length
          ? ` | Relations: ${c.relations.map((r) => `${r.relation}→${r.targetName}`).join(', ')}`
          : '';
        const trait = c.personality || c.summary || '';
        return `- ${c.name} (${c.gender})${trait ? `: ${trait}` : ''}${rels}`;
      });
      parts.push(`Episode Cast Priority Hints (not exclusive — extras/OP/ED/dual-voice protagonist still apply):\n${charLines.join('\n')}`);
    }
    if (ep.lnContextText && ep.lnContextText.trim().length > 0) {
      parts.push(
        `CONTINUOUS LIGHT NOVEL REFERENCE FOR THIS EPISODE:\n` +
          `STRICT BOUNDARY RULE: Use this Light Novel excerpt ONLY as narrative context for speaker identity, relationships, inner monologue vs spoken dialogue, and emotional delivery. ` +
          `NEVER invent or add dialogue that is not present in the provided subtitle "items", and ALWAYS strictly obey each item's "maxChars" duration budget.\n` +
          ep.lnContextText
      );
    }
    return parts.join('\n\n').trim();
  }

  private buildSystemMessage(
    baseSystemPrompt: string,
    ep: EpisodeSharedContext | null | undefined,
    provider: AiProvider,
    model: string
  ): { role: 'system'; content: unknown } {
    const prefix = this.buildEpisodePrefixBlock(ep);
    if (!prefix) {
      return { role: 'system', content: baseSystemPrompt };
    }
    // Use explicit ephemeral cache_control on OpenRouter Anthropic & Gemini models for shared episode LN prefix
    const enablePromptCache = ConfigService.getStudioSettings().rag.enablePromptCache;
    const low = (model || '').toLowerCase();
    const supportsCacheControl =
      enablePromptCache &&
      provider === 'openrouter' &&
      (low.startsWith('anthropic/') || low.startsWith('google/gemini'));
    if (supportsCacheControl) {
      return {
        role: 'system',
        content: [
          { type: 'text', text: prefix, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: baseSystemPrompt }
        ]
      };
    }
    return {
      role: 'system',
      content: `${prefix}\n\n${baseSystemPrompt}`
    };
  }

  async translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal,
    context?: TranslationContextWindow
  ): Promise<Record<string, string>> {
    if (items.length === 0) return {};

    const cfg = this.getTranslationConfig('translate');
    const translationSettings = ConfigService.getStudioSettings().translation;
    const srcName = LANG_NAMES[sourceLang] || sourceLang;
    const dstName = LANG_NAMES[targetLang] || targetLang;

    const activeRules = ConfigService.getTranslationRules().filter((r) => r.enabled);
    const hasDurationBudget = activeRules.some((r) => r.id === 'duration-budget');

    const payload = items.map((item) => {
      const effectiveDur =
        item.spokenDurationSec && item.spokenDurationSec > 0
          ? item.spokenDurationSec
          : item.end - item.start;
      const durationSec = Math.max(0.5, Math.round(effectiveDur * 10) / 10);
      return {
        id: item.id,
        ...(item.speaker ? { speaker: item.speaker } : {}),
        ...(item.speakingStyle ? { delivery: item.speakingStyle } : {}),
        durationSec,
        ...(hasDurationBudget
          ? { maxChars: Math.max(8, Math.round(durationSec * translationSettings.charsPerSecTarget)) }
          : {}),
        ...(item.gapAfterSec !== undefined && item.gapAfterSec <= 0.65
          ? { continuesNext: true }
          : {}),
        text: item.text
      };
    });

    const trOnlyRuleIds = new Set(['tr-natural-dub', 'honorifics-strip']);
    const applicableRules = activeRules.filter(
      (r) => targetLang === 'tr' || !trOnlyRuleIds.has(r.id)
    );
    const customRulesBlock = applicableRules
      .map((r, idx) => `${idx + 2}) [${r.title.toUpperCase()}]: ${r.promptText}`)
      .join(' ');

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

    const hasSpeakerOrDelivery = items.some((i) => Boolean(i.speaker?.trim() || i.speakingStyle?.trim()));
    const characterDeliveryRule = hasSpeakerOrDelivery
      ? ` CHARACTER VOICE & EMOTIONAL DELIVERY RULE: Each item may include "speaker" (confirmed character) and "delivery" (the exact vocal/emotional direction that will also drive TTS voice acting, e.g. "Whisper nervously", "Shout angrily", "Sarcastic inner monologue"). Match each character's distinct persona, age, social status, and sen/siz register using the Episode Blueprint/Wiki/LN context (e.g., distinguish mature/wry adult inner monologue vs polite/youthful child spoken lines; proud/blunt noble vs respectful servant). Reflect the "delivery" emotion directly in wording, cadence, and punctuation ("...", sharp short phrasing for anger/panic, softer phrasing for whispers) so the script and TTS delivery reinforce each other seamlessly.`
      : '';

    const seriesBrainRule = context?.seriesContext
      ? ` SERIES WIKI & LIGHT NOVEL LORE RULE: When "seriesContext" is provided, use "seriesContext.characters" (Wiki gender, personality, summary, and relations) to choose natural tone, register, and formality, and read "seriesContext.ragPassages" for emotional subtext.`
      : '';

    const systemPrompt =
      `You are a senior audiovisual dubbing dialogue director and script adapter adapting from ${srcName} into genuinely natural, idiomatic spoken ${dstName} for professional voice acting. ` +
      `Rules: ` +
      `1) Read the whole scene (including optional previousContext and nextContext) for full narrative coherence, emotional subtext, sarcasm/irony, recurring names/terms, tone, and register before adapting. Translate ONLY the "items" array (never include previousContext or nextContext in your output). Escape double quotes cleanly. ` +
      (customRulesBlock ? `${customRulesBlock} ` : '') +
      characterDeliveryRule +
      seriesBrainRule +
      ` Return ONLY raw valid JSON (no markdown fences, no commentary) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`;
    const userPayloadStr = JSON.stringify(userPayload);
    const activeRuleSummary = applicableRules.map((r) => ({ id: r.id, title: r.title }));
    const startedAt = Date.now();

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: translationSettings.translateTemperature,
      messages: [
        this.buildSystemMessage(systemPrompt, context?.episodeContext, cfg.provider, cfg.model),
        { role: 'user', content: userPayloadStr }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    } else if (cfg.provider === 'openrouter') {
      body['usage'] = { include: true };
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
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'translate',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        activeRules: activeRuleSummary,
        rag: context?.ragTrace ?? undefined,
        contextCounts: {
          previous: context?.previous?.length ?? 0,
          next: context?.next?.length ?? 0
        },
        systemPrompt,
        userPayload: userPayloadStr,
        error: `${label} (${response.status}): ${errText.slice(0, 500)}`,
        latencyMs: Date.now() - startedAt
      });
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} çeviri hatası (${response.status}): ${errText.slice(0, 500)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: ChatCompletionUsagePayload;
    };
    const usageMetrics = this.recordChatUsage('translate', cfg.provider, cfg.model, items.length, data.usage);
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'translate',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        activeRules: activeRuleSummary,
        rag: context?.ragTrace ?? undefined,
        contextCounts: {
          previous: context?.previous?.length ?? 0,
          next: context?.next?.length ?? 0
        },
        systemPrompt,
        userPayload: userPayloadStr,
        error: 'Çeviri yanıtı boş döndü.',
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      throw new Error('Çeviri yanıtı boş döndü.');
    }

    const parsed = this.parseTranslationJson(rawContent);
    if (parsed) {
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'translate',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        activeRules: activeRuleSummary,
        rag: context?.ragTrace ?? undefined,
        contextCounts: {
          previous: context?.previous?.length ?? 0,
          next: context?.next?.length ?? 0
        },
        systemPrompt,
        userPayload: userPayloadStr,
        rawResponse: rawContent,
        savedOutputs: parsed,
        fallbackUsed: false,
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      return parsed;
    }

    // If model returned malformed JSON on a multi-item batch, split in half and retry automatically
    if (items.length > 1) {
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'translate',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        activeRules: activeRuleSummary,
        rag: context?.ragTrace ?? undefined,
        contextCounts: {
          previous: context?.previous?.length ?? 0,
          next: context?.next?.length ?? 0
        },
        systemPrompt,
        userPayload: userPayloadStr,
        rawResponse: rawContent,
        fallbackUsed: true,
        error: 'Malformed JSON — batch ikiye bölünüp yeniden denendi.',
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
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
    const fallbackResult = { [items[0].id]: fallbackText || items[0].text };
    llmTraceService.record({
      projectId: this.usageContext.projectId || '_global',
      projectName: this.usageContext.projectName,
      stage: 'translate',
      provider: cfg.provider,
      model: cfg.model,
      segmentIds: items.map((i) => i.id),
      batchSize: items.length,
      activeRules: activeRuleSummary,
      rag: context?.ragTrace ?? undefined,
      contextCounts: {
        previous: context?.previous?.length ?? 0,
        next: context?.next?.length ?? 0
      },
      systemPrompt,
      userPayload: userPayloadStr,
      rawResponse: rawContent,
      savedOutputs: fallbackResult,
      fallbackUsed: true,
      ...usageMetrics,
      latencyMs: Date.now() - startedAt
    });
    return fallbackResult;
  }

  async shortenClippedBatch(
    items: Array<{
      id: string;
      originalText: string;
      currentText: string;
      durationSec: number;
      trimmedSec: number;
      tempo: number;
      targetMaxChars: number;
      speaker?: string;
    }>,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<Record<string, string>> {
    if (items.length === 0) return {};

    const cfg = this.getTranslationConfig('shorten');
    const studio = ConfigService.getStudioSettings();
    const dstName = LANG_NAMES[targetLang] || targetLang;

    const payload = items.map((it) => ({
      id: it.id,
      ...(it.speaker ? { speaker: it.speaker } : {}),
      original: it.originalText,
      currentDub: it.currentText,
      currentChars: it.currentText.length,
      targetMaxChars: it.targetMaxChars,
      overflowSec: it.trimmedSec
    }));

    const systemPrompt =
      `You are a senior ${dstName} dubbing script editor tightening lines that were clipped during TTS playback. ` +
      `Each item's "currentDub" exceeded its time slot by "overflowSec" seconds even at ${studio.dubbing.maxTtsSpeed}x speed. ` +
      `Rewrite each "currentDub" into a SHORTER, punchier, completely natural spoken ${dstName} line that fits at or below "targetMaxChars" characters while preserving the exact core meaning, emotion, and sen/siz register. ` +
      `Drop redundant pronouns, filler words, and verbose phrasing. Never leave a line longer than "currentChars". ` +
      `Return ONLY raw valid JSON (no markdown fences) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`;
    const userPayloadStr = JSON.stringify({ items: payload });
    const startedAt = Date.now();

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: studio.translation.shortenTemperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPayloadStr }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    } else if (cfg.provider === 'openrouter') {
      body['usage'] = { include: true };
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
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'shorten',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        systemPrompt,
        userPayload: userPayloadStr,
        error: `${label} (${response.status}): ${errText.slice(0, 220)}`,
        latencyMs: Date.now() - startedAt
      });
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} kısaltma hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const usageMetrics = this.recordChatUsage('translate', cfg.provider, cfg.model, items.length, json.usage);

    const rawContent = json.choices?.[0]?.message?.content || '';
    const parsed = this.parseTranslationJson(rawContent);
    llmTraceService.record({
      projectId: this.usageContext.projectId || '_global',
      projectName: this.usageContext.projectName,
      stage: 'shorten',
      provider: cfg.provider,
      model: cfg.model,
      segmentIds: items.map((i) => i.id),
      batchSize: items.length,
      systemPrompt,
      userPayload: userPayloadStr,
      rawResponse: rawContent,
      savedOutputs: parsed || {},
      fallbackUsed: !parsed,
      ...usageMetrics,
      latencyMs: Date.now() - startedAt
    });
    return parsed || {};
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
    itemsById?: Map<string, CharacterAnalysisItem>,
    skipSpeakingStyle = false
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
              speakingStyle: skipSpeakingStyle
                ? ''
                : (l.speakingStyle || 'Speak naturally').trim()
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
    seriesCast?: SeriesCastHint[],
    ragContext?: {
      ragPassages?: Array<{ docTitle: string; text: string }>;
      previousLines?: Array<{ speaker: string; text: string }>;
      episodeContext?: EpisodeSharedContext | null;
      ragTrace?: LlmTraceRagInfo | null;
      skipSpeakingStyle?: boolean;
      camMode?: 'full' | 'hint-only' | 'off';
    }
  ): Promise<{ characters: CharacterProfile[]; lines: AnalyzedLineResult[] }> {
    if (items.length === 0) return { characters: knownCharacters, lines: [] };

    const skipSpeakingStyle = Boolean(ragContext?.skipSpeakingStyle);

    const itemsById = new Map(items.map((i) => [i.id, i]));
    const cfg = this.getTranslationConfig('analyze');
    const hasRag = !!(ragContext?.ragPassages && ragContext.ragPassages.length > 0);
    const hasPrev = !!(ragContext?.previousLines && ragContext.previousLines.length > 0);
    const seriesCastRule =
      seriesCast && seriesCast.length > 0
        ? `- SERIES WIKI CAST & LN RAG RULE (CRITICAL): "seriesCast" lists the canonical characters of this series (with aliases, gender, ageGroup, personality, speechStyle, preferredVoice). ` +
          (hasRag
            ? `"ragPassages" contains matching Light Novel excerpts from the exact scene being analyzed — READ THEM CAREFULLY to identify who says each line, who is speaking in flashbacks/letters, and which lines are inner monologue vs spoken dialogue! `
            : '') +
          `ALWAYS match speakers to their canonical name in "seriesCast" (or concise canonical first name consistent with "knownCharacters", e.g. "Paul", "Zenith", "Lilia", "Sylphie", "Roxy", "Ghislaine", "Adult Rudeus", "Child Rudeus") instead of generic labels like "Erkek 1" or "Kadın 1" whenever the character can be inferred from dialogue, names, relationships, or LN RAG! `
        : '';
    const nonDialogueRule =
      `- SONGS & META LINES RULE: Label opening/ending song lyrics as "OP" or "ED", and episode title / next-episode preview lines as "Anlatıcı" — never misattribute songs or previews to a story character. ` +
      `- DUAL-VOICE PROTAGONIST RULE: If a protagonist has a distinct adult inner monologue voice vs child spoken voice (different voiceCluster/pitchHz and reflective narration vs direct dialogue), distinguish them cleanly (e.g. "Adult Rudeus" vs "Child Rudeus"). `;

    const userAnalysisPayload: Record<string, unknown> = {
      knownCharacters,
      ...(seriesCast && seriesCast.length > 0 ? { seriesCast } : {}),
      ...(hasRag ? { ragPassages: ragContext!.ragPassages } : {}),
      ...(hasPrev ? { previousLines: ragContext!.previousLines } : {}),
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

    const camMode = ragContext?.camMode || 'full';
    const acousticRules =
      camMode === 'off'
        ? `- SPEAKER CONSISTENCY: Use the Light Novel / episode context, previousLines, dialogue flow, who is being addressed, and who is physically present in the scene to identify every speaker accurately. `
        : camMode === 'hint-only'
          ? `- PRIORITY HIERARCHY (CRITICAL): Dialogue logic, who is being addressed, and the Light Novel / Episode scene context ALWAYS OUTRANK acoustic hints ("voiceCluster", "matchedVoiceprint", "pitchHz"). ` +
            `- NOISY ACOUSTIC HINTS: "voiceCluster" and "matchedVoiceprint" are OPTIONAL, NOISY audio hints that frequently misclassify short lines (<1.5s), shouting/emotional lines, group/chorus lines (like "Happy birthday!"), or lines with background music. ` +
            `NEVER blindly copy "voiceCluster" or "matchedVoiceprint" when it contradicts the scene! (e.g. Nobody calls themselves "Young Master Rudeus" or wishes themselves "Happy birthday"; NEVER assign a character who is not physically present in this scene/episode just because "matchedVoiceprint" suggests them!) ` +
            `Use "voiceCluster" / "matchedVoiceprint" / "pitchHz" ONLY as secondary tie-breakers when dialogue and LN context alone leave two plausible speakers in the scene. `
          : `- PRIORITY HIERARCHY (CRITICAL): Dialogue logic, who is being addressed, and the Light Novel / Episode scene context ALWAYS OUTRANK acoustic hints when they clearly contradict (e.g. nobody addresses themselves as "Young Master" or wishes themselves "Happy birthday", and NEVER assign a character absent from the scene just because "matchedVoiceprint" matched them on a short/noisy clip). ` +
            `- VOICE CLUSTER HINT: Lines sharing the same "voiceCluster" (e.g. "SPK_1") usually belong to the same speaker on clean lines, and different clusters usually indicate different speakers — use them to keep consistent speaker names/voices when consistent with the scene, but override them whenever LN context or dialogue logic proves otherwise. ` +
            `- If "matchedVoiceprint" suggests a character who IS present in the current scene, prefer reusing that canonical name; ignore it if that character is absent from the scene or is a generic label. `;

    const systemPrompt =
      `You are an expert dubbing casting director and voice director. ` +
      `Given sequential subtitle lines (with optional acoustic hints "voiceCluster", "matchedVoiceprint", and "pitchHz") and already-identified characters, infer WHO is speaking each line, their gender, and whether they are an adult or a child. ` +
      `CRITICAL SPEAKER & GENDER RULES: ` +
      acousticRules +
      seriesCastRule +
      nonDialogueRule +
      `- FEMALE voices ONLY: "nova" (natural adult), "shimmer" (young/energetic), "alloy" (calm/neutral), "coral" (warm/friendly), "sage" (mature/wise), "marin" (clear/young), "ballad" (soft/emotional). ` +
      `- MALE voices ONLY: "echo" (warm adult), "onyx" (deep/authoritative), "fable" (young/boy/expressive), "ash" (raspy/strong), "verse" (dynamic/youthful), "cedar" (grounded/mature). ` +
      `- NEVER assign a male voice to a female character, and NEVER assign a female voice to a male character! ` +
      `- DO NOT assume high "pitchHz" means female: boys and young male anime/cartoon characters often have high pitch (>=180Hz). Determine gender and age (adult vs child) primarily from dialogue context, names, family terms, and relationships; use "pitchHz" only as a secondary tone clue (e.g., deeper adult male vs younger boy). ` +
      `Assign each distinct character a consistent name (actual character name if mentioned or inferred from Wiki/RAG, or "Kadın 1", "Erkek 1", "Doktor", etc. only for truly unnamed extras) and reuse the exact same speaker name and voice from knownCharacters. ` +
      (skipSpeakingStyle
        ? ''
        : `Also write a vivid, scene-specific English delivery instruction ("speakingStyle", 3-7 words) that guides BOTH dialogue adaptation and TTS voice acting — specify emotion, vocal intensity, and mode (inner monologue vs spoken) whenever relevant (e.g. "Calm, sarcastic inner monologue", "Shout indignantly with noble pride", "Whisper nervously, hesitating", "Speak warmly and reassuringly"). Avoid generic "Speak naturally" when emotion or subtext is clear from the scene or Light Novel. `) +
      `Return ONLY raw valid JSON (no markdown fences) in this exact shape: ` +
      (skipSpeakingStyle
        ? `{"characters":[{"name":"Elif","gender":"female","voice":"nova"},{"name":"Kerem","gender":"male","voice":"echo"}],"lines":[{"id":"...","speaker":"Elif","gender":"female","voice":"nova"}]}.`
        : `{"characters":[{"name":"Elif","gender":"female","voice":"nova"},{"name":"Kerem","gender":"male","voice":"echo"}],"lines":[{"id":"...","speaker":"Elif","gender":"female","voice":"nova","speakingStyle":"Speak urgently"}]}.`);
    const userPayloadStr = JSON.stringify(userAnalysisPayload);
    const startedAt = Date.now();
    const analyzeContextCounts = {
      previous: ragContext?.previousLines?.length ?? 0,
      knownCharacters: knownCharacters.length,
      seriesCast: seriesCast?.length ?? 0
    };

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: ConfigService.getStudioSettings().translation.analyzeTemperature,
      messages: [
        this.buildSystemMessage(systemPrompt, ragContext?.episodeContext, cfg.provider, cfg.model),
        { role: 'user', content: userPayloadStr }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    } else if (cfg.provider === 'openrouter') {
      body['usage'] = { include: true };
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
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'analyze',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        rag: ragContext?.ragTrace ?? undefined,
        contextCounts: analyzeContextCounts,
        systemPrompt,
        userPayload: userPayloadStr,
        error: `${label} (${response.status}): ${errText.slice(0, 500)}`,
        latencyMs: Date.now() - startedAt
      });
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} karakter analizi hatası (${response.status}): ${errText.slice(0, 500)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: ChatCompletionUsagePayload;
    };
    const usageMetrics = this.recordChatUsage('analyze', cfg.provider, cfg.model, items.length, data.usage);
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'analyze',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        rag: ragContext?.ragTrace ?? undefined,
        contextCounts: analyzeContextCounts,
        systemPrompt,
        userPayload: userPayloadStr,
        error: 'Karakter analizi yanıtı boş döndü.',
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      throw new Error('Karakter analizi yanıtı boş döndü.');
    }

    const parsed = this.parseAnalysisJson(rawContent, itemsById, skipSpeakingStyle);
    if (parsed) {
      const savedBySeg: Record<string, unknown> = {};
      for (const line of parsed.lines) {
        savedBySeg[line.id] = {
          speaker: line.speaker,
          voice: line.voice,
          speakingStyle: line.speakingStyle
        };
      }
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'analyze',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        rag: ragContext?.ragTrace ?? undefined,
        contextCounts: analyzeContextCounts,
        systemPrompt,
        userPayload: userPayloadStr,
        rawResponse: rawContent,
        savedOutputs: savedBySeg,
        fallbackUsed: false,
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      return parsed;
    }

    if (items.length > 1) {
      llmTraceService.record({
        projectId: this.usageContext.projectId || '_global',
        projectName: this.usageContext.projectName,
        stage: 'analyze',
        provider: cfg.provider,
        model: cfg.model,
        segmentIds: items.map((i) => i.id),
        batchSize: items.length,
        rag: ragContext?.ragTrace ?? undefined,
        contextCounts: analyzeContextCounts,
        systemPrompt,
        userPayload: userPayloadStr,
        rawResponse: rawContent,
        fallbackUsed: true,
        error: 'Malformed JSON — batch ikiye bölünüp yeniden denendi.',
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      const mid = Math.ceil(items.length / 2);
      const left = await this.analyzeCharactersBatch(items.slice(0, mid), knownCharacters, signal, seriesCast, ragContext);
      const mergedKnown = [...knownCharacters];
      for (const c of left.characters) {
        if (!mergedKnown.some((k) => k.name.toLowerCase() === c.name.toLowerCase())) {
          mergedKnown.push(c);
        }
      }
      const right = await this.analyzeCharactersBatch(items.slice(mid), mergedKnown, signal, seriesCast, ragContext);
      return {
        characters: [...mergedKnown, ...right.characters],
        lines: [...left.lines, ...right.lines]
      };
    }

    const fallbackLine: AnalyzedLineResult = {
      id: items[0].id,
      speaker: knownCharacters[0]?.name || 'Konuşmacı 1',
      voice: knownCharacters[0]?.voice || 'nova',
      speakingStyle: skipSpeakingStyle ? '' : 'Speak naturally'
    };
    llmTraceService.record({
      projectId: this.usageContext.projectId || '_global',
      projectName: this.usageContext.projectName,
      stage: 'analyze',
      provider: cfg.provider,
      model: cfg.model,
      segmentIds: items.map((i) => i.id),
      batchSize: items.length,
      rag: ragContext?.ragTrace ?? undefined,
      contextCounts: analyzeContextCounts,
      systemPrompt,
      userPayload: userPayloadStr,
      rawResponse: rawContent,
      savedOutputs: { [fallbackLine.id]: fallbackLine },
      fallbackUsed: true,
      ...usageMetrics,
      latencyMs: Date.now() - startedAt
    });
    return {
      characters: knownCharacters,
      lines: [fallbackLine]
    };
  }

  async synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string,
    referenceAudioPaths?: Array<string | { path: string; text?: string }>,
    forceInstructions = false
  ): Promise<void> {
    const studio = ConfigService.getStudioSettings();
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

    // Check dynamic reference-audio (stateless voice cloning) capability
    const refCap = isOpenRouter ? await this.getActiveTtsReferenceCapability() : { supportsAudioReference: false, maxAudioReferences: 0, model };
    let inputReferences: Array<
      | { type: 'input_audio'; input_audio: { data: string; format: string } }
      | { type: 'text'; text: string }
    > = [];
    if (isOpenRouter && referenceAudioPaths && referenceAudioPaths.length > 0 && refCap.supportsAudioReference && refCap.maxAudioReferences > 0) {
      const effectiveMaxRefs = Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount);
      const usableRefs = referenceAudioPaths
        .map((r) => (typeof r === 'string' ? { path: r, text: undefined } : r))
        .filter((r) => r.path && fs.existsSync(r.path) && fs.statSync(r.path).size >= 4096)
        .slice(0, effectiveMaxRefs);
      for (const ref of usableRefs) {
        const ext = path.extname(ref.path).toLowerCase();
        const format = ext === '.mp3' ? 'mp3' : ext === '.ogg' ? 'ogg' : 'wav';
        const b64 = fs.readFileSync(ref.path).toString('base64');
        inputReferences.push({
          type: 'input_audio',
          input_audio: { data: `data:audio/${format === 'mp3' ? 'mpeg' : format};base64,${b64}`, format }
        });
        if (studio.dubbing.sendRefTranscriptText && ref.text && ref.text.trim()) {
          inputReferences.push({
            type: 'text',
            text: ref.text.trim()
          });
        }
      }
    }

    const isGeminiModel = isOpenRouter && model.toLowerCase().includes('gemini');
    const isKnownStudioVoice = (v: string): boolean => {
      const low = v.toLowerCase();
      return openAiVoices.has(low) || ALL_VOICE_CATALOG.some((e) => e.id.toLowerCase() === low);
    };
    let resolvedVoice: string | undefined;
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
      } else if (inputReferences.length > 0) {
        // OpenRouter stateless voice cloning: voice and input_references are mutually exclusive.
        resolvedVoice = undefined;
      } else if (refCap.supportsAudioReference) {
        // Fish Audio / Qwen Next / Seed Audio / HeyGen accept requests without voice.
        // Never forward OpenAI/Gemini preset names (like 'Zephyr' or 'fable') as Fish Audio reference_id!
        if (configuredVoice && !isKnownStudioVoice(configuredVoice)) {
          resolvedVoice = configuredVoice;
        } else {
          resolvedVoice = undefined;
        }
      } else {
        if (segVoice && !openAiVoices.has(segVoice.toLowerCase())) {
          resolvedVoice = segVoice;
        } else if (configuredVoice) {
          resolvedVoice = configuredVoice;
        } else {
          throw new Error(
            `"${model}" modeli OpenAI ses adlarını (${segVoice || 'nova'}) kabul etmiyor. Lütfen Ayarlar > OpenRouter TTS Voice ID alanına bu model için geçerli bir ses/reference ID girin veya referans ses klibi içeren bir video kullanın.`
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
      input: text,
      response_format: responseFormat
    };
    if (resolvedVoice) {
      payload['voice'] = resolvedVoice;
    }
    if (inputReferences.length > 0) {
      payload['input_references'] = inputReferences;
    }
    const allowInstructions =
      inputReferences.length === 0 || studio.dubbing.sendInstructionsWithRef || Boolean(forceInstructions);
    if (combinedInstructions && allowInstructions) {
      payload['instructions'] = combinedInstructions;
    }

    if (isOpenRouter) {
      console.log(
        `[DubAI TTS] model=${model} voice=${resolvedVoice ?? '(none)'} refs=${inputReferences.length} refCap=${refCap.supportsAudioReference}`
      );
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
      // If provider rejected reference audio (HTTP 400), fall back gracefully without reference cloning instead of aborting the whole dub
      if (
        response.status === 400 &&
        inputReferences.length > 0 &&
        /reference\s*audio/i.test(errText)
      ) {
        console.warn('[GptService] Reference audio rejected by TTS provider, retrying without input_references.');
        return this.synthesizeSpeech(text, voice, outputPath, signal, segmentInstructions, undefined, forceInstructions);
      }
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} hatası (${response.status}): ${errText.slice(0, 500)}`);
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

    const ttsOp = this.usageContext.ttsOpOverride || 'tts';
    const headerCostRaw =
      response.headers.get('x-openrouter-cost') ||
      response.headers.get('x-usage-cost') ||
      response.headers.get('x-cost-usd');
    const headerCost = headerCostRaw !== null ? Number(headerCostRaw) : NaN;
    let recordedCostUsd: number;
    let recordedIsEstimated: boolean;
    if (Number.isFinite(headerCost) && headerCost >= 0) {
      recordedCostUsd = headerCost;
      recordedIsEstimated = false;
    } else {
      let catalogPricePerM: number | null = null;
      if (isOpenRouter) {
        try {
          const catalog = await fetchOpenRouterTtsCatalog(false);
          catalogPricePerM =
            catalog.find((m) => m.id.toLowerCase() === model.toLowerCase())?.pricePerMillionChars ?? null;
        } catch {
          catalogPricePerM = null;
        }
      }
      const est = estimateTtsCostUsd(model, text.length, catalogPricePerM);
      recordedCostUsd = est.costUsd;
      recordedIsEstimated = est.isEstimated;
    }
    usageLedger.record({
      area: 'dubbing',
      op: ttsOp,
      projectId: this.usageContext.projectId,
      projectName: this.usageContext.projectName,
      provider: isOpenRouter ? 'openrouter' : 'openai',
      model,
      units: 1,
      unitLabel: ttsOp === 'calibrate' ? 'ses' : 'replik',
      chars: text.length,
      costUsd: recordedCostUsd,
      isEstimated: recordedIsEstimated
    });
  }
}
