import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CombinedLineResult } from '../ai/ai.types';
import { writeTextAtomically } from '../atomic-file';
import type { AudioJudgeReport, AudioJudgeRequest } from './audio-judge.service';
import type {
  CombinedBatchProgress, CombinedEpisodeRequest, CombinedEpisodeResult, CombinedPipelineOptions
} from './combined-pipeline.service';
import type { SegmentTimingUpdate, SynthesizeDubRequest, SynthesizeDubResult } from './dubbing.types';
import type { EpisodeBrief } from './episode-recon.service';

export type PipelineMode = 'autopilot' | 'stepped';
export type PipelineStage = 'recon' | 'combined' | 'dub' | 'completed';
export type PipelineWorkStage = Exclude<PipelineStage, 'completed'>;
export type PipelineStatus = 'idle' | 'running' | 'paused' | 'waiting_review' | 'completed' | 'error';
export type SeriesNoteDecision = 'approve' | 'dismiss';

export interface PipelineFeedbackInput {
  text: string;
  stage: PipelineWorkStage;
}

export interface PipelineFeedbackEntry extends PipelineFeedbackInput {
  id: string;
  scope: 'episode' | 'series_candidate';
  suggestedNote?: string;
  appliedAt: number;
  seriesNoteDecision?: 'pending' | 'approved' | 'dismissed';
}

export interface StartUnifiedPipelineRequest extends Omit<CombinedEpisodeRequest, 'episodeBrief' | 'userFeedbackNotes'> {
  projectId: string;
  mode: PipelineMode;
  duration: number;
  mediaId?: string;
  existingDubTrackPath?: string;
  instrumentalPath?: string;
}

export interface PipelineStageProgress {
  percent: number;
  detail: string;
  current?: number;
  total?: number;
  subStage?: 'uvr' | 'recon' | 'cam' | 'combined' | 'delta' | 'dub';
}

export interface PipelineActivityEntry {
  ts: number;
  stage: PipelineStage | 'uvr';
  message: string;
  level?: 'info' | 'warn' | 'error';
}

interface PipelineUvrOutput {
  backingVocalPath?: string;
  cleanBackgroundPath?: string;
  instrumentalPath?: string;
  vocalPath?: string;
  segmentTimingUpdates?: SegmentTimingUpdate[];
}

export interface PipelineCheckpoint {
  projectId: string;
  runId: string;
  mode: PipelineMode;
  currentStage: PipelineStage;
  status: PipelineStatus;
  pauseRequested: boolean;
  uvrStatus?: 'pending' | 'running' | 'cached' | 'done' | 'skipped';
  stageProgress?: PipelineStageProgress;
  activityLog?: PipelineActivityEntry[];
  episodeBrief?: EpisodeBrief;
  combinedSummary?: {
    totalSegments: number;
    speakerChangedCount: number;
    deltaRetranslatedCount: number;
    speakerChangedIds?: string[];
    frameVerifiedCount?: number;
    frameCorrectedCount?: number;
    overlapDecisionAdjustedCount?: number;
  };
  combinedProgress?: { completedBatches: number; totalBatches: number };
  judgeReport?: AudioJudgeReport;
  feedbackHistory: PipelineFeedbackEntry[];
  error?: string;
  updatedAt: number;
  output?: {
    revision: number;
    mediaId?: string;
    lines: CombinedLineResult[];
    dub?: SynthesizeDubResult;
    uvr?: PipelineUvrOutput;
  };
}

interface StoredCheckpoint extends PipelineCheckpoint {
  request: StartUnifiedPipelineRequest;
  stageComplete: boolean;
  stageFeedbackCount: number;
  combinedBatches: CombinedBatchProgress[];
}

interface PipelineDependencies {
  projectDirectory(projectId: string): string;
  ensureUvr?(request: StartUnifiedPipelineRequest): Promise<(PipelineUvrOutput & { cached?: boolean }) | null>;
  runRecon(request: CombinedEpisodeRequest): Promise<EpisodeBrief>;
  runCombined(request: CombinedEpisodeRequest, options: CombinedPipelineOptions): Promise<CombinedEpisodeResult>;
  runDub(request: SynthesizeDubRequest): Promise<SynthesizeDubResult>;
  runDubFeedbackRepair?(request: AudioJudgeRequest, onClipJudged?: (done: number, total: number) => void): Promise<AudioJudgeReport>;
  appendSeriesNote(projectId: string, note: string): void;
  onUpdated(state: PipelineCheckpoint): void;
  hasConflictingJob?: () => boolean;
}

