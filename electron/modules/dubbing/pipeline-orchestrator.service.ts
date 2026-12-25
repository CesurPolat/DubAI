import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CombinedLineResult } from '../ai/ai.types';
import { writeTextAtomically } from '../atomic-file';
import type { AudioJudgeReport, AudioJudgeRequest } from './audio-judge.service';
import type {
  CombinedBatchProgress, CombinedEpisodeRequest, CombinedEpisodeResult, CombinedPipelineOptions
} from './combined-pipeline.service';
import type { SynthesizeDubRequest, SynthesizeDubResult } from './dubbing.types';
import type { EpisodeBrief } from './episode-recon.service';

export type PipelineMode = 'autopilot' | 'stepped';
export type PipelineStage = 'recon' | 'combined' | 'dub' | 'judge' | 'completed';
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
  vocalPath?: string;
  existingDubTrackPath?: string;
}

export interface PipelineCheckpoint {
  projectId: string;
  runId: string;
  mode: PipelineMode;
  currentStage: PipelineStage;
  status: PipelineStatus;
  pauseRequested: boolean;
  episodeBrief?: EpisodeBrief;
  combinedSummary?: { totalSegments: number; speakerChangedCount: number; deltaRetranslatedCount: number };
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
    uvr?: { instrumentalPath?: string; vocalPath?: string };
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
  ensureUvr?(request: StartUnifiedPipelineRequest): Promise<{ instrumentalPath?: string; vocalPath?: string } | null>;
  runRecon(request: CombinedEpisodeRequest): Promise<EpisodeBrief>;
  runCombined(request: CombinedEpisodeRequest, options: CombinedPipelineOptions): Promise<CombinedEpisodeResult>;
  runDub(request: SynthesizeDubRequest): Promise<SynthesizeDubResult>;
  runJudge(request: AudioJudgeRequest): Promise<AudioJudgeReport>;
  appendSeriesNote(projectId: string, note: string): void;
  onUpdated(state: PipelineCheckpoint): void;
  hasConflictingJob?: () => boolean;
}

