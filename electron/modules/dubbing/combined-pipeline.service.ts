import { existsSync } from 'node:fs';
import { ConfigService } from '../../services/config.service';
import { FEMALE_VOICE_SET } from '../../services/voice-catalog';
import {
  KEEP_ORIGINAL_MARKER,
  isKeepOriginalText,
  isNonVerbalVocalization,
  type CombinedBatchItem,
  type CombinedLineResult,
  type SeriesCastHint,
  type TranslationContextWindow,
  type TranslationInputItem
} from '../ai/ai.types';
import type { EpisodeSharedContext } from '../series-brain/series-brain.types';
import {
  analyzeBatchWithMissingRetry,
  buildEpisodeSeriesCast,
  computeOverlapVolumes,
  collectPureClusterWinners,
  createCastNameResolver,
  finalizeEpisodeSpeakers,
  harmonizeClusterLines,
  normalizeAnalyzedSpeakerLine,
  type DiarizationService
} from './diarization.service';
import type { DubbingContext } from './dubbing-context';
import type { AnalyzeCharactersRequest } from './dubbing.types';
import {
  applyDualVoiceHints,
  formatEpisodeBriefForPrompt,
  runEpisodeRecon,
  type EpisodeBlueprintSummary,
  type EpisodeBrief
} from './episode-recon.service';
import { isNonDialogueMetaLine } from './non-dialogue-meta';
import { applyOverlapDecisionGate } from './overlap-decision-gate.service';
import {
  acousticConflict,
  detectOpeningVisualCast,
  extractSceneVerificationAudio,
  sceneSpeakerIdentity,
  selectUncertainGroupsForFrameVerification,
  verifyGroupSpeakerWithDecision2,
  type FrameVerificationRecord,
  type SceneSpeakerVerifierDeps
} from './scene-speaker-verifier.service';
import { isGenericSpeakerLabel, isVoiceprintName } from './speaker-labels';
import { runPostTranslationQualityGate } from './translation.service';
import { captureSceneFramesForAnalysis } from './video-frame-capture.service';

export interface CombinedEpisodeRequest extends AnalyzeCharactersRequest {
  segments: Array<AnalyzeCharactersRequest['segments'][number] & Pick<CombinedBatchItem, 'spokenDurationSec' | 'continuesNext'>>;
  sourceLang: string;
  targetLang: string;
  episodeBrief?: EpisodeBrief;
  userFeedbackNotes?: readonly string[];
}

export interface CombinedBatchProgress {
  batchIndex: number;
  totalBatches: number;
  lines: CombinedLineResult[];
}

type BatchFeedback = { userFeedbackNotes?: readonly string[] } | void;

export interface CombinedPipelineOptions {
  signal?: AbortSignal;
  completedBatches?: readonly CombinedBatchProgress[];
  onBatchDone?: (batch: CombinedBatchProgress) => BatchFeedback | Promise<BatchFeedback>;
}

export interface CombinedEpisodeResult {
  episodeBrief: EpisodeBrief;
  lines: CombinedLineResult[];
  speakerChangedIds: string[];
  frameVerificationTrace?: FrameVerificationRecord[];
  overlapDecisionAdjustedCount?: number;
}

type DeltaItem = TranslationInputItem & { translatedText: string };
type TranslateWithContext = (
  items: TranslationInputItem[],
  context: TranslationContextWindow,
  signal: AbortSignal
) => Promise<Record<string, string>>;

const COMBINED_BATCH_SIZE = 28;
const DELTA_BATCH_SIZE = 12;

function normalizeEpisodeTitleText(text: string): string {
  return text.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').replace(/\s+/g, ' ').toLowerCase();
}

function guessEpisodeKeyFromText(text: string): string | undefined {
  const s = text.trim();
  if (!s) return undefined;
  const se =
    s.match(/\bS0*(\d+)\s*[._-]?\s*E0*(\d+)\b/i) ||
    s.match(/season\s*0*(\d+)\D+ep(?:isode)?\s*0*(\d+)/i);
  if (se) return `S${Number(se[1])}E${String(Number(se[2])).padStart(2, '0')}`;
  const epOnly = s.match(/\b(?:ep(?:isode)?|b[öo]l[üu]m)\s*[-_.]?\s*0*(\d{1,3})\b/i);
  if (epOnly) return `S1E${String(Number(epOnly[1])).padStart(2, '0')}`;
  return undefined;
}

