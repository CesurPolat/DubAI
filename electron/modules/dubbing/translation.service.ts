import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from '../../services/config.service';
import type { LlmTraceRagInfo } from '../../services/llm-trace.service';
import type { EpisodeSharedContext } from '../../services/series-brain.service';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import { findTranslationBatchEnd, type TranslationContextWindow, type TranslationInputItem } from '../ai/ai.types';
import { fetchOpenRouterLlmCatalog, fetchOpenRouterTtsCatalog } from '../../services/setup.service';
import {
  estimateLlmCostUsd,
  estimateTtsCostUsd,
  usageLedger,
  type PricingSource
} from '../../services/usage-ledger.service';
import type { DubbingContext } from './dubbing-context';
import {
  KEEP_ORIGINAL_MARKER,
  isKeepOriginalText,
  isNonVerbalVocalization,
  type EstimateStudioActionRequest,
  type ShortenClippedRequest,
  type StudioActionCostEstimate,
  type TranslateRequest,
  type TranslatedSegmentDTO
} from './dubbing.types';
import { UvrVocalService } from './uvr-vocal.service';

export type TranslationQualityIssue = 'cps-overflow' | 'dangling-dash' | 'source-copy' | 'line-shift';

interface TranslationQualityItem {
  id: string;
  sourceText: string;
  translatedText: string;
  durationSec: number;
}

interface TranslationQualityOptions {
  maxCps?: number;
  sameLanguage?: boolean;
}