const nextStage: Record<PipelineWorkStage, PipelineStage> = {
  recon: 'combined', combined: 'dub', dub: 'judge', judge: 'completed'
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
      feedbackHistory: [], stageFeedbackCount: 0, combinedBatches: [], updatedAt: previous?.updatedAt ?? 0
    });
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
    if (state.status === 'running') {
      this.save(state, { status: 'paused', pauseRequested: false });
    }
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
        const hasNewFeedback = state.feedbackHistory.length > state.stageFeedbackCount;
        const reviewAgain = hasNewFeedback && (stage === 'combined' || stage === 'judge');
        if (state.stageComplete && !reviewAgain) {
          const currentStage = nextStage[stage];
          this.save(state, {
            currentStage, stageComplete: false, stageFeedbackCount: state.feedbackHistory.length,
            ...(currentStage === 'completed' ? { status: 'completed' } : {})
          });
          continue;
        }
        this.save(state, {
          stageComplete: false, stageFeedbackCount: state.feedbackHistory.length,
          ...(stage === 'combined' && hasNewFeedback ? { combinedBatches: [], combinedProgress: undefined } : {})
        });
        const result = await this.runStage(state, stage);
        const status = state.pauseRequested ? 'paused' : state.mode === 'stepped' ? 'waiting_review' : 'running';
        this.save(state, { ...result, stageComplete: true, status, pauseRequested: false });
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

  private async runStage(state: StoredCheckpoint, stage: PipelineWorkStage): Promise<Partial<StoredCheckpoint>> {
    const { request, episodeBrief, output } = state;
    const userFeedbackNotes = [...new Set(state.feedbackHistory.map(({ text }) => text))];
    const feedbackSegmentIds = new Set<string>();
    const modelFeedback = [...userFeedbackNotes].reverse().map((note) => note.replace(lineReference, (match, hash, label, ordinal) => {
      const segment = request.segments[Number(hash ?? label ?? ordinal) - 1];
      if (!segment) return match;
      feedbackSegmentIds.add(segment.id);
      return `${match} [subtitle ID: ${segment.id}]`;
    }));
    switch (stage) {
      case 'recon': {
        let uvrResult: { instrumentalPath?: string; vocalPath?: string } | undefined = output?.uvr;
        if (!request.vocalPath && request.sourceFilePath && this.deps.ensureUvr) {
          const separated = await this.deps.ensureUvr(request);
          if (separated) {
            uvrResult = separated;
            if (separated.vocalPath) state.request.vocalPath = separated.vocalPath;
          }
        }
        const brief = await this.deps.runRecon({ ...state.request, userFeedbackNotes: modelFeedback });
        return {
          episodeBrief: { ...brief, userFeedbackNotes },
          ...(uvrResult ? {
            output: {
              revision: (output?.revision ?? 0) + 1,
              mediaId: request.mediaId,
              lines: output?.lines ?? [],
              dub: output?.dub,
              uvr: uvrResult
            }
          } : {})
        };
      }
      case 'combined': {
        const result = await this.deps.runCombined({
          ...request, episodeBrief: episodeBrief && { ...episodeBrief, userFeedbackNotes: [] },
          userFeedbackNotes: modelFeedback
        }, {
          completedBatches: state.combinedBatches,
          onBatchDone: (batch) => {
            this.save(state, {
              combinedBatches: [...state.combinedBatches, batch],
              combinedProgress: { completedBatches: batch.batchIndex + 1, totalBatches: batch.totalBatches }
            });
            if (state.pauseRequested) throw pauseAtBatchBoundary;
          }
        });
        return {
          episodeBrief: { ...result.episodeBrief, userFeedbackNotes },
          combinedSummary: {
            totalSegments: result.lines.length,
            speakerChangedCount: result.speakerChangedIds.length,
            deltaRetranslatedCount: result.speakerChangedIds.length
          },
          combinedBatches: [], combinedProgress: undefined,
          output: { revision: (output?.revision ?? 0) + 1, mediaId: request.mediaId, lines: result.lines, uvr: output?.uvr }
        };
      }
      case 'dub': {
        const dub = await this.deps.runDub(this.dubRequest(state));
        return { output: { ...output!, revision: output!.revision + 1, dub } };
      }
      case 'judge': {
        const { dub } = output!;
        const judgeReport = await this.deps.runJudge({
          ...this.dubRequest(state), dubTrackPath: state.judgeReport?.dubTrackPath ?? dub!.dubTrackPath,
          fitBySegmentId: state.judgeReport?.fitBySegmentId ?? dub!.fitBySegmentId,
          vocalPath: request.vocalPath, autoRepair: true, userFeedbackNotes: modelFeedback,
          feedbackSegmentIds: [...feedbackSegmentIds]
        });
        const updates = new Map(judgeReport.appliedSegmentUpdates.map((update) => [update.id, update]));
        return {
          judgeReport,
          output: {
            ...output!, revision: output!.revision + 1,
            lines: output!.lines.map((line) => {
              const update = updates.get(line.id);
              return update ? {
                ...line, translatedText: update.translatedText ?? line.translatedText,
                speakingStyle: update.speakingStyle ?? line.speakingStyle
              } : line;
            }),
            dub: { ...dub!, dubTrackPath: judgeReport.dubTrackPath, fitBySegmentId: judgeReport.fitBySegmentId }
          }
        };
      }
    }
  }

  private dubRequest({ request, output }: StoredCheckpoint): SynthesizeDubRequest {
    const { projectId, projectName, sourceFilePath, targetLang, duration, existingDubTrackPath } = request;
    const byId = new Map(request.segments.map((segment) => [segment.id, segment]));
    return {
      projectId, projectName, sourceFilePath, targetLang, duration, existingDubTrackPath,
      segments: output!.lines.map((line) => {
        const { start, end, text, originalText } = byId.get(line.id)!;
        return { ...line, start, end, originalText: originalText || text };
      })
    };
  }
}