function inferEpisodeKeyFromSubtitles(
  segments: AnalyzeCharactersRequest['segments'],
  brain: NonNullable<DubbingContext['seriesBrainService']>,
  seriesId: string
): string | undefined {
  const candidates = segments.length <= 60 ? segments : [...segments.slice(0, 40), ...segments.slice(-20)];
  if (!candidates.length) return undefined;

  const episodes = typeof brain.listWikiEpisodes === 'function' ? brain.listWikiEpisodes(seriesId) : [];
  let bestTitleMatch: { key: string; titleLen: number; index: number } | undefined;
  if (episodes.length) {
    for (let index = 0; index < candidates.length; index++) {
      const normLine = normalizeEpisodeTitleText(candidates[index].text);
      if (normLine.length < 6) continue;
      for (const ep of episodes) {
        const normTitle = normalizeEpisodeTitleText(ep.title || '');
        if (normTitle.length < 6) continue;
        if (normLine === normTitle || (normLine.includes(normTitle) && normLine.length <= normTitle.length + 20)) {
          if (!bestTitleMatch || normTitle.length > bestTitleMatch.titleLen) {
            bestTitleMatch = { key: ep.key, titleLen: normTitle.length, index };
          }
        }
      }
    }
    if (bestTitleMatch) return bestTitleMatch.key;
  }

  for (const seg of candidates) {
    const text = seg.text.trim();
    if (!text || text.length > 80) continue;
    const isTitleLike = isNonDialogueMetaLine(seg) ||
      /^(?:ep(?:isode)?|b[öo]l[üu]m|season)\s*\d|\bS0*\d+\s*[._-]?\s*E0*\d+\b/i.test(text);
    if (!isTitleLike) continue;
    const guessed = (typeof brain.guessEpisodeKeyFromName === 'function'
      ? brain.guessEpisodeKeyFromName(text)
      : null) ?? guessEpisodeKeyFromText(text);
    if (guessed) return guessed;
  }
  return undefined;
}

function inferVolumeTag(
  explicitVolumeTag: string | undefined,
  episodeContext: EpisodeSharedContext | null
): string | undefined {
  if (explicitVolumeTag?.trim()) return explicitVolumeTag.trim();
  if (!episodeContext) return undefined;
  if (episodeContext.volumeTag?.trim()) return episodeContext.volumeTag.trim();
  const spanVol = episodeContext.lnSpans?.find((span) => span.volumeTag?.trim())?.volumeTag?.trim();
  if (spanVol) return spanVol;
  const raw = episodeContext.adaptationRaw ?? '';
  const match = /\b(?:vol(?:ume)?\.?\s*)0*(\d{1,3})\b/i.exec(raw);
  return match ? `Vol ${Number(match[1])}` : undefined;
}

function buildEpisodeBlueprintSummary(
  episodeContext: EpisodeSharedContext | null
): EpisodeBlueprintSummary | undefined {
  if (!episodeContext) return undefined;
  const episodeCharacters = (episodeContext.episodeCharacters ?? [])
    .map((c) => c.name.trim())
    .filter(Boolean);
  const hasAny = Boolean(
    episodeContext.episodeKey ||
    episodeContext.episodeTitle ||
    episodeContext.adaptationRaw ||
    episodeContext.plot ||
    episodeCharacters.length
  );
  if (!hasAny) return undefined;
  return {
    ...(episodeContext.episodeKey ? { episodeKey: episodeContext.episodeKey } : {}),
    ...(episodeContext.episodeTitle ? { episodeTitle: episodeContext.episodeTitle } : {}),
    ...(episodeContext.adaptationRaw ? { adaptationRaw: episodeContext.adaptationRaw } : {}),
    ...(episodeContext.plot ? { episodeSummary: episodeContext.plot } : {}),
    episodeCharacters
  };
}

function prioritizeCastForEpisode(
  rawWikiCast: readonly SeriesCastHint[],
  episodeCharacters: EpisodeSharedContext['episodeCharacters'] | undefined
): SeriesCastHint[] {
  if (!episodeCharacters?.length) return [...rawWikiCast];
  const byName = new Map<string, SeriesCastHint>();
  const byAlias = new Map<string, SeriesCastHint>();
  for (const entry of rawWikiCast) {
    byName.set(entry.name.trim().toLowerCase(), entry);
    for (const alias of entry.aliases ?? []) {
      const key = alias.trim().toLowerCase();
      if (key && !byAlias.has(key)) byAlias.set(key, entry);
    }
  }
  const seen = new Set<string>();
  const prioritized: SeriesCastHint[] = [];
  for (const epChar of episodeCharacters) {
    const key = epChar.name.trim().toLowerCase();
    if (!key) continue;
    const match = byName.get(key) ?? byAlias.get(key);
    const canonicalKey = (match?.name ?? epChar.name).trim().toLowerCase();
    if (seen.has(canonicalKey)) continue;
    seen.add(canonicalKey);
    if (match) {
      prioritized.push(match);
    } else {
      const gender = epChar.gender === 'female' || epChar.gender === 'male' ? epChar.gender : 'unknown';
      prioritized.push({
        name: epChar.name.trim(),
        aliases: [],
        gender,
        ageGroup: 'unknown',
        personality: epChar.personality ?? epChar.summary
      });
    }
  }
  for (const entry of rawWikiCast) {
    const key = entry.name.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      prioritized.push(entry);
    }
  }
  return prioritized;
}