const nextStage: Record<PipelineWorkStage, PipelineStage> = {
  recon: 'combined', combined: 'dub', dub: 'completed'
};
const pauseAtBatchBoundary = Symbol('pauseAtBatchBoundary');
const MAX_FEEDBACK_LENGTH = 1000;
const lineReference = /#\s*(\d+)|\b(?:satır|satir|replik|line|segment)\s+(\d+)|(\d+)\.?\s+(?=satır|satir|replik)/giu;

export function classifyPipelineFeedback(text: string): PipelineFeedbackEntry['scope'] {
  const normalized = text.normalize('NFKC').toLocaleLowerCase('tr').replace(/ı/g, 'i')
    .normalize('NFD').replace(/\p{M}/gu, '');
  const episode = /#\s*\d+|\b(?:satir|replik|line|segment|sahne|scene)\s*\d+|\d+\.?\s*(?:satir|replik|sahne)|\b(?:bu|o|son|ilk|tekil)\s+(?:sahne|replik|bolum|satir)|\b(?:this|that|last|first)\s+(?:scene|line|episode)|\d{1,2}:\d{2}/;
  const series = /\bhitap|\b(?:tek|cift)\s*ses|\b(?:ses|karakter)\s*ton|\b(?:ton|tonlama|terim|sozluk)\b|\bseri\s*genel|\b(?:her\s+bolum|her\s+zaman|daima)\b|\b(?:address|single\s+voice|dual\s+voice|two\s+voices|character\s+tone|tone|glossary|terminology|series[- ]wide|always)\b/;
  return !episode.test(normalized) && series.test(normalized) ? 'series_candidate' : 'episode';
}

export class PipelineOrchestratorService {
  // The dubbing services share one active media job and provider usage context.
  private active?: StoredCheckpoint;

  constructor(private readonly deps: PipelineDependencies) {}

  startUnifiedPipeline(request: StartUnifiedPipelineRequest): PipelineCheckpoint {
    if (!request.projectId?.trim() || !['autopilot', 'stepped'].includes(request.mode) ||
        !Number.isFinite(request.duration) || request.duration <= 0 ||
        !request.segments?.some(({ text }) => text.trim())) {
      throw new Error('PIPELINE_INVALID_INPUT');
    }
    this.assertAvailable();
    const previous = this.read(request.projectId);
    if (previous && previous.status !== 'completed') throw new Error('PIPELINE_ALREADY_STARTED');
    return this.launch({
      request, projectId: request.projectId, runId: randomUUID(), mode: request.mode,
      currentStage: 'recon', status: 'idle', pauseRequested: false, stageComplete: false,
      uvrStatus: request.vocalPath ? 'cached' : request.sourceFilePath ? 'pending' : 'skipped',
      activityLog: [{ ts: Date.now(), stage: 'recon', message: `Pipeline başlatıldı (${request.mode === 'autopilot' ? 'Oto-Pilot' : 'Duraklı'} · ${request.segments.length} satır)` }],
      feedbackHistory: [], stageFeedbackCount: 0, combinedBatches: [], updatedAt: previous?.updatedAt ?? 0
    });
  }

  resetPipeline(projectId: string): boolean {
    if (this.active?.projectId === projectId) throw new Error('PIPELINE_BUSY');
    try {
      rmSync(this.checkpointPath(projectId), { force: true });
    } catch {
      return false;
    }
    return true;
  }

  getPipelineState(projectId: string): PipelineCheckpoint | null {
    const state = this.active?.projectId === projectId ? this.active : this.read(projectId);
    return state ? this.snapshot(state) : null;
  }

  pausePipeline(projectId: string): PipelineCheckpoint {
    const state = this.requireState(projectId);
    if (state.status === 'running' && !state.pauseRequested) this.save(state, { pauseRequested: true });
    return this.snapshot(state);
  }

  resumePipeline(projectId: string): PipelineCheckpoint {
    const state = this.requireState(projectId);
    if (state.status === 'running' || state.status === 'completed') return this.snapshot(state);
    this.assertAvailable();
    return this.launch(state);
  }