function normalizeQualityText(text: string): string {
  return stripInlineAudioTags(text)
    .normalize('NFC')
    .toLowerCase()
    .replace(/\p{P}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectTranslationQualityIssues(
  items: ReadonlyArray<TranslationQualityItem>,
  { maxCps = 18, sameLanguage = false }: TranslationQualityOptions = {}
): Map<string, TranslationQualityIssue[]> {
  const flagged = new Map<string, TranslationQualityIssue[]>();
  let previousSource = '';
  let previousTranslation = '';

  for (const { id, sourceText, translatedText, durationSec } of items) {
    const source = normalizeQualityText(sourceText);
    const keepOriginal = isKeepOriginalText(translatedText);
    const clean = stripInlineAudioTags(translatedText).trim();
    const normalized = keepOriginal ? '' : normalizeQualityText(clean);
    const issues: TranslationQualityIssue[] = [];

    if (!keepOriginal) {
      if (clean.length >= 14 && durationSec >= 0.4 && clean.length / durationSec > maxCps) {
        issues.push('cps-overflow');
      }
      if (clean.includes('--')) {
        issues.push('dangling-dash');
      }
      if (!sameLanguage && source === normalized &&
          (source.split(' ').filter((word) => /\p{L}/u.test(word)).length >= 3 ||
            (source.match(/\p{L}/gu)?.length ?? 0) >= 12)) {
        issues.push('source-copy');
      }
      if (normalized.length >= 12 && normalized === previousTranslation && source !== previousSource) {
        issues.push('line-shift');
      }
    }

    if (issues.length) flagged.set(id, issues);
    previousSource = source;
    previousTranslation = normalized;
  }

  return flagged;
}

export function pickBetterTranslation(
  original: string,
  candidate: string,
  durationSec: number,
  sourceText: string,
  sameLanguage: boolean,
  neighbors: { previous?: TranslationQualityItem; next?: TranslationQualityItem; id?: string } = {}
): string {
  const candidateText = stripInlineAudioTags(candidate).trim();
  if (!candidateText || candidate.trim() === original.trim()) return original;

  const { previous, next, id = '' } = neighbors;
  const scan = (translatedText: string) => detectTranslationQualityIssues(
    [
      ...(previous ? [previous] : []),
      { id, sourceText, translatedText, durationSec },
      ...(next ? [next] : [])
    ],
    { sameLanguage }
  );
  const originalFlags = scan(original);
  const candidateFlags = scan(candidate);
  const originalIssues = originalFlags.get(id) ?? [];
  const candidateIssues = candidateFlags.get(id) ?? [];

  if (candidateIssues.includes('line-shift') && !originalIssues.includes('line-shift')) return original;
  if (next && candidateFlags.get(next.id)?.includes('line-shift') &&
      !originalFlags.get(next.id)?.includes('line-shift')) return original;

  if (candidateIssues.length < originalIssues.length) return candidate.trim();
  if (originalIssues.length === 1 && originalIssues[0] === 'cps-overflow' &&
      candidateIssues.length === 1 && candidateIssues[0] === 'cps-overflow' &&
      candidateText.length <= stripInlineAudioTags(original).trim().length * 0.9) {
    return candidate.trim();
  }
  return original;
}

type QualityRetryItem = TranslationInputItem & TranslationQualityItem;

interface QualityGateOptions {
  sameLanguage: boolean;
  keepUnintelligibleSpeech?: boolean;
  signal: AbortSignal;
  translateBatch: (
    items: TranslationInputItem[],
    context: TranslationContextWindow,
    signal: AbortSignal
  ) => Promise<Record<string, string>>;
}

const QUALITY_RETRY_BATCH_SIZE = 18;

// Closed-class words are evidence that a copied line may still be ordinary dialogue.
const COMMON_DIALOGUE_WORDS = (
  'a an and are as at been but can could did do for from had has have he her him his how i if in is it me my ' +
  'no not of on or our she so than that the their them then there they this to up us was we were what when ' +
  'where who why will with would yes you your come go get give keep look run say see stay stop tell try wait ' +
  'ama artık ben beni benim bir bize biz bu bunu da daha de değil diye en evet gibi hayır için ile kadar ki mi mı ' +
  'mu mü nasıl ne neden o olan olarak onu sen seni siz sonra şu şimdi tamam ve veya ya yok çok gel git yap ' +
  'aber als auf aus bei bin das dass dem den der des die du ein eine er es für haben ich im ist mit nicht ' +
  'oder sie sind und von war was wenn wer wie wir zu ' +
  'al como con del ella ellos en eres esta este fue la las lo los muy nos para pero por que qué se si sin ' +
  'son su sus te tu un una usted y yo ' +
  'au aux avec ça ce ces cet dans des du elle est et il je le les leur lui ne nous on où pas pour sans ' +
  'ses sont sur vous'
).split(' ');

function isUnintelligibleSourceCopy(item: QualityRetryItem, knownWords: ReadonlySet<string>): boolean {
  const source = stripInlineAudioTags(item.sourceText).trim();
  if (normalizeQualityText(source) !== normalizeQualityText(item.translatedText)) return false;

  // This fallback uses a narrow pattern for strings of short, unfamiliar utterances.
  // Other forms of unintelligible speech are handled by the retry prompt.
  const clauses = source.split(/[.!?]+/).map((clause) => clause.trim()).filter(Boolean);
  if (clauses.length < 3 || clauses.some((clause) => clause.split(/\s+/).length > 3) ||
      !/^[a-z\s.!?,]+$/i.test(source)) return false;
  const words = source.match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
  if (words.every((word) => /^\p{Lu}/u.test(word))) return false;
  const normalizedWords = new Set(words.map((word) => word.normalize('NFC').toLowerCase()));
  const unfamiliar = [...normalizedWords].filter((word) => !knownWords.has(word)).length;
  return normalizedWords.size >= 5 && unfamiliar >= normalizedWords.size - 1;
}

export async function runPostTranslationQualityGate(
  items: ReadonlyArray<QualityRetryItem>,
  { sameLanguage, keepUnintelligibleSpeech = true, signal, translateBatch }: QualityGateOptions
): Promise<TranslatedSegmentDTO[]> {
  signal.throwIfAborted();
  const issuesById = detectTranslationQualityIssues(items, { sameLanguage });
  const flaggedIndices = items.flatMap((item, index) => issuesById.has(item.id) ? [index] : []);
  if (!flaggedIndices.length) return [];

  const working = [...items];

  for (let start = 0; start < flaggedIndices.length; start += QUALITY_RETRY_BATCH_SIZE) {
    signal.throwIfAborted();
    const indices = flaggedIndices.slice(start, start + QUALITY_RETRY_BATCH_SIZE);
    const targets = new Set(indices);
    const getNeighbors = (offset: number) => indices
      .map((index) => index + offset)
      .filter((index) => working[index] && !targets.has(index))
      .map((index) => working[index]);
    const contextLine = (item: QualityRetryItem) => ({
      id: item.id,
      speaker: item.speaker,
      delivery: item.speakingStyle,
      original: item.sourceText
    });
    const context: TranslationContextWindow = {
      previous: getNeighbors(-1).map((item) => ({ ...contextLine(item), translated: item.translatedText })),
      next: getNeighbors(1).map(contextLine),
      qualityRetry: indices.map((index) => {
        const item = working[index];
        return {
          id: item.id,
          translatedText: item.translatedText,
          issues: issuesById.get(item.id)!,
          previousId: working[index - 1]?.id,
          nextId: working[index + 1]?.id
        };
      })
    };

    let candidates: Record<string, string>;
    try {
      candidates = await translateBatch(
        indices.map((index) => {
          const { sourceText, translatedText, durationSec, ...item } = working[index];
          return { ...item, continuesNext: item.continuesNext && targets.has(index + 1) };
        }),
        context,
        signal
      );
    } catch (error) {
      signal.throwIfAborted();
      console.warn('[DubAI] Translation quality retry failed:', error);
      continue;
    }
    signal.throwIfAborted();

    for (const index of indices) {
      const item = working[index];
      const candidate = candidates[item.id];
      if (typeof candidate !== 'string') continue;
      if (isKeepOriginalText(candidate) && issuesById.get(item.id)?.includes('source-copy')) {
        if (!keepUnintelligibleSpeech) continue;
        const words = stripInlineAudioTags(item.sourceText).match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? [];
        if (words.length <= 2 && words.every((word) => /^\p{Lu}/u.test(word))) continue;
      }
      const better = pickBetterTranslation(item.translatedText, candidate, item.durationSec, item.sourceText, sameLanguage, {
        id: item.id,
        previous: working[index - 1],
        next: working[index + 1]
      });
      if (better !== item.translatedText) {
        working[index] = { ...item, translatedText: better };
      }
    }
  }
  const knownWords = new Set(COMMON_DIALOGUE_WORDS);
  if (keepUnintelligibleSpeech && !sameLanguage) {
    for (const item of working) {
      const translation = normalizeQualityText(item.translatedText);
      if (!translation || isKeepOriginalText(item.translatedText) ||
          translation === normalizeQualityText(item.sourceText)) continue;
      for (const text of [item.sourceText, item.translatedText]) {
        for (const word of normalizeQualityText(text).match(/\p{L}[\p{L}\p{M}]*/gu) ?? []) {
          knownWords.add(word);
        }
      }
    }
  }

  return flaggedIndices.flatMap((index) => {
    const item = working[index];
    let translatedText = item.translatedText;
    if (!isKeepOriginalText(translatedText)) {
      translatedText = keepUnintelligibleSpeech && !sameLanguage &&
          isUnintelligibleSourceCopy(item, knownWords)
        ? KEEP_ORIGINAL_MARKER
        : translatedText.replace(/-{2,}/g, '...');
    }
    return translatedText === items[index].translatedText ? [] : [{ id: item.id, translatedText }];
  });
}

export class TranslationService {
  constructor(
    private readonly ctx: DubbingContext,
    private readonly uvr = new UvrVocalService(ctx)
  ) {}

  private measureActiveSpeechDuration(
    peaks: number[],
    totalDuration: number,
    startSec: number,
    endSec: number,
    threshold: number
  ): number {
    const rawDur = Math.max(0.4, endSec - startSec);
    if (peaks.length === 0 || totalDuration <= 0 || rawDur <= 0.8) {
      return rawDur;
    }

    const secPerBucket = totalDuration / peaks.length;
    const sIdx = Math.max(0, Math.floor((startSec / totalDuration) * peaks.length));
    const eIdx = Math.min(peaks.length - 1, Math.ceil((endSec / totalDuration) * peaks.length));

    let firstActive = -1;
    let lastActive = -1;
    for (let i = sIdx; i <= eIdx; i++) {
      if (peaks[i] >= threshold) {
        if (firstActive === -1) firstActive = i;
        lastActive = i;
      }
    }

    if (firstActive === -1 || lastActive < firstActive) {
      return rawDur;
    }

    // Add 0.18s natural breath margin, but strip away inflated SRT reader padding
    const activeSpan = (lastActive - firstActive + 1) * secPerBucket + 0.18;
    return Math.max(0.55, Math.min(rawDur, Math.round(activeSpan * 10) / 10));
  }

  async estimateStudioActionCost(
    req: EstimateStudioActionRequest
  ): Promise<StudioActionCostEstimate> {
    const segments = Array.isArray(req.segments) ? req.segments : [];
    const totalSegments = segments.length;

    const getRemainingCredits = async (provider: string): Promise<number | null> => {
      if (provider !== 'openrouter') return null;
      try {
        const credits = await usageLedger.getOpenRouterCredits();
        if (!credits.ok) return null;
        if (typeof credits.keyLimitRemaining === 'number' && Number.isFinite(credits.keyLimitRemaining)) {
          return Math.min(credits.remainingCredits, credits.keyLimitRemaining);
        }
        return credits.remainingCredits;
      } catch {
        return null;
      }
    };

    if (req.mode === 'dub') {
      const ttsProvider =
        ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
      const isOpenRouter = ttsProvider === 'openrouter';
      const model = isOpenRouter
        ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
        : 'tts-1';
      const { cacheSalt } = this.ctx.gptService.getActiveTtsSignature();
      const cacheDir = this.ctx.getSharedTtsCacheDir();
      const indexPath = path.join(cacheDir, 'text_index.json');
      let textIndex: Record<string, string> = {};
      try {
        if (fs.existsSync(indexPath)) {
          textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
        }
      } catch {
        textIndex = {};
      }

      const refCap = await this.ctx.gptService.getActiveTtsReferenceCapability();
      const maxRefs = refCap.supportsAudioReference ? refCap.maxAudioReferences : 0;

      const rawTargets = segments.filter(
        (s) => (s.translatedText || '').trim().length > 0 && !isKeepOriginalText(s.translatedText)
      );
      const skippedSegments = Math.max(0, totalSegments - rawTargets.length);

      let cachedSegments = 0;
      let billableSegments = 0;
      let billableChars = 0;

      for (const seg of rawTargets) {
        const text = (seg.translatedText || '').trim();
        const voice = (seg.voice || 'nova').trim();
        const style = (seg.speakingStyle || '').trim();
        const speakerKey = (seg.speaker || 'konuşmacı 1').trim().toLowerCase();

        const refSaltCandidates = [''];
        if (maxRefs > 0) {
          for (let r = 1; r <= maxRefs; r++) {
            refSaltCandidates.push(`|ref:${speakerKey}:${r}`);
          }
        }

        let hitCache = false;
        for (const refSalt of refSaltCandidates) {
          const exactHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}${refSalt}|${voice}|${style}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const legacyHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}${refSalt}|${voice}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const textKey = crypto
            .createHash('md5')
            .update(`${voice}${refSalt}|${text}`)
            .digest('hex')
            .slice(0, 16);

          const exactFile = path.join(cacheDir, `clip_${exactHash}.mp3`);
          const legacyFile = path.join(cacheDir, `clip_${legacyHash}.mp3`);
          const indexedName = textIndex[textKey];
          const indexedFile = indexedName ? path.join(cacheDir, indexedName) : '';

          if (
            (fs.existsSync(exactFile) && fs.statSync(exactFile).size > 0) ||
            (fs.existsSync(legacyFile) && fs.statSync(legacyFile).size > 0) ||
            (indexedFile && fs.existsSync(indexedFile) && fs.statSync(indexedFile).size > 0)
          ) {
            hitCache = true;
            break;
          }
        }

        if (hitCache) {
          cachedSegments++;
        } else {
          billableSegments++;
          billableChars += text.length;
        }
      }

      let catalogPricePerM: number | null = null;
      if (isOpenRouter) {
        try {
          const catalog = await fetchOpenRouterTtsCatalog(false);
          catalogPricePerM =
            catalog.find((m) => m.id.toLowerCase() === model.toLowerCase())?.pricePerMillionChars ??
            null;
        } catch {
          catalogPricePerM = null;
        }
      }

      const est = estimateTtsCostUsd(model, billableChars, catalogPricePerM);
      const remainingCreditsUsd = await getRemainingCredits(ttsProvider);
      const isFree = est.source === 'free';
      const costPerUnitUsd = billableSegments > 0 ? est.costUsd / billableSegments : 0;
      const insufficientCredits =
        remainingCreditsUsd !== null && !isFree && est.costUsd > remainingCreditsUsd;

      const priceDetail = isFree
        ? 'Ücretsiz'
        : `$${est.pricePerM.toFixed(2)} / 1M krk (${
            est.source === 'catalog'
              ? 'canlı katalog'
              : est.source === 'ledger'
                ? 'gerçek ortalama'
                : 'tarife tahmini'
          })`;

      return {
        mode: 'dub',
        provider: ttsProvider,
        model,
        isFree,
        totalSegments,
        billableSegments,
        cachedSegments,
        skippedSegments,
        billableChars,
        estimatedPromptTokens: 0,
        estimatedCompletionTokens: 0,
        estimatedCostUsd: est.costUsd,
        costPerUnitUsd,
        priceSource: est.source,
        priceDetail,
        priceDetails: { pricePerMillionChars: est.pricePerM },
        remainingCreditsUsd,
        insufficientCredits,
        isReasoningRisk: false,
        warning: insufficientCredits
          ? `OpenRouter bakiyesi ($${remainingCreditsUsd!.toFixed(3)}) tahmini maliyetin altında görünüyor.`
          : undefined
      };
    }

    // LLM actions: 'translate' or 'analyze'
    const aiProvider = ConfigService.get('aiProvider') || 'openai';
    const isOpenRouter = aiProvider === 'openrouter';
    const model = isOpenRouter
      ? ConfigService.resolveOpenRouterModel(req.mode === 'translate' ? 'translate' : 'analyze')
      : 'gpt-4o-mini';

    const nonEmpty = segments.filter((s) => (s.originalText || '').trim().length > 0);
    const billableList =
      req.mode === 'translate' && this.shouldKeepNonverbal()
        ? nonEmpty.filter((s) => !isNonVerbalVocalization(s.originalText))
        : nonEmpty;
    const billableSegments = billableList.length;
    const skippedSegments = Math.max(0, totalSegments - billableSegments);
    const billableChars = billableList.reduce(
      (acc, s) => acc + (s.originalText || '').trim().length,
      0
    );

    const studio = ConfigService.getStudioSettings();
    const batchSize =
      req.mode === 'translate'
        ? studio.translation.translateBatchSize
        : studio.translation.analyzeBatchSize;
    const batchCount = billableSegments > 0 ? Math.ceil(billableSegments / batchSize) : 0;
    const analyzeSkipStyle =
      req.mode === 'analyze'
        ? Boolean((await this.ctx.gptService.getActiveTtsReferenceCapability()).supportsAudioReference)
        : false;
    const baseSystemTokens = req.mode === 'translate' ? 750 : analyzeSkipStyle ? 750 : 850;
    const ragMode = studio.rag.contextMode;
    const cachedEpisodeCtx =
      ragMode === 'auto' && req.hasSeriesContext && req.episodeKey !== 'off' && this.ctx.seriesBrainService
        ? this.ctx.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
        : null;
    const episodeLnTokens =
      cachedEpisodeCtx && cachedEpisodeCtx.lnContextText
        ? cachedEpisodeCtx.estimatedTokens
        : 0;
    const seriesTokens =
      ragMode === 'off'
        ? 0
        : episodeLnTokens > 0
          ? episodeLnTokens
          : req.hasSeriesContext
            ? (req.mode === 'translate' ? 500 : 400)
            : 0;
    const inputTokensPerSeg = req.mode === 'translate' ? 20 : 24;
    const outputTokensPerSeg = req.mode === 'translate' ? 24 : analyzeSkipStyle ? 20 : 32;

    const estimatedPromptTokens =
      batchCount * (baseSystemTokens + seriesTokens) +
      Math.round(billableChars / 3.4) +
      billableSegments * inputTokensPerSeg;
    const estimatedCompletionTokens =
      Math.round(billableChars / 3.2) + billableSegments * outputTokensPerSeg;

    const lowModel = model.toLowerCase();
    const isReasoningRisk =
      !lowModel.includes(':free') &&
      /(^|\/)(o1|o3|o4)|deepseek-r1|thinking|reasoner|gemini-2\.5-(pro|flash)/i.test(lowModel);

    let estimatedCostUsd = 0;
    let priceSource: PricingSource = 'table';
    let priceDetail = 'Tarife tahmini';
    let priceDetails: StudioActionCostEstimate['priceDetails'];
    let isFree = lowModel.includes(':free');

    if (isFree) {
      estimatedCostUsd = 0;
      priceSource = 'free';
      priceDetail = 'Ücretsiz';
    } else if (isOpenRouter) {
      let catalogHit: { promptPricePerM: number | null; completionPricePerM: number | null; isFree: boolean } | undefined;
      try {
        const catalog = await fetchOpenRouterLlmCatalog(false);
        catalogHit = catalog.find((m) => m.id.toLowerCase() === lowModel);
      } catch {
        catalogHit = undefined;
      }

      if (catalogHit?.isFree) {
        isFree = true;
        estimatedCostUsd = 0;
        priceSource = 'free';
        priceDetail = 'Ücretsiz';
      } else if (
        catalogHit &&
        catalogHit.promptPricePerM !== null &&
        catalogHit.completionPricePerM !== null
      ) {
        estimatedCostUsd =
          (estimatedPromptTokens * catalogHit.promptPricePerM +
            estimatedCompletionTokens * catalogHit.completionPricePerM) /
          1_000_000;
        priceSource = 'catalog';
        priceDetails = {
          promptPricePerMillionTokens: catalogHit.promptPricePerM,
          completionPricePerMillionTokens: catalogHit.completionPricePerM
        };
        priceDetail = `$${catalogHit.promptPricePerM.toFixed(2)} / $${catalogHit.completionPricePerM.toFixed(2)} / 1M tok (canlı)`;
      } else {
        const observed = usageLedger.getObservedOpCostPerUnit(model, req.mode);
        if (observed) {
          estimatedCostUsd = observed.avgCostPerUnit * billableSegments;
          priceSource = 'ledger';
          priceDetails = { historicalSampleCount: observed.sampleUnits };
          priceDetail = `Geçmiş ortalama (${observed.sampleUnits} replik)`;
        } else {
          const fallback = estimateLlmCostUsd(model, estimatedPromptTokens, estimatedCompletionTokens);
          estimatedCostUsd = fallback.costUsd;
          priceSource = 'table';
          priceDetail = fallback.costUsd > 0 ? 'Tarife tahmini' : 'Fiyat katalogda yok';
        }
      }
    } else {
      const est = estimateLlmCostUsd(model, estimatedPromptTokens, estimatedCompletionTokens);
      estimatedCostUsd = est.costUsd;
      priceSource = est.isEstimated ? 'table' : 'free';
      priceDetail = 'OpenAI tarife tahmini';
    }

    const remainingCreditsUsd = await getRemainingCredits(aiProvider);
    const costPerUnitUsd = billableSegments > 0 ? estimatedCostUsd / billableSegments : 0;
    const insufficientCredits =
      remainingCreditsUsd !== null && !isFree && estimatedCostUsd > remainingCreditsUsd;

    let warning: string | undefined;
    if (insufficientCredits) {
      warning = `OpenRouter bakiyesi ($${remainingCreditsUsd!.toFixed(3)}) tahmini maliyetin altında görünüyor.`;
    } else if (episodeLnTokens > 0) {
      warning = `Ortak LN Bölüm Bağlamı (~${Math.round(episodeLnTokens / 1000)}K tok) aktif — maliyet cache'siz en kötü duruma göre hesaplandı (Claude/Gemini prompt cache ile daha düşük çıkar).`;
    } else if (isReasoningRisk) {
      warning = 'Bu model reasoning token harcayabilir; gerçek maliyet tahminden yüksek çıkabilir.';
    }

    return {
      mode: req.mode,
      provider: aiProvider,
      model,
      isFree,
      totalSegments,
      billableSegments,
      cachedSegments: 0,
      skippedSegments,
      billableChars,
      estimatedPromptTokens,
      estimatedCompletionTokens,
      estimatedCostUsd,
      costPerUnitUsd,
      priceSource,
      priceDetail,
      priceDetails,
      episodeContextTokens: episodeLnTokens,
      remainingCreditsUsd,
      insufficientCredits,
      isReasoningRisk,
      warning
    };
  }

  async shortenClippedSegments(req: ShortenClippedRequest): Promise<TranslatedSegmentDTO[]> {
    const valid = req.segments.filter((s) => (s.translatedText || '').trim().length > 0);
    if (valid.length === 0) return [];

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });

    const results: TranslatedSegmentDTO[] = [];
    const batchSize = 40;
    try {
      for (let i = 0; i < valid.length; i += batchSize) {
        await this.ctx.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }
        const slice = valid.slice(i, i + batchSize);
        const pct = Math.min(95, Math.round((i / valid.length) * 90) + 5);
        this.ctx.emitProgress(
          'translate',
          `Kesilen replikler AI ile kısaltılıyor (${i + 1}–${Math.min(i + slice.length, valid.length)} / ${valid.length})...`,
          pct
        );

        const maxTtsSpeed = ConfigService.getStudioSettings().dubbing.maxTtsSpeed;
        const items = slice.map((s) => {
          const dur = Math.max(0.5, s.end - s.start);
          const trimmedSec = Math.max(0, s.trimmedSec ?? 0.35);
          const tempo = Math.max(1, Number(s.tempo || maxTtsSpeed));
          const curLen = s.translatedText.trim().length;
          // The mixer reports overflow after applying tempo, on the same scale as the slot.
          const keepRatio = 0.95 * dur / (dur + trimmedSec);
          const targetMaxChars = Math.max(1, Math.floor(curLen * keepRatio));
          return {
            id: s.id,
            originalText: s.originalText,
            currentText: s.translatedText.trim(),
            durationSec: Math.round(dur * 10) / 10,
            trimmedSec: Math.round(trimmedSec * 100) / 100,
            tempo: Math.round(tempo * 100) / 100,
            targetMaxChars,
            speaker: s.speaker
          };
        });

        const map = await this.ctx.runWithRateLimitRetry(
          () => this.ctx.gptService.shortenClippedBatch(items, req.targetLang, signal),
          'translate',
          pct,
          signal
        );

        const batchOut: TranslatedSegmentDTO[] = [];
        for (const item of items) {
          const nextText = (map[item.id] || '').trim();
          if (
            nextText &&
            !isKeepOriginalText(nextText) &&
            nextText.length < item.currentText.length &&
            nextText.length <= item.targetMaxChars
          ) {
            const dto = { id: item.id, translatedText: nextText };
            results.push(dto);
            batchOut.push(dto);
          }
        }
        if (batchOut.length > 0) {
          this.ctx.emitTranslationBatch(batchOut);
        }
      }
      this.ctx.emitProgress('translate', `${results.length} kesilen replik kısaltıldı.`, 100);
      return results;
    } finally {
      this.ctx.endJob(controller);
    }
  }

  private shouldKeepNonverbal(): boolean {
    return ConfigService.getTranslationRules().some((r) => r.id === 'keep-nonverbal' && r.enabled);
  }

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    const validSegments = req.segments
      .filter((s) => s.originalText.trim().length > 0)
      .map((s, index) => ({
        ...s,
        index,
        text: this.ctx.cleanSubtitleText(s.originalText) || s.originalText,
        continuesNext: false
      }));
    if (validSegments.length === 0) {
      throw new Error('Çevrilecek altyazı segmenti bulunamadı.');
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });

    // Load cached UVR vocal (if available) or original audio waveform to measure real spoken duration (stripping SRT reader-padding)
    let origPeaks: number[] = [];
    let speechThreshold = 0.12;
    let totalDuration = validSegments.reduce((acc, s) => Math.max(acc, s.end), 0);
    const uvrVocalPath = req.projectId ? this.uvr.findCachedUvrVocalPath(req.projectId) : null;
    const waveSourcePath =
      uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
    if (waveSourcePath && fs.existsSync(waveSourcePath)) {
      this.ctx.emitProgress(
        'translate',
        uvrVocalPath
          ? 'UVR vokal dalgasına göre gerçek konuşma süreleri ölçülüyor...'
          : 'Ses dalgasına göre gerçek konuşma süreleri ölçülüyor...',
        3
      );
      try {
        const probedDur = await this.ctx.probeAudioDuration(waveSourcePath);
        if (probedDur > 0) totalDuration = Math.max(totalDuration, probedDur);
        const peaks = await this.uvr.extractWaveform(waveSourcePath, 24000, totalDuration);
        origPeaks = peaks;
        if (origPeaks.length > 0) {
          speechThreshold = this.uvr.computeSpeechThreshold(origPeaks);
        }
      } catch {
        origPeaks = [];
      }
    }

    // Dynamic batch sizing: start from configured translateBatchSize (default 80) for full-scene coherence;
    // if model output truncates mid-JSON, salvage completed lines, adapt batch size, and resend ONLY missing ones!
    const studio = ConfigService.getStudioSettings();
    const ragMode = studio.rag.contextMode;
    let batchSize = studio.translation.translateBatchSize;
    const translated: TranslatedSegmentDTO[] = [];
    const translatedById = new Map<string, string>();
    const retryCountById = new Map<string, number>();

    // Pre-mark pure non-verbal vocalizations ("Huh?", "Hmph!", "Ugh...", "[sighs]") to keep original audio
    const preSkipped: TranslatedSegmentDTO[] = [];
    if (this.shouldKeepNonverbal()) {
      for (const seg of validSegments.filter((s) => isNonVerbalVocalization(s.originalText))) {
        const dto: TranslatedSegmentDTO = { id: seg.id, translatedText: KEEP_ORIGINAL_MARKER };
        translated.push(dto);
        translatedById.set(seg.id, KEEP_ORIGINAL_MARKER);
        preSkipped.push(dto);
      }
    }
    if (preSkipped.length > 0) {
      this.ctx.emitTranslationBatch(preSkipped);
    }

    for (let i = 0; i < validSegments.length - 1; i++) {
      const current = validSegments[i];
      const next = validSegments[i + 1];
      const currentSpeaker = current.speaker?.trim() || '';
      const nextSpeaker = next.speaker?.trim() || '';
      const terminal = /[.!?…]["'”’»）)\]}]*$/u.test(current.text);
      // A lowercase start or a trailing comma gives evidence of continuation without speaker labels.
      const clearContinuation = /[,，]["'”’»）)\]}]*$/u.test(current.text) || /^\p{Ll}/u.test(next.text);
      current.continuesNext =
        next.start - current.end <= 0.65 &&
        !terminal &&
        !translatedById.has(current.id) &&
        !translatedById.has(next.id) &&
        currentSpeaker === nextSpeaker &&
        (currentSpeaker !== '' || clearContinuation);
    }

    // Resolve shared 2-layer Episode Context once per episode (reuses cache if already built in analyzeCharacters)
    let episodeContext: EpisodeSharedContext | null = null;
    let episodeContextFromCache = false;
    if (
      ragMode === 'auto' &&
      req.seriesId &&
      this.ctx.seriesBrainService &&
      req.episodeKey !== 'off'
    ) {
      const hadCached = req.projectId
        ? this.ctx.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
        : null;
      this.ctx.emitProgress('translate', 'Bölüm Wiki & Light Novel bağlamı hazırlanıyor...', 4);
      episodeContext = await this.ctx.seriesBrainService
        .resolveEpisodeSharedContext({
          projectId: req.projectId || '_global',
          projectName: req.projectName,
          seriesId: req.seriesId,
          episodeKey: req.episodeKey,
          volumeTag: req.volumeTag,
          originalLines: validSegments.map((s) => s.text),
          episodeTokenBudget: studio.rag.episodeTokenBudget
        })
        .catch(() => null);
      episodeContextFromCache = Boolean(
        hadCached && episodeContext && hadCached.fingerprint === episodeContext.fingerprint
      );
    }

    try {
      const seriesNotes =
        req.seriesId && this.ctx.seriesBrainService
          ? this.ctx.seriesBrainService.getSeries(req.seriesId)?.notes
          : undefined;

      const useSharedEpisodeLn = Boolean(episodeContext?.lnContextText?.trim());
      const hasEpisodeContext = Boolean(
        useSharedEpisodeLn || episodeContext?.plot?.trim() || episodeContext?.episodeCharacters.length
      );

      let cursor = 0;
      while (cursor < validSegments.length) {
        await this.ctx.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        // Skip any lines already translated
        while (cursor < validSegments.length && translatedById.has(validSegments[cursor].id)) {
          cursor++;
        }
        if (cursor >= validSegments.length) break;

        const startIdx = cursor;
        const endIdx = findTranslationBatchEnd(validSegments, startIdx, batchSize);
        const slice = validSegments.slice(startIdx, endIdx).filter((s) => !translatedById.has(s.id));
        if (slice.length === 0) {
          cursor = endIdx;
          continue;
        }

        const doneCount = translatedById.size;
        const pct = Math.min(95, Math.round((doneCount / validSegments.length) * 90) + 5);
        this.ctx.emitProgress(
          'translate',
          `Dinamik dublaj çevirisi (${doneCount + 1}–${Math.min(doneCount + slice.length, validSegments.length)} / ${validSegments.length} • paket: ${slice.length})...`,
          pct
        );

        // Sliding context window: last 6 translated lines + next 4 upcoming lines
        const prevSlice = validSegments.slice(Math.max(0, startIdx - 6), startIdx);
        const previous = prevSlice
          .filter((s) => translatedById.has(s.id))
          .map((s) => ({
            ...(s.speaker ? { speaker: s.speaker } : {}),
            ...(s.speakingStyle ? { delivery: s.speakingStyle } : {}),
            original: s.originalText,
            translated: translatedById.get(s.id)!
          }));

        const next = validSegments.slice(endIdx, Math.min(validSegments.length, endIdx + 4)).map((s) => ({
          ...(s.speaker ? { speaker: s.speaker } : {}),
          ...(s.speakingStyle ? { delivery: s.speakingStyle } : {}),
          original: s.originalText
        }));

        let seriesContext = null;
        let ragTrace: LlmTraceRagInfo;

        if (useSharedEpisodeLn && episodeContext) {
          ragTrace = {
            seriesId: episodeContext.seriesId,
            seriesName: episodeContext.seriesName,
            ...(episodeContext.volumeTag ? { volumeTag: episodeContext.volumeTag } : {}),
            query: `[Episode Shared Context: ${episodeContext.episodeKey || 'auto'}${episodeContext.episodeTitle ? ` — ${episodeContext.episodeTitle}` : ''}]`,
            mode: episodeContextFromCache ? 'cache-hit' : episodeContext.mode,
            hitCount: episodeContext.lnSpans.length,
            hits: episodeContext.lnSpans.map((sp) => ({
              chunkId: `${sp.docId}_c${sp.startChunk}-${sp.endChunk}`,
              docTitle: sp.docTitle,
              ...(sp.volumeTag ? { volumeTag: sp.volumeTag } : {}),
              score: sp.avgScore,
              snippet: `${sp.kind} · ${sp.chunkCount} chunks (~${episodeContext!.estimatedTokens} tok toplam)`
            })),
            sentPassages: episodeContext.lnSpans.map((sp) => ({
              docTitle: sp.docTitle,
              ...(sp.volumeTag ? { volumeTag: sp.volumeTag } : {}),
              text: `[Shared LN Span c${sp.startChunk}–c${sp.endChunk}, ${sp.chunkCount} chunks]`
            })),
            wikiCharacters: episodeContext.episodeCharacters.map((c) => c.name)
          };
        } else if (ragMode !== 'off') {
          const seriesContextRes =
            req.seriesId && this.ctx.seriesBrainService
              ? await this.ctx.seriesBrainService.buildAnimeTranslationContextWithTrace(
                  req.seriesId,
                  slice.map((s) => s.originalText).join(' '),
                  slice.map((s) => s.speaker || '').filter(Boolean),
                  req.volumeTag
                )
              : null;
          seriesContext = seriesContextRes?.context ?? null;
          ragTrace = seriesContextRes?.ragTrace ?? {
            query: '',
            mode: 'disabled',
            hitCount: 0,
            hits: [],
            sentPassages: [],
            wikiCharacters: []
          };
        } else {
          ragTrace = {
            query: '',
            mode: 'disabled',
            hitCount: 0,
            hits: [],
            sentPassages: [],
            wikiCharacters: []
          };
        }

        const map = await this.ctx.runWithRateLimitRetry(
          () =>
            this.ctx.gptService.translateBatch(
              slice.map((s, i) => {
                const spokenDurationSec = this.measureActiveSpeechDuration(
                  origPeaks,
                  totalDuration,
                  s.start,
                  s.end,
                  speechThreshold
                );
                return {
                  id: s.id,
                  text: s.text,
                  start: s.start,
                  end: s.end,
                  spokenDurationSec,
                  speaker: s.speaker,
                  speakingStyle: s.speakingStyle,
                  ...(s.prosodyHint ? { prosodyHint: s.prosodyHint } : {}),
                  ...(s.audioEmotion ? { audioEmotion: s.audioEmotion } : {}),
                  continuesNext: s.continuesNext && slice[i + 1]?.index === s.index + 1
                };
              }),
              req.sourceLang,
              req.targetLang,
              signal,
              {
                previous,
                next,
                seriesContext,
                episodeContext: hasEpisodeContext ? episodeContext : null,
                seriesNotes,
                ragTrace
              }
            ),
          'translate',
          pct,
          signal
        );

        const batchResult: TranslatedSegmentDTO[] = [];
        let matchedInSlice = 0;
        for (const seg of slice) {
          if (map[seg.id]) {
            const dto = { id: seg.id, translatedText: map[seg.id] };
            translated.push(dto);
            translatedById.set(seg.id, map[seg.id]);
            batchResult.push(dto);
            matchedInSlice++;
          }
        }
        if (batchResult.length > 0) {
          this.ctx.emitTranslationBatch(batchResult);
        }

        const missing = slice.filter((s) => !translatedById.has(s.id));
        if (missing.length === 0) {
          cursor = endIdx;
        } else {
          // Output was truncated or skipped some lines: adapt batchSize down and resend ONLY the missing part
          if (matchedInSlice > 0) {
            batchSize = Math.max(20, Math.min(batchSize, Math.max(20, matchedInSlice - 4)));
          } else {
            batchSize = Math.max(12, Math.floor(batchSize / 2));
          }

          // Prevent infinite loop if a single line persistently fails to return
          let progressed = matchedInSlice > 0;
          for (const m of missing) {
            const attempts = (retryCountById.get(m.id) || 0) + 1;
            retryCountById.set(m.id, attempts);
            if (attempts >= 3 && !progressed) {
              // Fallback to original text after 3 failed attempts on the exact same line
              const dto = { id: m.id, translatedText: m.originalText };
              translated.push(dto);
              translatedById.set(m.id, m.originalText);
              this.ctx.emitTranslationBatch([dto]);
            }
          }
          // Cursor stays at the first still-untranslated segment in the next loop iteration
        }
      }

      const qualityItems = validSegments.map((seg) => {
        const slotDuration = seg.end - seg.start;
        const durationSec = slotDuration < 0.4 ? slotDuration : this.measureActiveSpeechDuration(
          origPeaks, totalDuration, seg.start, seg.end, speechThreshold
        );
        return {
          id: seg.id,
          text: seg.text,
          sourceText: seg.text,
          translatedText: translatedById.get(seg.id) ?? '',
          start: seg.start,
          end: seg.end,
          durationSec,
          spokenDurationSec: durationSec,
          speaker: seg.speaker,
          speakingStyle: seg.speakingStyle,
          ...(seg.prosodyHint ? { prosodyHint: seg.prosodyHint } : {}),
          ...(seg.audioEmotion ? { audioEmotion: seg.audioEmotion } : {}),
          continuesNext: seg.continuesNext
        };
      });
      const improved = await runPostTranslationQualityGate(qualityItems, {
        sameLanguage: req.sourceLang.trim().toLowerCase() === req.targetLang.trim().toLowerCase(),
        keepUnintelligibleSpeech: this.shouldKeepNonverbal(),
        signal,
        translateBatch: async (items, context, retrySignal) => {
          await this.ctx.waitIfPaused(retrySignal);
          this.ctx.emitProgress(
            'translate',
            `Çeviri kalite kontrolü: ${items.length} replik yeniden çevriliyor...`,
            97
          );
          return this.ctx.runWithRateLimitRetry(
            () => this.ctx.gptService.translateBatch(items, req.sourceLang, req.targetLang, retrySignal, {
              ...context,
              seriesNotes,
              episodeContext: hasEpisodeContext ? episodeContext : null
            }),
            'translate',
            97,
            retrySignal
          );
        }
      });
      if (improved.length) {
        for (const dto of improved) translatedById.set(dto.id, dto.translatedText);
        const improvedById = new Map(improved.map((dto) => [dto.id, dto]));
        for (let i = 0; i < translated.length; i++) {
          const dto = improvedById.get(translated[i].id);
          if (dto) translated[i] = dto;
        }
        this.ctx.emitTranslationBatch(improved);
      }

      this.ctx.emitProgress('translate', 'Çeviri tamamlandı.', 100);
      return translated;
    } finally {
      this.ctx.endJob(controller);
    }
  }
}