function isMaterialSpeakerChange(before: string, after: string, canonicalName = (name: string) => name): boolean {
  const prev = sceneSpeakerIdentity(before, canonicalName);
  const next = sceneSpeakerIdentity(after, canonicalName);
  if (prev.base.toLowerCase() !== next.base.toLowerCase()) return true;
  if (prev.age && prev.age !== next.age) return true;
  return false;
}

export async function retranslateSpeakerChangedSegments(
  items: readonly DeltaItem[],
  beforeSpeakers: ReadonlyMap<string, string>,
  translate: TranslateWithContext,
  signal: AbortSignal,
  canonicalName?: (name: string) => string
): Promise<Map<string, string>> {
  const changed = items.flatMap(({ id, speaker }, index) => {
    const before = beforeSpeakers.get(id);
    if (!before || !speaker) return [];
    return isMaterialSpeakerChange(before, speaker, canonicalName) ? [index] : [];
  });
  const translations = new Map<string, string>();

  for (let start = 0; start < changed.length; start += DELTA_BATCH_SIZE) {
    let pending = changed.slice(start, start + DELTA_BATCH_SIZE);
    for (let attempt = 0; attempt < 3 && pending.length; attempt++) {
      signal.throwIfAborted();
      const targets = new Set(pending);
      const neighbors = (offset: number) => [...new Set(
        pending.flatMap((index) => [index + offset, index + 2 * offset])
      )].filter((index) => items[index] && !targets.has(index)).sort((a, b) => a - b);
      const contextLine = (index: number) => {
        const { id, speaker, speakingStyle, text } = items[index];
        return { id, speaker, delivery: speakingStyle, original: text };
      };

      const context: TranslationContextWindow = {
        previous: neighbors(-1).map((index) => ({
          ...contextLine(index),
          translated: translations.get(items[index].id) ?? items[index].translatedText
        })),
        next: neighbors(1).map(contextLine),
        speakerRefresh: pending.map((index) => ({
          id: items[index].id,
          previousSpeaker: beforeSpeakers.get(items[index].id)!,
          previousTranslation: items[index].translatedText
        }))
      };
      const candidates = await translate(pending.map((index) => {
        const { translatedText: _previousTranslation, ...item } = items[index];
        return { ...item, continuesNext: item.continuesNext && targets.has(index + 1) };
      }), context, signal);
      signal.throwIfAborted();
      pending = pending.filter((index) => {
        const { id } = items[index];
        const candidate = Object.hasOwn(candidates, id) && candidates[id];
        if (typeof candidate !== 'string' || !candidate.trim()) return true;
        translations.set(id, candidate.trim());
        return false;
      });
    }
    if (pending.length) {
      throw new Error(`Konuşmacı değişikliği sonrası çeviri eksik: ${pending.map((index) => items[index].id).join(', ')}`);
    }
  }
  return translations;
}