  submitPipelineFeedback(projectId: string, input: PipelineFeedbackInput): PipelineCheckpoint {
    const state = this.requireState(projectId);
    const text = input.text?.trim();
    if (!text || text.length > MAX_FEEDBACK_LENGTH || input.stage !== state.currentStage ||
        !['waiting_review', 'paused', 'error'].includes(state.status)) {
      throw new Error('PIPELINE_INVALID_FEEDBACK');
    }
    const scope = classifyPipelineFeedback(text);
    const entry: PipelineFeedbackEntry = {
      id: randomUUID(), stage: input.stage, text, scope, appliedAt: Date.now(),
      ...(scope === 'series_candidate' ? {
        suggestedNote: text.replace(/\s+/g, ' '), seriesNoteDecision: 'pending'
      } : {})
    };
    this.save(state, {
      feedbackHistory: [...state.feedbackHistory, entry],
      episodeBrief: state.episodeBrief && {
        ...state.episodeBrief,
        userFeedbackNotes: [...new Set([...state.episodeBrief.userFeedbackNotes, text])]
      }
    });
    return this.snapshot(state);
  }

  resolveSeriesNoteFeedback(projectId: string, feedbackId: string, decision: SeriesNoteDecision): PipelineCheckpoint {
    const state = this.requireState(projectId);
    const entry = state.feedbackHistory.find(({ id }) => id === feedbackId);
    if (!entry || !['approve', 'dismiss'].includes(decision) || entry.scope !== 'series_candidate') {
      throw new Error('PIPELINE_INVALID_FEEDBACK');
    }
    if (entry.seriesNoteDecision !== 'pending') return this.snapshot(state);
    if (decision === 'approve') {
      if (!entry.suggestedNote) throw new Error('PIPELINE_INVALID_FEEDBACK');
      this.deps.appendSeriesNote(projectId, entry.suggestedNote);
    }
    this.save(state, {
      feedbackHistory: state.feedbackHistory.map((item) => item === entry ? {
        ...item, seriesNoteDecision: decision === 'approve' ? 'approved' : 'dismissed'
      } : item)
    });
    return this.snapshot(state);
  }

  private assertAvailable(): void {
    if (this.active || this.deps.hasConflictingJob?.()) throw new Error('PIPELINE_BUSY');
  }

  private requireState(projectId: string): StoredCheckpoint {
    const state = this.active?.projectId === projectId ? this.active : this.read(projectId);
    if (!state) throw new Error('PIPELINE_NOT_STARTED');
    return state;
  }

  private checkpointPath(projectId: string): string {
    return join(this.deps.projectDirectory(projectId), 'pipeline-checkpoint.json');
  }

