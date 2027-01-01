import { ConfigService, type AiProvider } from '../../services/config.service';
import { llmTraceService, type LlmTraceEntry } from '../../services/llm-trace.service';
import {
  normalizeSeriesNotes,
  type EpisodeSharedContext
} from '../../services/series-brain.service';
import { estimateLlmCostUsd, usageLedger } from '../../services/usage-ledger.service';
import { ALL_VOICE_CATALOG, OPENAI_VOICE_CATALOG, FEMALE_VOICE_SET, MALE_VOICE_SET, getVoiceEntry } from '../../services/voice-catalog';
import { formatEpisodeBriefForPrompt, type EpisodeReconChatRequest, type ReconAssistantMessage } from '../dubbing/episode-recon.service';
import {
  LANG_NAMES,
  RateLimitError,
  type AnalyzedLineResult,
  type CharacterAnalysisContext,
  type CharacterAnalysisItem,
  type CharacterProfile,
  type ChatCompletionUsagePayload,
  type CombinedBatchContext,
  type CombinedBatchItem,
  type CombinedLineResult,
  type GptUsageContext,
  type SeriesCastHint,
  type ShortenInputItem,
  type TranslationContextWindow,
  type TranslationInputItem
} from './ai.types';

export function validateAsciiKey(rawKey: string | undefined, label: string, prefixHint: string): string {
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

export function getOpenAiApiKey(): string {
  return validateAsciiKey(ConfigService.get('gptToken'), 'OpenAI API anahtarı', 'sk-...');
}

export function parseRetryAfterMs(response: Response, errText: string): number {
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

export function formatSeriesNotesBlock(notes?: string | null): string {
  const clean = normalizeSeriesNotes(notes);
  if (!clean) return '';
  return (
    `SERIES USER NOTES (HIGHEST PRIORITY — ALWAYS OBEY FOR TERMINOLOGY, ADDRESSING, SPEAKER IDENTITY, AND TONE):\n` +
    clean
  );
}

export function buildSharedContextPrefixBlock(
  ep?: EpisodeSharedContext | null,
  explicitSeriesNotes?: string | null
): string {
  const parts: string[] = [];
  const notesBlock = formatSeriesNotesBlock(explicitSeriesNotes ?? ep?.seriesNotes);
  if (notesBlock) {
    parts.push(notesBlock);
  }
  if (!ep) return parts.join('\n\n').trim();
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
    parts.push(
      `Episode Cast Priority Hints (not exclusive — extras/OP/ED/dual-voice protagonist still apply):\n${charLines.join('\n')}`
    );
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

// Short calls can have a measurable F0 even when they are too short for speaker matching.
function speakerHints(item: CharacterAnalysisItem) {
  const duration = item.end - item.start;
  const reliable = Number.isFinite(duration) && duration >= 1.6;
  const pitch = item.pitchHz;
  const pitchHz = pitch && Number.isFinite(pitch) && pitch > 0 ? Math.round(pitch) : undefined;
  const genderHint = item.audioGenderHint && item.audioGenderHint !== 'uncertain'
    ? item.audioGenderHint
    : !pitchHz ? undefined : pitchHz >= 210 ? 'female or child' : pitchHz <= 140 ? 'possibly adult male' : 'uncertain';
  return {
    voiceCluster: reliable ? item.clusterId : undefined,
    pitchHz, genderHint,
    matchedVoiceprint: reliable ? item.matchedSpeaker : undefined
  };
}

const pitchGuidance = 'Use pitchHz and genderHint only as weak tie-breakers, including for short calls without a voiceCluster. High voices can also be boys. Never assign gender from pitch alone.';

export class LlmClientService {
  constructor(private readonly getUsageContext: () => GptUsageContext) {}

  private recordChatUsage(
    op: 'translate' | 'analyze' | 'combined',
    provider: AiProvider,
    model: string,
    units: number,
    usage?: ChatCompletionUsagePayload,
    usageContext = this.getUsageContext()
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
      projectId: usageContext.projectId,
      projectName: usageContext.projectName,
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

  private getTranslationConfig(task?: 'translate' | 'analyze' | 'shorten'): {
    provider: AiProvider;
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } {
    const provider: AiProvider = ConfigService.get('aiProvider') || 'openai';

    if (provider === 'openrouter') {
      const apiKey = validateAsciiKey(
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
      apiKey: getOpenAiApiKey(),
      model: 'gpt-4o-mini',
      extraHeaders: {}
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

  private buildEpisodePrefixBlock(
    ep?: EpisodeSharedContext | null,
    explicitSeriesNotes?: string | null
  ): string {
    return buildSharedContextPrefixBlock(ep, explicitSeriesNotes);
  }

  private buildSystemMessage(
    baseSystemPrompt: string,
    ep: EpisodeSharedContext | null | undefined,
    provider: AiProvider,
    model: string,
    explicitSeriesNotes?: string | null
  ): { role: 'system'; content: unknown } {
    const prefix = this.buildEpisodePrefixBlock(ep, explicitSeriesNotes);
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

  requestEpisodeReconChat(request: EpisodeReconChatRequest): Promise<ReconAssistantMessage> {
    return this.requestEpisodeChat('analyze', request, [], ConfigService.getStudioSettings().translation.analyzeTemperature);
  }

  private async requestEpisodeChat(
    stage: 'analyze' | 'combined',
    { messages, tools, tool_choice, signal }: EpisodeReconChatRequest,
    segmentIds: string[],
    temperature: number,
    traceContext?: Pick<LlmTraceEntry, 'activeRules' | 'contextCounts'>
  ): Promise<ReconAssistantMessage> {
    const cfg = this.getTranslationConfig(stage === 'combined' ? 'translate' : 'analyze');
    const startedAt = Date.now();
    const { projectId, projectName } = this.getUsageContext();
    const userMessages = messages.filter((message) => message.role === 'user');
    const hasImages = userMessages.some(({ content }) => Array.isArray(content));
    const redactImageData = (value: string) => hasImages
      ? value.replace(/data:image\/[^\s"';,]+;base64,[A-Za-z0-9+/=]*/gi, '[image data omitted]')
      : value;
    const tracePayload = hasImages
      ? userMessages.map(({ content }) => typeof content === 'string' ? content
        : content.map((part) => part.type === 'text' ? part.text : '[image omitted]').join('\n')).join('\n')
      : userMessages[0]?.content;
    const trace = {
      ...traceContext,
      projectId: projectId || '_global',
      projectName,
      stage,
      provider: cfg.provider,
      model: cfg.model,
      segmentIds,
      batchSize: segmentIds.length,
      systemPrompt: messages.find((m) => m.role === 'system')?.content ?? undefined,
      userPayload: typeof tracePayload === 'string' ? redactImageData(tracePayload) : undefined
    };
    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature,
        messages,
        ...(tools ? { tools, tool_choice } : {}),
        ...(cfg.provider === 'openrouter' ? { usage: { include: true } }
          : tools ? {} : { response_format: { type: 'json_object' } })
      }),
      signal
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText);
      const error = `${cfg.provider} (${response.status}): ${redactImageData(detail).slice(0, 500)}`;
      llmTraceService.record({ ...trace, error, latencyMs: Date.now() - startedAt });
      if (response.status === 429) throw new RateLimitError(error, parseRetryAfterMs(response, detail));
      throw new Error(error);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: ReconAssistantMessage }>;
      usage?: ChatCompletionUsagePayload;
      error?: { message?: string };
    };
    const message = data.choices?.[0]?.message;
    const error = data.error?.message ? redactImageData(data.error.message)
      : !message ? 'LLM yanıtı boş döndü.' : undefined;
    const rawResponse = message?.tool_calls?.length ? JSON.stringify(message.tool_calls) : message?.content;
    const metrics = this.recordChatUsage(stage, cfg.provider, cfg.model, segmentIds.length, data.usage, { projectId, projectName });
    llmTraceService.record({
      ...trace,
      ...metrics,
      ...(error ? { error } : {}),
      rawResponse: typeof rawResponse === 'string' ? redactImageData(rawResponse) : undefined,
      latencyMs: Date.now() - startedAt
    });
    if (error || !message) throw new Error(error);
    return { ...message, role: 'assistant', content: message.content ?? null };
  }

  async analyzeAndTranslateCombinedBatch(
    items: CombinedBatchItem[],
    context: CombinedBatchContext,
    signal?: AbortSignal
  ): Promise<CombinedLineResult[]> {
    if (!items.length) return [];
    const { sourceLang, targetLang, seriesCast, seriesNotes, episodeBrief } = context;
    const settings = ConfigService.getStudioSettings().translation;
    const activeRules = ConfigService.getTranslationRules().filter((rule) =>
      rule.enabled && (targetLang === 'tr' || !['tr-natural-dub', 'honorifics-strip'].includes(rule.id)));
    const hasDurationBudget = activeRules.some((rule) => rule.id === 'duration-budget');
    const previousLines = context.previousLines?.slice(-6) ?? [];
    const feedback = [...new Set([...(context.userFeedbackNotes ?? []), ...episodeBrief.userFeedbackNotes])];
    const prompt = [
      'You are a dubbing casting and dialogue director. Infer who is speaking and translate each subtitle in one pass.',
      `Adapt ${LANG_NAMES[sourceLang] || sourceLang} into idiomatic spoken ${LANG_NAMES[targetLang] || targetLang}.`,
      'Use the canonical Wiki name and keep the same voice across batches. Extras may have a consistent descriptive name. ' +
        'Use Child/Adult prefixes (e.g. "Child Rudeus", "Adult Rudeus" — NEVER parenthesized suffixes like "Rudeus (Adult)") only for an evidenced dual-voice character. Keep title cards and song lyrics under OP or ED.',
      'For a known character reading a letter, narrating a voice-over, speaking on the phone, or speaking in a flashback, always use the canonical character name (e.g. Paul Greyrat). Put delivery context in speakingStyle or speakerReason. Never invent a descriptive narrator name.',
      'Generic extras such as "Unidentified adventurers" or "Unidentified kidnappers" belong only in individual speaker labels. Never treat them as EpisodeBrief characters or presentCharacters.',
      'Character presence, relationships and turn-taking outrank noisy voiceCluster or pitch clues. Never let a speaker address themself.',
      pitchGuidance,
      'Give scene-specific speakingStyle in English ONLY (never Turkish). Quiet means low measured volume. Use Whisper only with independent evidence of actual whispering.',
      'Give a concise Turkish speakerReason grounded in the supplied evidence.',
      'Fit speech to durationSec and maxChars when given, but NEVER drop essential question particles (e.g. Turkish mı/mi/mu/mü, mıyız) or natural grammar suffixes just to shave 2-4 characters; natural spoken phrasing beats broken telegraphic cuts. Use the episode glossary, appropriate register and address rules. Replace double hyphens with "...".',
      'Previous lines are context only. Return one JSON row for each item ID, without translating context or inventing a new line.',
      `Choose voices from: ${OPENAI_VOICE_CATALOG.map(({ id, gender, ageGroup }) => `${id} (${gender}, ${ageGroup})`).join(', ')}.`,
      formatSeriesNotesBlock(seriesNotes),
      activeRules.map((rule) => `[${rule.title}] ${rule.promptText}`).join('\n'),
      formatEpisodeBriefForPrompt({ ...episodeBrief, userFeedbackNotes: feedback }),
      'Return only JSON: {"lines":[{"id":"","speaker":"","voice":"","speakingStyle":"","speakerReason":"","translatedText":""}]}'
    ].filter(Boolean).join('\n\n');

    const payload = {
      previousLines, seriesCast,
      items: items.map((item) => {
        const durationSec = Math.max(0.1, item.spokenDurationSec && item.spokenDurationSec > 0
          ? item.spokenDurationSec : item.end - item.start);
        return {
          id: item.id, start: item.start, end: item.end, text: item.text,
          ...speakerHints(item), energyHint: item.energyHint,
          prosodyHint: item.prosodyHint, audioEmotion: item.audioEmotion, continuesNext: item.continuesNext,
          durationSec: Math.round(durationSec * 100) / 100,
          ...(hasDurationBudget ? { maxChars: Math.max(15, Math.round(durationSec * settings.charsPerSecTarget)) } : {})
        };
      })
    };
    const { content } = await this.requestEpisodeChat('combined', {
      signal,
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(payload) }]
    }, items.map(({ id }) => id), settings.translateTemperature, {
      activeRules: activeRules.map(({ id, title }) => ({ id, title })),
      contextCounts: { previous: previousLines.length, seriesCast: seriesCast?.length }
    });
    const json = content?.slice(content.indexOf('{'), content.lastIndexOf('}') + 1);
    if (!json) return [];
    let rows: Partial<CombinedLineResult>[] | undefined;
    try {
      rows = (JSON.parse(json.replace(/,\s*([}\]])/g, '$1')) as { lines?: Partial<CombinedLineResult>[] }).lines;
    } catch {
      // Missing and truncated output is retried by the pipeline.
      return [];
    }
    if (!Array.isArray(rows)) return [];
    const pending = new Set(items.map(({ id }) => id));
    return rows.flatMap((row) => {
      if (typeof row?.id !== 'string' || !pending.has(row.id) ||
          typeof row.speaker !== 'string' || !row.speaker.trim() ||
          typeof row.voice !== 'string' || typeof row.speakingStyle !== 'string' ||
          typeof row.speakerReason !== 'string' ||
          typeof row.translatedText !== 'string' || !row.translatedText.trim()) return [];
      const voice = getVoiceEntry(row.voice);
      if (!voice) return [];
      pending.delete(row.id);
      return [{
        id: row.id, speaker: row.speaker.trim(), voice: voice.id,
        speakingStyle: row.speakingStyle.trim() || 'Speak naturally',
        speakerReason: row.speakerReason.trim().split(/\s+/).slice(0, 14).join(' '),
        translatedText: row.translatedText.trim()
      }];
    });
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
        ...(item.prosodyHint ? { prosodyHint: item.prosodyHint } : {}),
        ...(item.audioEmotion ? { audioEmotion: item.audioEmotion } : {}),
        durationSec,
        ...(hasDurationBudget
          ? { maxChars: Math.max(15, Math.round(durationSec * translationSettings.charsPerSecTarget)) }
          : {}),
        ...(item.continuesNext ? { continuesNext: true } : {}),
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
    if (context?.speakerRefresh) {
      userPayload['speakerRefresh'] = context.speakerRefresh;
    }
    if (context?.qualityRetry) {
      userPayload['qualityRetry'] = context.qualityRetry;
    }
    if (context?.seriesContext) {
      userPayload['seriesContext'] = context.seriesContext;
    }

    const hasSpeakerOrDelivery = items.some((i) =>
      Boolean(i.speaker?.trim() || i.speakingStyle?.trim() || i.prosodyHint?.trim() || i.audioEmotion?.trim())
    );
    const characterDeliveryRule = hasSpeakerOrDelivery
      ? ` CHARACTER VOICE & EMOTIONAL DELIVERY RULE: Each item may include "speaker" (confirmed character), "delivery" (vocal/emotional direction), "prosodyHint" (real acoustic pitch/pace/energy cues like "soft breathy whisper, slow pace" or "sudden vocal burst"), and "audioEmotion" (detected vocal emotion). Match each character's distinct persona, age, social status, and sen/siz register using the Episode Blueprint/Wiki/LN context (e.g., distinguish mature/wry adult inner monologue vs polite/youthful child spoken lines; proud/blunt noble vs respectful servant). Reflect "delivery", "prosodyHint", and "audioEmotion" directly in wording, cadence, and punctuation ("..." pauses for slow/breathy hesitation, sharp short phrasing for bursts/anger/panic, softer phrasing for whispers) so the script and TTS delivery reinforce each other seamlessly.`
      : '';

    const seriesBrainRule = context?.seriesContext
      ? ` SERIES WIKI & LIGHT NOVEL LORE RULE: When "seriesContext" is provided, use "seriesContext.characters" (Wiki gender, personality, summary, and relations) to choose natural tone, register, and formality, and read "seriesContext.ragPassages" for emotional subtext.`
      : '';

    const systemPrompt =
      `You are a senior audiovisual dubbing dialogue director and script adapter adapting from ${srcName} into genuinely natural, idiomatic spoken ${dstName} for professional voice acting. ` +
      `Rules: ` +
      `1) Read the whole scene (including optional previousContext and nextContext) for full narrative coherence, emotional subtext, sarcasm/irony, recurring names/terms, tone, and register before adapting. Translate ONLY the "items" array (never include previousContext or nextContext in your output). Escape double quotes cleanly. Never append parenthetical grammar notes or suffix hints like "(-sin)" to translations. ` +
      (customRulesBlock ? `${customRulesBlock} ` : '') +
      characterDeliveryRule +
      seriesBrainRule +
      (context?.episodeBriefPrompt ? '\n\nEPISODE BRIEF\n' + context.episodeBriefPrompt + '\n\n' : '') +
      (context?.speakerRefresh
        ? ' SPEAKER REFRESH: Each speakerRefresh entry names the previous speaker and translation. The speaker on each item is now confirmed. Re-read the source and nearby dialogue and adapt register, forms of address, persona and delivery for the confirmed speaker. Keep an earlier translation only if it already fits.'
        : '') +
      (context?.qualityRetry
        ? " QUALITY RETRY: Each qualityRetry entry lists the current translation, flagged issues and neighboring IDs. Re-read each item’s own source before rewriting. For cps-overflow, fit the spoken time while preserving the meaning. Replace double hyphens with natural punctuation, translate copied source dialogue, and fix duplicated lines using the correct source and neighboring context. If the KEEP ORIGINAL rule is active, use its marker for copied, unintelligible fantasy phrases. Preserve ordinary names and short forms of address. Keep the original item IDs."
        : '') +
      ` Return ONLY raw valid JSON (no markdown fences, no commentary) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`;
    const userPayloadStr = JSON.stringify(userPayload);
    const activeRuleSummary = applicableRules.map((r) => ({ id: r.id, title: r.title }));
    const startedAt = Date.now();

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: translationSettings.translateTemperature,
      messages: [
        this.buildSystemMessage(
          systemPrompt,
          context?.episodeContext,
          cfg.provider,
          cfg.model,
          context?.seriesNotes ?? context?.seriesContext?.notes
        ),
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
          parseRetryAfterMs(response, errText)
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
    if (parsed || context?.qualityRetry) {
      llmTraceService.record({
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
        ...(parsed ? { savedOutputs: parsed } : { error: 'Malformed JSON during translation quality retry.' }),
        fallbackUsed: false,
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      if (!parsed) throw new Error('Malformed JSON during translation quality retry.');
      return parsed;
    }

    // Retry malformed batches at a sentence boundary near the midpoint.
    if (items.length > 1) {
      const midpoint = Math.ceil(items.length / 2);
      let mid = midpoint;
      while (mid > 0 && items[mid - 1].continuesNext) mid--;
      if (mid === 0) {
        mid = midpoint;
        while (mid < items.length && items[mid - 1].continuesNext) mid++;
      }
      const canSplit = mid < items.length;
      llmTraceService.record({
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
        error: canSplit
          ? 'Malformed JSON — batch cümle sınırında bölünüp yeniden denendi.'
          : 'Malformed JSON — kesintisiz cümle zinciri bölünemedi.',
        ...usageMetrics,
        latencyMs: Date.now() - startedAt
      });
      if (!canSplit) return {};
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
      projectId: this.getUsageContext().projectId || '_global',
      projectName: this.getUsageContext().projectName,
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
    items: ShortenInputItem[],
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
      overflowSec: it.trimmedSec,
      tempo: it.tempo
    }));

    const systemPrompt =
      `You are a senior ${dstName} dubbing script editor tightening lines that were clipped during TTS playback. ` +
      `Each item's "currentDub" exceeded its time slot by "overflowSec" seconds at the playback speed given by "tempo". ` +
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
          parseRetryAfterMs(response, errText)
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
      projectId: this.getUsageContext().projectId || '_global',
      projectName: this.getUsageContext().projectName,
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
    skipSpeakingStyle = false,
    includeSpeakerReason = true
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
            speakerReason?: string;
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
              speakingStyle: (typeof l.speakingStyle === 'string' && l.speakingStyle.trim()) ||
                (!skipSpeakingStyle || item?.needsStyle ? 'Speak naturally' : ''),
              ...(includeSpeakerReason && typeof l.speakerReason === 'string' && l.speakerReason.trim()
                ? { speakerReason: l.speakerReason.trim().split(/\s+/).slice(0, 14).join(' ') }
                : {})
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
    ragContext?: CharacterAnalysisContext
  ): Promise<{ characters: CharacterProfile[]; lines: AnalyzedLineResult[] }> {
    if (items.length === 0) return { characters: knownCharacters, lines: [] };

    const skipSpeakingStyle = Boolean(ragContext?.skipSpeakingStyle);
    const requestStyle = !skipSpeakingStyle || items.some((item) => item.needsStyle);
    const includeSpeakerReason = Boolean(ragContext?.includeSpeakerReason);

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
          `Use the full canonical speaker name in "seriesCast" whenever the character can be inferred from dialogue, names, relationships, or LN RAG. Keep aliases and short names out of the speaker label when the canonical name is known. `
        : '';
    const nonDialogueRule =
      `- SONGS & META LINES RULE: Label opening/ending song lyrics and episode title cards as "OP" or "ED", and next-episode preview / omniscient narration lines as "Anlatıcı" (spell it accurately, never "Anatıcı") — never misattribute songs or title cards to a story character. ` +
      `- DUAL-VOICE CHARACTER RULE: Use "Child <Name>" and "Adult <Name>" only when both distinct voice ages occur in this episode, such as a child speaking and an adult inner voice, or a flashback with a distinct younger voice. A high-pitched child voice (>=180Hz) and a deep adult voice (<=150Hz) in distinct clusters can support this distinction. Use the full canonical Wiki name without an age prefix when the episode has only one voice age or the evidence is uncertain. For a confirmed split, use the same base name in both labels and retain the full name when a first name is ambiguous. ` +
      `- ADDRESSING & MONOLOGUE CONTINUITY RULE: Characters do NOT address themselves by their own name or title. Keep split sentences and uninterrupted emotional monologues on the same speaker unless a clear turn-change occurs. `;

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
        ...speakerHints(i),
        ...(i.loudnessDb !== undefined ? { loudnessDb: i.loudnessDb } : {}),
        ...(i.energyHint ? { energyHint: i.energyHint } : {}),
        ...(i.prosodyHint ? { prosodyHint: i.prosodyHint } : {}),
        ...(i.audioEmotion ? { audioEmotion: i.audioEmotion } : {}),
        ...(skipSpeakingStyle && i.needsStyle ? { needsStyle: true } : {})
      }))
    };

    const camMode = ragContext?.camMode || 'full';
    const acousticRules =
      camMode === 'off'
        ? `- SPEAKER CONSISTENCY: Use the Light Novel / episode context, previousLines, dialogue flow, who is being addressed, and who is physically present in the scene to identify every speaker accurately. `
        : camMode === 'hint-only'
          ? `- PRIORITY HIERARCHY (CRITICAL): Dialogue logic, who is being addressed, and the Light Novel / Episode scene context ALWAYS OUTRANK acoustic hints ("voiceCluster", "matchedVoiceprint", "pitchHz"). ` +
            `- NOISY ACOUSTIC HINTS: "voiceCluster" and "matchedVoiceprint" are OPTIONAL, NOISY audio hints that frequently misclassify short lines (<1.5s), shouting/emotional lines, group/chorus lines (like "Happy birthday!"), or lines with background music. ` +
            `NEVER blindly copy "voiceCluster" or "matchedVoiceprint" when it contradicts the scene. A voiceprint match alone cannot establish that a character is present in the scene. ` +
            `Use "voiceCluster" / "matchedVoiceprint" / "pitchHz" ONLY as secondary tie-breakers when dialogue and LN context alone leave two plausible speakers in the scene. `
          : `- PRIORITY HIERARCHY (CRITICAL): Dialogue logic, who is being addressed, and the Light Novel / Episode scene context ALWAYS OUTRANK acoustic hints when they clearly contradict (e.g. nobody addresses themselves as "Young Master" or wishes themselves "Happy birthday", and NEVER assign a character absent from the scene just because "matchedVoiceprint" matched them on a short/noisy clip). ` +
            `- VOICE CLUSTER HINT: Lines sharing the same "voiceCluster" (e.g. "SPK_1") usually belong to the same speaker on clean lines, and different clusters usually indicate different speakers — use them to keep consistent speaker names/voices when consistent with the scene, but override them whenever LN context or dialogue logic proves otherwise. ` +
            `- If "matchedVoiceprint" suggests a character who IS present in the current scene, prefer reusing that canonical name; ignore it if that character is absent from the scene or is a generic label. `;

    const systemPrompt =
      `You are an expert dubbing casting director and voice director. ` +
      `Given sequential subtitle lines (with optional acoustic hints "voiceCluster", "matchedVoiceprint", and "pitchHz") and already-identified characters, infer WHO is speaking each line, their gender, and whether they are an adult or a child. ${pitchGuidance} ` +
      `CRITICAL SPEAKER & GENDER RULES: ` +
      acousticRules +
      seriesCastRule +
      'Combine dialogue and LN/Wiki scene context with available "pitchHz", "loudnessDb" (RMS dBFS), "energyHint", "prosodyHint" (real vocal pitch/pace/energy contour), and "audioEmotion" (acoustic emotion classifier) when inferring the speaker and delivery. ' +
      'An energyHint of "quiet" means low measured dB only, as with distant speech, radio calls, background dialogue or a low speaking voice. "loud", burst or shouting cues may indicate shouting, urgency or anger. Energy is supporting evidence because recording levels and background sound vary. ' +
      nonDialogueRule +
      `- FEMALE voices ONLY: "nova" (natural adult), "shimmer" (young/energetic), "alloy" (calm/neutral), "coral" (warm/friendly), "sage" (mature/wise), "marin" (clear/young), "ballad" (soft/emotional). ` +
      `- MALE voices ONLY: "echo" (warm adult), "onyx" (deep/authoritative), "fable" (young/boy/expressive), "ash" (raspy/strong), "verse" (dynamic/youthful), "cedar" (grounded/mature). ` +
      `- NEVER assign a male voice to a female character, and NEVER assign a female voice to a male character! ` +
      `- DO NOT assume high "pitchHz" means female: boys and young male anime/cartoon characters often have high pitch (>=180Hz). Determine gender and age (adult vs child) primarily from dialogue context, names, family terms, and relationships; use "pitchHz" only as a secondary tone clue (e.g., deeper adult male vs younger boy). ` +
      `Keep the canonical name of any known letter reader, voice-over narrator, phone caller or flashback speaker (e.g. Paul Greyrat). Never invent a descriptive narrator name. Describe the delivery in speakingStyle or speakerReason. Omit generic placeholders such as "Unidentified adventurers" and "Unidentified kidnappers" from characters and keep them only as per-line labels. ` +
      `Assign each distinct character a consistent name (actual character name if mentioned or inferred from Wiki/RAG, or "Kadın 1", "Erkek 1", "Doktor", etc. only for truly unnamed extras) and reuse the exact same speaker name and voice from knownCharacters. ` +
      (requestStyle
        ? (skipSpeakingStyle ? 'Include "speakingStyle" ONLY on lines marked "needsStyle": true. Omit it on other lines. ' : '') +
          'Write a vivid, scene-specific English "speakingStyle" (3–7 words) for the requested lines to guide dialogue adaptation and TTS. ' +
          'Use "Whisper" or "Whisper softly" only when the scene or acoustic cues establish a genuine close or secretive whisper. For quiet radio announcements, crowd speech or normal dialogue, use the appropriate spoken delivery such as "Speak calmly" or "Speak urgently". ' +
          'Specify emotion, intensity and inner monologue vs spoken delivery, e.g. "Calm, sarcastic inner monologue" or "Shout indignantly with noble pride". ' +
          'Avoid generic "Speak naturally" when the scene or Light Novel provides clear subtext. '
        : 'Omit "speakingStyle" from all lines. ') +
      (includeSpeakerReason
        ? 'Include a short Turkish "speakerReason" per line (at most 14 words) naming the strongest evidence, e.g. "CAM++ SPK_4 baskın + LN sahnesi". Use only evidence supplied for the line or scene. '
        : 'Omit "speakerReason" from all lines. ') +
      'Return only raw JSON with "characters" and "lines" arrays. ' +
      '{"characters":[{"name":"Elif","gender":"female","voice":"nova"}],"lines":[{"id":"...","speaker":"Elif","gender":"female","voice":"nova"' +
      (requestStyle ? ',"speakingStyle":"Speak urgently"' : '') +
      (includeSpeakerReason ? ',"speakerReason":"LN sahnesinde Elif yanıt veriyor"' : '') +
      '}]}';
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
        this.buildSystemMessage(
          systemPrompt,
          ragContext?.episodeContext,
          cfg.provider,
          cfg.model,
          ragContext?.seriesNotes
        ),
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
          parseRetryAfterMs(response, errText)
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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

    const parsed = this.parseAnalysisJson(rawContent, itemsById, skipSpeakingStyle, includeSpeakerReason);
    if (parsed) {
      const savedBySeg: Record<string, unknown> = {};
      for (const line of parsed.lines) {
        savedBySeg[line.id] = {
          speaker: line.speaker,
          voice: line.voice,
          speakingStyle: line.speakingStyle,
          speakerReason: line.speakerReason
        };
      }
      llmTraceService.record({
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
        projectId: this.getUsageContext().projectId || '_global',
        projectName: this.getUsageContext().projectName,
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
      speakingStyle: requestStyle ? 'Speak naturally' : ''
    };
    llmTraceService.record({
      projectId: this.getUsageContext().projectId || '_global',
      projectName: this.getUsageContext().projectName,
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
}