function waitForBatchFeedback(
  callback: NonNullable<CombinedPipelineOptions['onBatchDone']>,
  progress: CombinedBatchProgress,
  signal: AbortSignal
): Promise<BatchFeedback> {
  signal.throwIfAborted();
  return new Promise<BatchFeedback>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return callback(progress);
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class CombinedPipelineService {
  constructor(
    private readonly ctx: DubbingContext,
    private readonly diarization: Pick<DiarizationService, 'prepareEpisodeAcoustics' | 'saveClusterVoiceprints'>,
    private readonly sceneVerifierDeps: SceneSpeakerVerifierDeps = {}
  ) {}

  private cleanSegments(segments: CombinedEpisodeRequest['segments']): CombinedEpisodeRequest['segments'] {
    return segments.map((segment) => {
      const text = segment.originalText?.trim() || segment.text.trim();
      return { ...segment, text: this.ctx.cleanSubtitleText(text) || text };
    }).filter((segment) => segment.text.length > 0);
  }

  async runEpisodeRecon(
    req: AnalyzeCharactersRequest & { userFeedbackNotes?: readonly string[] },
    externalSignal?: AbortSignal
  ): Promise<EpisodeBrief> {
    externalSignal?.throwIfAborted();
    const segments = this.cleanSegments(req.segments);
    if (!segments.length) throw new Error('Bölüm keşfi için altyazı segmenti bulunamadı.');
    const controller = this.ctx.beginJob();
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    this.ctx.gptService.setActiveUsageContext({ projectId: req.projectId, projectName: req.projectName });
    try {
      return await this.reconEpisode({ ...req, segments }, signal);
    } finally {
      this.ctx.endJob(controller);
    }
  }

  private async reconEpisode(
    req: AnalyzeCharactersRequest & { userFeedbackNotes?: readonly string[] },
    signal: AbortSignal
  ): Promise<EpisodeBrief> {
    const brain = this.ctx.seriesBrainService;
    const { seriesId, sourceFilePath } = req;
    const studio = ConfigService.getStudioSettings();
    const mode = studio.speaker.sceneFrameVerification;
    const capture = mode !== 'off' &&
      sourceFilePath && existsSync(sourceFilePath);
    this.ctx.emitProgress('combined', 'Bölüm keşfi hazırlanıyor...', 2);
    const rawWikiCast = brain && seriesId ? brain.buildAnimeCastContext(seriesId) : [];
    const seriesNotes = brain && seriesId ? brain.getSeries(seriesId)?.notes : undefined;

    let episodeContext: EpisodeSharedContext | null = null;
    if (
      brain &&
      seriesId &&
      req.episodeKey !== 'off' &&
      typeof brain.resolveEpisodeSharedContext === 'function'
    ) {
      const explicitKey = req.episodeKey && req.episodeKey !== 'auto' ? req.episodeKey.trim() : undefined;
      const projectKey = !explicitKey
        ? ((typeof brain.guessEpisodeKeyFromName === 'function'
          ? brain.guessEpisodeKeyFromName(req.projectName || '')
          : null) ?? guessEpisodeKeyFromText(req.projectName || ''))
        : undefined;
      const effectiveEpisodeKey = explicitKey || projectKey || inferEpisodeKeyFromSubtitles(req.segments, brain, seriesId);
      episodeContext = await brain.resolveEpisodeSharedContext({
        projectId: req.projectId || '_global',
        projectName: req.projectName,
        seriesId,
        episodeKey: effectiveEpisodeKey,
        volumeTag: req.volumeTag,
        originalLines: req.segments.map((s) => s.text),
        wikiOnly: studio.rag.contextMode !== 'auto',
        episodeTokenBudget: studio.rag.episodeTokenBudget
      }).catch(() => null);
      signal.throwIfAborted();
    }

    const episodeBlueprint = buildEpisodeBlueprintSummary(episodeContext);
    const effectiveVolumeTag = inferVolumeTag(req.volumeTag, episodeContext);
    const wikiCast = prioritizeCastForEpisode(rawWikiCast, episodeContext?.episodeCharacters);

    const visualCastHints = capture ? await detectOpeningVisualCast({
      mode, sourceFilePath, segments: req.segments, wikiCast, signal,
      decisionModel: studio.dubbing.openRouterDecisionModel, projectId: req.projectId, projectName: req.projectName,
      lookupCharacter: brain && seriesId ? (name) => brain.searchWiki(seriesId, name, 'character', 3)
        .find(({ title }) => title.toLowerCase() === name.toLowerCase()) : undefined
    }, this.sceneVerifierDeps) : undefined;
    return runEpisodeRecon({
      segments: req.segments,
      episodeKey: episodeBlueprint?.episodeKey ?? req.episodeKey,
      volumeTag: effectiveVolumeTag,
      signal,
      seriesNotes,
      wikiCast: brain && seriesId ? wikiCast : undefined,
      episodeBlueprint,
      visualCastHints,
      userFeedbackNotes: req.userFeedbackNotes
    }, {
      chat: (request) => this.ctx.runWithRateLimitRetry(
        () => this.ctx.gptService.requestEpisodeReconChat(request), 'combined', 2, signal),
      ...(capture ? {
        captureSceneFrames: (timestampsSec, _reason, captureSignal) =>
          (this.sceneVerifierDeps.captureFrames ?? captureSceneFramesForAnalysis)({
            videoPath: sourceFilePath, timestampsSec, maxWidth: 640, signal: captureSignal
          })
      } : {}),
      ...(brain && seriesId ? {
        searchLn: (query, volumeTag, topK) => brain.queryRag(seriesId, query, topK, volumeTag, signal),
        lookupWiki: (query, limit) => brain.searchWiki(seriesId, query, 'all', limit)
          .filter((hit) => hit.type !== 'other')
      } : {})
    });
  }

  async runCombinedAnalyzeAndTranslate(
    req: CombinedEpisodeRequest,
    options: CombinedPipelineOptions = {}
  ): Promise<CombinedEpisodeResult> {
    options.signal?.throwIfAborted();
    const segments = this.cleanSegments(req.segments);
    if (!segments.length) throw new Error('İşlenecek altyazı segmenti bulunamadı.');
    if (new Set(segments.map(({ id }) => id)).size !== segments.length) {
      throw new Error('Altyazı segment kimlikleri benzersiz olmalıdır.');
    }

    const controller = this.ctx.beginJob();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const { sourceLang, targetLang, seriesId } = req;
    this.ctx.gptService.setActiveUsageContext({ projectId: req.projectId, projectName: req.projectName });
    const wait = async () => {
      signal.throwIfAborted();
      await this.ctx.waitIfPaused(signal);
      signal.throwIfAborted();
    };

    try {
      await wait();
      const studio = ConfigService.getStudioSettings();
      const keepOriginal = ConfigService.getTranslationRules().some(({ id, enabled }) => id === 'keep-nonverbal' && enabled);
      const brain = this.ctx.seriesBrainService;
      const seriesNotes = brain && seriesId ? brain.getSeries(seriesId)?.notes : undefined;
      const wikiCast = brain && seriesId ? brain.buildAnimeCastContext(seriesId) : [];
      const rawBrief = req.episodeBrief ?? await this.reconEpisode({ ...req, segments }, signal);
      const brief = applyDualVoiceHints(rawBrief, seriesNotes, wikiCast.map(({ name }) => name));
      const feedback = new Set([...(req.userFeedbackNotes ?? []), ...brief.userFeedbackNotes]);
      const resolveWikiName = createCastNameResolver(wikiCast);
      const episodeCharacters = brief.characters.map(({ canonicalName }) => ({
        name: resolveWikiName(canonicalName), gender: 'unknown'
      }));
      const seriesCast = buildEpisodeSeriesCast(wikiCast, episodeCharacters, [], 18);
      const cast = [...wikiCast, ...episodeCharacters];
      const canonicalName = createCastNameResolver(cast);

      await wait();
      const { diarization, enriched } = await this.diarization.prepareEpisodeAcoustics(
        req, segments, signal, studio,
        { scope: studio.speaker.voiceprintScope, seriesCast: wikiCast, episodeCharacters },
        'combined'
      );
      const enrichedById = new Map(enriched.map((item, index) => [item.id, { item, index }]));
      const lines: CombinedLineResult[] = [];
      const totalBatches = Math.ceil(enriched.length / COMBINED_BATCH_SIZE);
      const completedBatches = options.completedBatches ?? [];
      if (completedBatches.length > totalBatches || completedBatches.some((batch, index) => {
        const slice = enriched.slice(index * COMBINED_BATCH_SIZE, (index + 1) * COMBINED_BATCH_SIZE);
        const ids = new Set(batch.lines.map(({ id }) => id));
        return batch.batchIndex !== index || batch.totalBatches !== totalBatches ||
          ids.size !== slice.length || slice.some(({ id }) => !ids.has(id));
      })) throw new Error('PIPELINE_INVALID_CHECKPOINT');
      for (const batch of completedBatches) lines.push(...batch.lines);
      for (let index = completedBatches.length; index < totalBatches; index++) {
        await wait();
        const slice = enriched.slice(index * COMBINED_BATCH_SIZE, (index + 1) * COMBINED_BATCH_SIZE);
        const progress = 10 + Math.round(75 * index / totalBatches);
        this.ctx.emitProgress('combined', `Bölüm analiz ediliyor ve çevriliyor (${index + 1}/${totalBatches})...`, progress);
        const result = await analyzeBatchWithMissingRetry<typeof slice[number], CombinedLineResult>(
          slice, async (pending, resolved) => {
            await wait();
            const firstPending = enrichedById.get(pending[0].id)!.index;
            const previousLines = [...lines.slice(-6), ...resolved]
              .filter(({ id }) => enrichedById.get(id)!.index < firstPending)
              .slice(-6).map(({ id, speaker, voice, translatedText }) => ({
                id, speaker, voice, translated: translatedText, original: enrichedById.get(id)!.item.text
              }));
            const batch = await this.ctx.runWithRateLimitRetry(
              () => this.ctx.gptService.analyzeAndTranslateCombinedBatch(pending, {
                episodeBrief: brief, userFeedbackNotes: [...feedback], seriesNotes, seriesCast,
                sourceLang, targetLang, previousLines
              }, signal), 'combined', progress, signal);
            return { characters: [], lines: batch };
          }
        );
        signal.throwIfAborted();
        if (result.missingIds.length) throw new Error(`Birleşik analiz ve çeviri eksik: ${result.missingIds.join(', ')}`);
        const batch = result.lines.map((line) => {
          const { item } = enrichedById.get(line.id)!;
          const normalized = normalizeAnalyzedSpeakerLine(line, item);
          const knownMeta = /^(?:op|ed)$/i.test(item.speaker?.trim() ?? '') ? item.speaker!.trim().toUpperCase() : undefined;
          const speaker = knownMeta ?? normalized.speaker;
          const translatedText = isKeepOriginalText(normalized.translatedText) ||
            (keepOriginal && (/^(?:op|ed)$/i.test(speaker) || isNonVerbalVocalization(item.text)))
            ? KEEP_ORIGINAL_MARKER : normalized.translatedText;
          return { ...normalized, speaker, translatedText, prosodyHint: item.prosodyHint, audioEmotion: item.audioEmotion };
        });
        lines.push(...batch);
        if (options.onBatchDone) {
          const batchFeedback = await waitForBatchFeedback(options.onBatchDone, {
            batchIndex: index, totalBatches, lines: batch.map((line) => ({ ...line }))
          }, signal);
          for (const note of batchFeedback?.userFeedbackNotes ?? []) feedback.add(note);
        }
      }

      await wait();
      const beforeSpeakers = new Map(lines.map(({ id, speaker }) => [id, speaker]));
      const speakerMeta = new Map(enriched.map((item) => {
        const acoustic = diarization?.segments[item.id];
        return [item.id, { ...item, matchedVoice: item.matchedSpeaker ? acoustic?.matchedVoice : undefined }] as const;
      }));
      const episodeBrief: EpisodeBrief = { ...brief, userFeedbackNotes: [...feedback] };
      const frameMode = studio.speaker.sceneFrameVerification;
      const videoPath = req.sourceFilePath;
      const canVerifyFrames = (frameMode === 'decision-hybrid' || frameMode === 'on-demand') &&
        videoPath && existsSync(videoPath);
      const votes = new Map(enriched.map((item) => [item.id, {
        ...item, clusterId: diarization?.segments[item.id]?.clusterId,
        voiceprintEligible: diarization?.segments[item.id]?.voiceprintEligible
      }] as const));
      const winners = diarization?.clusters.length && (studio.speaker.camMode === 'full' || canVerifyFrames)
        ? collectPureClusterWinners(lines, votes) : new Map<string, never>();
      let harmonized = lines;
      if (diarization?.clusters.length && studio.speaker.camMode === 'full') {
        const identities = new Map([...winners].map(([clusterId, { winner }]) => [
          clusterId, {
            name: winner.name, voice: winner.voice,
            gender: FEMALE_VOICE_SET.has(winner.voice.toLowerCase()) ? 'female' as const : 'male' as const
          }
        ]));
        harmonized = harmonizeClusterLines(
          lines, speakerMeta, identities,
          new Map(diarization.clusters.map(({ clusterId, medianPitchHz }) => [clusterId, medianPitchHz])),
          true, canonicalName
        );
      }
      let frameVerificationTrace: FrameVerificationRecord[] | undefined;
      const frameUpdates = new Map<string, CombinedLineResult>();
      if (canVerifyFrames) {
        const verifiedLines = new Map<string, CombinedLineResult>();
        frameVerificationTrace = [];
        const acoustics = enriched.map((item) => ({
          ...item, clusterId: item.clusterId ?? diarization?.segments[item.id]?.clusterId ?? undefined
        }));
        const selectedGroups = selectUncertainGroupsForFrameVerification({
          mode: frameMode, lines, segments: acoustics, episodeBrief, canonicalName,
          sourceFilePath: videoPath, feedbackNotes: [...feedback], subtitleIds: req.segments.map(({ id }) => id),
          clusterSpeakers: new Map([...winners].map(([id, { winner }]) => [id, winner.name]))
        });
        const harmonizedById = new Map(harmonized.map((line) => [line.id, line]));
        const referencePaths = new Map<string, string | undefined>();
        const getReferenceImagePath = brain && seriesId ? (name: string) => {
          if (!referencePaths.has(name)) {
            const match = brain.searchWiki(seriesId, name, 'character', 3)
              .find(({ title }) => title.toLowerCase() === name.toLowerCase());
            referencePaths.set(name, match?.refImagePath);
          }
          return referencePaths.get(name);
        } : undefined;
        let audio: Promise<Map<string, Buffer>> | undefined;
        const anchorSegments = selectedGroups.map(({ audioSegment }) => audioSegment);
        const anchorIds = new Set(anchorSegments.map(({ id }) => id));
        const extractAudio = this.sceneVerifierDeps.extractAudio ?? extractSceneVerificationAudio;
        if (selectedGroups.length) {
          const totalLines = selectedGroups.reduce((total, { segments }) => total + segments.length, 0);
          this.ctx.emitProgress('combined', `${selectedGroups.length} sahne bloğu (${totalLines} replik) sahne kareleriyle doğrulanıyor...`, 87);
        }
        for (const { segments, audioSegment, fallbackSegmentIds } of selectedGroups) {
          await wait();
          const targets = segments.map((segment) => ({ segment, line: harmonizedById.get(segment.id)! }));
          const targetIds = new Set(segments.map(({ id }) => id));
          const indices = segments.map(({ id }) => enrichedById.get(id)!.index);
          const neighbors = enriched.slice(Math.max(0, Math.min(...indices) - 2), Math.max(...indices) + 3)
            .filter(({ id }) => !targetIds.has(id))
            .map((item) => ({ ...item, speaker: harmonizedById.get(item.id)?.speaker }));
          const results = await verifyGroupSpeakerWithDecision2({
            targets, audioSegmentId: audioSegment.id, fallbackSegmentIds, episodeBrief, wikiCast, canonicalName, sourceFilePath: videoPath,
            knownLines: harmonized, neighbors, getReferenceImagePath, signal,
            decisionModel: studio.dubbing.openRouterDecisionModel,
            projectId: req.projectId, projectName: req.projectName,
            getAudio: async (segment) => {
              if (!anchorIds.has(segment.id)) {
                return (await extractAudio([segment], videoPath, req.vocalPath, signal)).get(segment.id);
              }
              audio ??= extractAudio(anchorSegments, videoPath, req.vocalPath, signal);
              return (await audio).get(segment.id);
            }
          }, this.sceneVerifierDeps);
          for (const { line, record } of results) {
            frameVerificationTrace.push(record);
            if (record.status === 'verified') verifiedLines.set(line.id, line);
            if (line !== harmonizedById.get(line.id)) frameUpdates.set(line.id, line);
          }
        }
        const verifiedByCluster = new Map<string, Map<string, CombinedLineResult>>();
        for (const line of verifiedLines.values()) {
          const segment = votes.get(line.id);
          const cid = segment?.clusterId;
          if (!cid || !isVoiceprintName(line.speaker) || acousticConflict(line, segment)) continue;
          const identities = verifiedByCluster.get(cid) ?? new Map<string, CombinedLineResult>();
          identities.set(sceneSpeakerIdentity(line.speaker, canonicalName).name.toLowerCase(), line);
          verifiedByCluster.set(cid, identities);
        }
        const medians = new Map(diarization?.clusters.map(({ clusterId, medianPitchHz }) => [clusterId, medianPitchHz]));
        harmonized = harmonized.map((line) => {
          const direct = frameUpdates.get(line.id);
          if (direct) return direct;
          if (verifiedLines.has(line.id) || !isGenericSpeakerLabel(beforeSpeakers.get(line.id) ?? line.speaker) ||
              isNonDialogueMetaLine(line)) return line;
          const segment = votes.get(line.id);
          const clusterId = segment?.clusterId;
          if (!clusterId || isNonDialogueMetaLine(segment)) return line;
          const identities = verifiedByCluster.get(clusterId);
          if (identities?.size !== 1) return line;
          const [anchor] = identities.values();
          const known = segment.matchedSpeaker;
          if (known && isMaterialSpeakerChange(known, anchor.speaker, canonicalName)) return line;
          const pitch = segment.pitchHz ?? 0;
          const anchorSegment = votes.get(anchor.id);
          const anchorGender = anchorSegment?.audioGenderHint;
          const gender = segment.audioGenderHint;
          if (gender && gender !== 'uncertain' && anchorGender && anchorGender !== 'uncertain' && gender !== anchorGender) return line;
          const referencePitch = medians.get(clusterId) || anchorSegment?.pitchHz || 0;
          if (acousticConflict(anchor, segment) ||
              (pitch > 0 && referencePitch > 0 && Math.abs(pitch - referencePitch) >= 85)) return line;
          return { ...line, speaker: anchor.speaker, voice: anchor.voice,
            speakerReason: 'Sahne karesiyle doğrulanan konuşmacıyla aynı CAM++ kümesi.' };
        });
      }
      let finalized = finalizeEpisodeSpeakers(harmonized, cast, speakerMeta, true);
      if (frameUpdates.size) {
        // A verified age label can be sparse in this episode. Keep the evidence-backed label after cleanup.
        const verifiedAges = new Set([...frameUpdates.values()]
          .map(({ speaker }) => sceneSpeakerIdentity(speaker, canonicalName))
          .filter(({ age }) => !!age).map(({ name }) => name.toLowerCase()));
        finalized = finalized.map((line, index) => {
          const original = sceneSpeakerIdentity(harmonized[index].speaker, canonicalName);
          return verifiedAges.has(original.name.toLowerCase()) ? { ...line, speaker: original.name } : line;
        });
        const verifiedVoices = new Map(finalized.flatMap(({ id, speaker }) => {
          const update = frameUpdates.get(id);
          return update ? [[speaker.toLowerCase(), update.voice] as const] : [];
        }));
        finalized = finalized.map((line) => ({ ...line, voice: verifiedVoices.get(line.speaker.toLowerCase()) ?? line.voice }));
      }
      const episodeBriefPrompt = formatEpisodeBriefForPrompt(episodeBrief);
      const translate: TranslateWithContext = async (items, context, retrySignal) => {
        await wait();
        const progress = context.speakerRefresh ? 90 : 97;
        this.ctx.emitProgress('combined', context.speakerRefresh
          ? `Konuşmacısı değişen ${items.length} replik tazeleniyor...`
          : `Çeviri kalite kontrolü (${items.length} replik)...`, progress);
        return this.ctx.runWithRateLimitRetry(
          () => this.ctx.gptService.translateBatch(items, sourceLang, targetLang, retrySignal, {
            ...context, seriesNotes, episodeBriefPrompt
          }), 'combined', progress, retrySignal);
      };
      const translated = finalized.map(({ id, speaker, speakingStyle, translatedText }) => {
        const { item } = enrichedById.get(id)!;
        const { text, start, end, prosodyHint, audioEmotion, spokenDurationSec, continuesNext } = item;
        return { id, speaker, speakingStyle, translatedText, text, start, end,
          prosodyHint, audioEmotion, spokenDurationSec, continuesNext };
      });
      const refreshed = await retranslateSpeakerChangedSegments(translated, beforeSpeakers, translate, signal, canonicalName);
      const qualityItems = translated.map((item) => ({
        ...item, sourceText: item.text,
        translatedText: refreshed.get(item.id) ?? item.translatedText,
        durationSec: item.spokenDurationSec && item.spokenDurationSec > 0 ? item.spokenDurationSec : item.end - item.start
      }));
      const improved = await runPostTranslationQualityGate(qualityItems, {
        sameLanguage: sourceLang.trim().toLowerCase() === targetLang.trim().toLowerCase(),
        keepUnintelligibleSpeech: keepOriginal, signal, translateBatch: translate
      });
      const finalTranslations = new Map(qualityItems.map(({ id, translatedText }) => [id, translatedText]));
      for (const { id, translatedText } of improved) finalTranslations.set(id, translatedText);
      const standardVolumes = computeOverlapVolumes(
        finalized.map((line) => ({ ...line, translatedText: finalTranslations.get(line.id)! })),
        enriched, studio.speaker
      );
      const overlapDecision = studio.speaker.autoDuckOverlap &&
        (frameMode !== 'off' || studio.dubbing.audioJudgeMode !== 'off')
        ? await applyOverlapDecisionGate({
          lines: standardVolumes, segments: enriched, episodeSummary: episodeBrief.episodeSummary, signal,
          overlapDuckLevel: studio.speaker.overlapDuckLevel, decisionModel: studio.dubbing.openRouterDecisionModel,
          projectId: req.projectId, projectName: req.projectName
        }, this.sceneVerifierDeps) : undefined;
      const output = overlapDecision?.lines ?? standardVolumes;

      signal.throwIfAborted();
      const scope = studio.speaker.voiceprintScope;
      if (scope !== 'off' && (req.projectId || (scope === 'series' && seriesId)) && diarization?.clusters.length) {
        const eligibleVotes = new Map(votes);
        for (const line of finalized) {
          const segment = votes.get(line.id);
          if (segment?.voiceprintEligible && acousticConflict(line, segment)) {
            eligibleVotes.set(line.id, { ...segment, voiceprintEligible: false });
          }
        }
        const identities = new Map([...collectPureClusterWinners(finalized, eligibleVotes)]
          .filter(([, { winner, canRegisterVoiceprint }]) => canRegisterVoiceprint && isVoiceprintName(winner.name))
          .map(([clusterId, { winner }]) => [clusterId, {
            name: winner.name, voice: winner.voice,
            gender: FEMALE_VOICE_SET.has(winner.voice.toLowerCase()) ? 'female' as const : 'male' as const
          }]));
        if (identities.size) this.diarization.saveClusterVoiceprints(
          diarization.clusters, identities, seriesId, req.projectId, scope
        );
      }
      this.ctx.emitProgress('combined', `${output.length} replik analiz edildi ve çevrildi.`, 100);
      return {
        episodeBrief, lines: output, speakerChangedIds: [...refreshed.keys()],
        ...(frameVerificationTrace ? { frameVerificationTrace } : {}),
        ...(overlapDecision ? { overlapDecisionAdjustedCount: overlapDecision.adjustedIds.length } : {})
      };
    } finally {
      this.ctx.endJob(controller);
    }
  }
}