  private read(projectId: string): StoredCheckpoint | null {
    let content: string;
    try {
      content = readFileSync(this.checkpointPath(projectId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const state = JSON.parse(content) as StoredCheckpoint;
    if (state.projectId !== projectId || state.request?.projectId !== projectId || !state.runId) {
      throw new Error('PIPELINE_INVALID_CHECKPOINT');
    }
    const changes: Partial<StoredCheckpoint> = {};
    if (String(state.currentStage) === 'judge') {
      if (state.stageComplete || state.status === 'completed') {
        Object.assign(changes, { currentStage: 'completed', status: 'completed', stageComplete: false, pauseRequested: false });
      } else {
        Object.assign(changes, { currentStage: 'dub', stageComplete: true });
      }
    }
    if (state.stageProgress && String(state.stageProgress.subStage) === 'judge') {
      changes.stageProgress = { ...state.stageProgress, subStage: 'dub' };
    }
    if (state.activityLog?.some(({ stage }) => String(stage) === 'judge')) {
      changes.activityLog = state.activityLog.map((entry) =>
        String(entry.stage) === 'judge' ? { ...entry, stage: 'dub' } : entry);
    }
    if (state.feedbackHistory.some(({ stage }) => String(stage) === 'judge')) {
      changes.feedbackHistory = state.feedbackHistory.map((entry) =>
        String(entry.stage) === 'judge' ? { ...entry, stage: 'dub' } : entry);
    }
    if ((changes.status ?? state.status) === 'running') {
      Object.assign(changes, { status: 'paused', pauseRequested: false });
    }
    if (Object.keys(changes).length) this.save(state, changes);
    return state;
  }

  private snapshot(state: StoredCheckpoint): PipelineCheckpoint {
    const { request: _request, stageComplete: _complete, stageFeedbackCount: _count, combinedBatches: _batches, ...snapshot } = state;
    return structuredClone(snapshot);
  }

  private save(state: StoredCheckpoint, changes: Partial<StoredCheckpoint>): void {
    const updatedAt = Math.max(Date.now(), state.updatedAt + 1);
    const next = { ...state, ...changes, updatedAt };
    const file = this.checkpointPath(state.projectId);
    mkdirSync(dirname(file), { recursive: true });
    writeTextAtomically(file, JSON.stringify(next));
    Object.assign(state, next);
    try {
      this.deps.onUpdated(this.snapshot(state));
    } catch (error) {
      console.warn('[Pipeline] Could not notify the renderer', error);
    }
  }

  private launch(state: StoredCheckpoint): PipelineCheckpoint {
    this.active = state;
    try {
      this.save(state, { status: 'running', pauseRequested: false, error: undefined });
    } catch (error) {
      this.active = undefined;
      throw error;
    }
    void this.run(state).catch((error) => console.error('[Pipeline] Could not save pipeline state', error));
    return this.snapshot(state);
  }

  private async run(state: StoredCheckpoint): Promise<void> {
    try {
      while (state.currentStage !== 'completed') {
        const stage = state.currentStage;
        const newFeedback = state.feedbackHistory.slice(state.stageFeedbackCount);
        const hasNewFeedback = newFeedback.length > 0;
        const reviewAgain = hasNewFeedback && (stage === 'combined' || stage === 'dub');
        if (state.stageComplete && !reviewAgain) {
          const currentStage = nextStage[stage];
          this.save(state, {
            currentStage, stageComplete: false, stageFeedbackCount: state.feedbackHistory.length,
            ...(currentStage === 'completed' ? { status: 'completed' } : {})
          });
          continue;
        }
        this.save(state, {
          stageComplete: false,
          ...(stage === 'dub' ? { output: this.withProjectEdits(state) } : { stageFeedbackCount: state.feedbackHistory.length }),
          ...(stage === 'combined' && hasNewFeedback ? { combinedBatches: [], combinedProgress: undefined } : {})
        });
        const repair = this.deps.runDubFeedbackRepair;
        const { output } = state;
        const result = stage === 'dub' && hasNewFeedback && output?.dub && repair
          ? await this.repairDubFeedback(state, output, output.dub, newFeedback, repair)
          : await this.runStage(state, stage);
        const status = state.pauseRequested ? 'paused' : state.mode === 'stepped' ? 'waiting_review' : 'running';
        this.save(state, { ...result, stageComplete: true, stageFeedbackCount: state.feedbackHistory.length, status, pauseRequested: false });
        if (status !== 'running') return;
      }
    } catch (error) {
      this.save(state, error === pauseAtBatchBoundary
        ? { status: 'paused', pauseRequested: false }
        : { status: 'error', pauseRequested: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.active = undefined;
    }
  }

  private appendLog(
    state: StoredCheckpoint,
    stage: PipelineStage | 'uvr',
    message: string,
    level: 'info' | 'warn' | 'error' = 'info'
  ): PipelineActivityEntry[] {
    const next = [...(state.activityLog ?? []), { ts: Date.now(), stage, message, level }];
    return next.length > 40 ? next.slice(-40) : next;
  }

  private resolveFeedback(request: StartUnifiedPipelineRequest, feedback: PipelineFeedbackEntry[]) {
    const userFeedbackNotes = [...new Set(feedback.map(({ text }) => text))];
    const feedbackSegmentIds = new Set<string>();
    const modelFeedback = [...userFeedbackNotes].reverse().map((note) => note.replace(lineReference, (match, hash, label, ordinal) => {
      const segment = request.segments[Number(hash ?? label ?? ordinal) - 1];
      if (!segment) return match;
      feedbackSegmentIds.add(segment.id);
      return `${match} [subtitle ID: ${segment.id}]`;
    }));
    return { userFeedbackNotes, modelFeedback, feedbackSegmentIds: [...feedbackSegmentIds] };
  }

  private async runStage(state: StoredCheckpoint, stage: PipelineWorkStage): Promise<Partial<StoredCheckpoint>> {
    const { request, episodeBrief, output } = state;
    const { userFeedbackNotes, modelFeedback } = this.resolveFeedback(request, state.feedbackHistory);
    switch (stage) {
      case 'recon': {
        let uvrStatus = state.uvrStatus ?? (request.vocalPath ? 'cached' : 'skipped');
        if (!request.vocalPath && !output?.uvr && request.sourceFilePath && this.deps.ensureUvr) {
          this.save(state, {
            uvrStatus: 'running',
            stageProgress: { percent: 10, detail: 'UVR vokal ve arka plan ayrımı çalışıyor...', subStage: 'uvr' },
            activityLog: this.appendLog(state, 'uvr', 'UVR vokal ayrımı başlatıldı')
          });
          const separated = await this.deps.ensureUvr(request);
          if (separated) {
            uvrStatus = separated.cached ? 'cached' : 'done';
            const { instrumentalPath, vocalPath, backingVocalPath, cleanBackgroundPath, segmentTimingUpdates } = separated;
            const timings = new Map(segmentTimingUpdates?.map((update) => [update.id, update]));
            this.save(state, {
              request: {
                ...request,
                vocalPath,
                segments: request.segments.map((segment) => {
                  const timing = timings.get(segment.id);
                  return timing ? { ...segment, start: timing.start, end: timing.end } : segment;
                })
              },
              output: {
                revision: (output?.revision ?? 0) + 1,
                mediaId: request.mediaId,
                lines: output?.lines ?? [],
                dub: output?.dub,
                uvr: { instrumentalPath, vocalPath, backingVocalPath, cleanBackgroundPath, segmentTimingUpdates }
              },
              uvrStatus,
              stageProgress: { percent: 100, detail: separated.cached ? 'Önbellekteki UVR vokali kullanıldı' : 'UVR ayrımı tamamlandı', subStage: 'uvr' },
              activityLog: this.appendLog(state, 'uvr', separated.cached ? 'Önbellekteki UVR vokal dosyası bulundu' : 'UVR vokal ve arka plan ayrımı tamamlandı')
            });
          }
        }
        this.save(state, {
          uvrStatus,
          stageProgress: { percent: 25, detail: 'Bölüm keşfi (Wiki & LN taraması) çalışıyor...', subStage: 'recon' },
          activityLog: this.appendLog(state, 'recon', 'Bölüm keşfi (Recon) başlatıldı')
        });
        const brief = await this.deps.runRecon({ ...state.request, userFeedbackNotes: modelFeedback });
        return {
          uvrStatus,
          episodeBrief: { ...brief, userFeedbackNotes },
          stageProgress: { percent: 100, detail: `Keşif bitti · ${brief.characters.length} karakter, ${brief.scenes.length} sahne`, subStage: 'recon' },
          activityLog: this.appendLog(state, 'recon', `Keşif tamamlandı: ${brief.characters.length} karakter, ${brief.scenes.length} sahne, ${brief.toolCallTrace.length} araç çağrısı`)
        };
      }
      case 'combined': {
        this.save(state, {
          stageProgress: { percent: 5, detail: 'Akustik analiz (CAM++) ve birleşik çeviri başlıyor...', subStage: 'combined' },
          activityLog: this.appendLog(state, 'combined', `Analiz + Çeviri başlatıldı (${request.segments.length} satır)`)
        });
        const result = await this.deps.runCombined({
          ...request, episodeBrief: episodeBrief && { ...episodeBrief, userFeedbackNotes: [] },
          userFeedbackNotes: modelFeedback
        }, {
          completedBatches: state.combinedBatches,
          onBatchDone: (batch) => {
            const done = batch.batchIndex + 1;
            const total = Math.max(1, batch.totalBatches);
            const percent = Math.min(95, Math.round((done / total) * 90) + 5);
            this.save(state, {
              combinedBatches: [...state.combinedBatches, batch],
              combinedProgress: { completedBatches: done, totalBatches: total },
              stageProgress: { percent, current: done, total, detail: `Analiz + Çeviri batch ${done}/${total}`, subStage: 'combined' },
              activityLog: this.appendLog(state, 'combined', `Batch ${done}/${total} tamamlandı (${batch.lines.length} satır)`)
            });
            if (state.pauseRequested) throw pauseAtBatchBoundary;
          }
        });
        const frameCorrectedCount = result.frameVerificationTrace?.filter(({ changed }) => changed).length ?? 0;
        const changeSummary = frameCorrectedCount > 0
          ? `${result.speakerChangedIds.length} konuşmacı düzeltmesi (${frameCorrectedCount} sahne karesi)`
          : `${result.speakerChangedIds.length} CAM++ düzeltmesi`;
        return {
          episodeBrief: { ...result.episodeBrief, userFeedbackNotes },
          combinedSummary: {
            totalSegments: result.lines.length,
            speakerChangedCount: result.speakerChangedIds.length,
            deltaRetranslatedCount: result.speakerChangedIds.length,
            speakerChangedIds: result.speakerChangedIds,
            ...(result.frameVerificationTrace ? {
              frameVerifiedCount: result.frameVerificationTrace.filter(({ status }) => status === 'verified').length,
              frameCorrectedCount
            } : {}),
            ...(result.overlapDecisionAdjustedCount !== undefined
              ? { overlapDecisionAdjustedCount: result.overlapDecisionAdjustedCount }
              : {})
          },
          combinedBatches: [], combinedProgress: undefined,
          stageProgress: { percent: 100, current: result.lines.length, total: result.lines.length, detail: `${result.lines.length} satır analiz ve çeviri tamamlandı`, subStage: 'combined' },
          activityLog: this.appendLog(state, 'combined', `Analiz + Çeviri tamamlandı: ${result.lines.length} satır, ${changeSummary}`),
          output: { revision: (output?.revision ?? 0) + 1, mediaId: request.mediaId, lines: result.lines, uvr: output?.uvr }
        };
      }
      case 'dub': {
        this.save(state, {
          stageProgress: { percent: 5, detail: 'TTS dublaj üretimi ve ses miksajı çalışıyor...', subStage: 'dub' },
          activityLog: this.appendLog(state, 'dub', `Dublaj başlatıldı (${output?.lines.length ?? 0} satır)`)
        });
        const dub = await this.deps.runDub(this.dubRequest(state));
        const updates = new Map(dub.segmentUpdates?.map((update) => [update.id, update]));
        let activityLog = this.appendLog(state, 'dub', `Dublaj tamamlandı: ${dub.synthesizedIds.length} klip sentezlendi`);
        const summary = dub.inlineJudgeSummary;
        if (summary) {
          activityLog = this.appendLog({ ...state, activityLog }, 'dub',
            `Sentez içi ses hakemi · ${summary.screenedCount} tarandı · ${summary.fastAcceptedCount} hızlı onay · ${summary.repairedCount} onarım · ${summary.overlapIslandsChecked} çakışma grubu, ${summary.overlapIslandsAdjusted} ayar` +
              (summary.skippedUnsupportedAudio ? ' · model ses girdisini desteklemiyor' : ''));
        }
        return {
          stageProgress: { percent: 100, current: dub.synthesizedIds.length, total: output?.lines.length ?? dub.synthesizedIds.length, detail: `${dub.synthesizedIds.length} satır seslendirildi`, subStage: 'dub' },
          activityLog,
          judgeReport: undefined,
          output: {
            ...output!, revision: output!.revision + 1, dub,
            lines: updates.size ? output!.lines.map((line) => {
              const update = updates.get(line.id);
              return update ? { ...line, ...update } : line;
            }) : output!.lines
          }
        };
      }
    }
  }

  private async repairDubFeedback(
    state: StoredCheckpoint,
    output: NonNullable<StoredCheckpoint['output']>,
    dub: SynthesizeDubResult,
    feedback: PipelineFeedbackEntry[],
    repair: NonNullable<PipelineDependencies['runDubFeedbackRepair']>
  ): Promise<Partial<StoredCheckpoint>> {
    const { modelFeedback, feedbackSegmentIds } = this.resolveFeedback(state.request, feedback);
    this.save(state, {
      stageProgress: { percent: 10, detail: 'Geri bildirim için hedefli dublaj onarımı çalışıyor...', subStage: 'dub' },
      activityLog: this.appendLog(state, 'dub', 'Hedefli dublaj onarımı başlatıldı')
    });
    const judgeReport = await repair({
      ...this.dubRequest(state), dubTrackPath: dub.dubTrackPath, fitBySegmentId: dub.fitBySegmentId,
      autoRepair: true, userFeedbackNotes: modelFeedback, feedbackSegmentIds,
      feedbackOnly: true, maxSuspectClips: 0, randomSpotCheckCount: 0
    }, (done, total) => {
      this.save(state, {
        stageProgress: {
          percent: Math.min(95, Math.round((done / Math.max(1, total)) * 85) + 10),
          current: done, total, detail: `Hedefli onarım için klip ${done}/${total} dinleniyor`, subStage: 'dub'
        }
      });
    });
    const updates = new Map(judgeReport.appliedSegmentUpdates.map((update) => [update.id, update]));
    // Inline updates are already reflected in the lines and may have since been edited in the renderer.
    const { segmentUpdates: _appliedUpdates, ...dubOutput } = dub;
    const detail = `Hedefli dublaj incelemesi tamamlandı · ${judgeReport.advice.length} klip, ${updates.size} satır onarıldı`;
    return {
      judgeReport,
      stageProgress: { percent: 100, current: judgeReport.advice.length, total: judgeReport.selected.length, detail, subStage: 'dub' },
      activityLog: this.appendLog(state, 'dub', detail),
      output: {
        ...output, revision: output.revision + 1,
        lines: output.lines.map((line) => {
          const update = updates.get(line.id);
          if (!update) return line;
          const { translatedText, speakingStyle, volume } = update;
          return {
            ...line,
            ...(translatedText !== undefined && { translatedText }),
            ...(speakingStyle !== undefined && { speakingStyle }),
            ...(volume !== undefined && { volume })
          };
        }),
        dub: { ...dubOutput, dubTrackPath: judgeReport.dubTrackPath, fitBySegmentId: judgeReport.fitBySegmentId }
      }
    };
  }

  private withProjectEdits({ projectId, runId, output }: StoredCheckpoint): PipelineCheckpoint['output'] {
    if (!output?.lines.length) return output;
    let content: string;
    try {
      content = readFileSync(join(this.deps.projectDirectory(projectId), 'project.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return output;
      throw error;
    }
    const project = JSON.parse(content) as {
      id: string;
      appliedPipelineOutput?: { runId: string; revision: number };
      mediaAssets?: { id: string }[];
      segments: Array<Partial<CombinedLineResult> & { id: string }>;
    };
    // Autopilot can reach the next stage before the renderer persists the previous result.
    const applied = project.appliedPipelineOutput;
    if (project.id !== projectId || applied?.runId !== runId || applied.revision !== output.revision ||
        (output.mediaId && !project.mediaAssets?.some((media) => media.id === output.mediaId))) return output;

    const edits = new Map(project.segments.map((segment) => [segment.id, segment]));
    const lines = output.lines.map((line) => {
      const edit = edits.get(line.id);
      if (!edit) return line;
      // Keep alignment and analysis metadata from the pipeline. Only import editable TTS fields.
      const updated = { ...line };
      for (const key of ['speaker', 'voice', 'translatedText', 'speakingStyle'] as const) {
        if (typeof edit[key] === 'string') updated[key] = edit[key];
      }
      if (Number.isFinite(edit.volume)) updated.volume = edit.volume;
      if (typeof edit.forceInstructions === 'boolean') updated.forceInstructions = edit.forceInstructions;
      return updated;
    });
    return { ...output, lines };
  }

  private dubRequest({ request, output }: StoredCheckpoint): SynthesizeDubRequest {
    const { projectId, projectName, seriesId, sourceFilePath, targetLang, duration, existingDubTrackPath } = request;
    const byId = new Map(request.segments.map((segment) => [segment.id, segment]));
    return {
      projectId, projectName, seriesId, sourceFilePath, targetLang, duration, existingDubTrackPath,
      vocalPath: output?.uvr?.vocalPath ?? request.vocalPath,
      instrumentalPath: output?.uvr?.instrumentalPath ?? request.instrumentalPath,
      segments: output!.lines.map((line) => {
        const { start, end, text, originalText } = byId.get(line.id)!;
        return { ...line, start, end, originalText: originalText || text };
      })
    };
  }
}
