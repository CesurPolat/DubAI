import { ipcMain, type WebContents } from 'electron';
import { StemPreviewService, type StemPreviewRequest } from '../modules/dubbing/stem-preview.service';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  runTwoTierAudioJudge,
  type AudioJudgeReport,
  type AudioJudgeRequest,
  type AudioJudgeRunOptions
} from '../modules/dubbing/audio-judge.service';
import { AudioMixService } from '../modules/dubbing/audio-mix.service';
import {
  CombinedPipelineService,
  type CombinedEpisodeRequest,
  type CombinedEpisodeResult,
  type CombinedPipelineOptions
} from '../modules/dubbing/combined-pipeline.service';
import type { EpisodeBrief } from '../modules/dubbing/episode-recon.service';
import { PipelineOrchestratorService } from '../modules/dubbing/pipeline-orchestrator.service';
import { DiarizationService, type VoiceprintEntry, type VoiceprintFilter, type VoiceprintKey } from '../modules/dubbing/diarization.service';
import { DubbingContext } from '../modules/dubbing/dubbing-context';
import { requireSourceMedia } from '../modules/dubbing/source-media';
import { OverlapSeparationService } from '../modules/dubbing/overlap-separation.service';
import { SttService, type TranscribeMediaRequest, type TranscribeMediaResult } from '../modules/dubbing/stt.service';
import { isKeepOriginalText } from '../modules/ai/ai.types';
import type {
  AnalyzeCharactersRequest,
  EstimatePartialRebuildRequest,
  SmartPartialRebuildEstimate,
  EstimateStudioActionRequest,
  ExportSrtRequest,
  ExportVideoRequest,
  MediaProbeResult,
  PartialDubRequest,
  PartialDubResult,
  PreviewSpeakerRefsRequest,
  SeparateVocalsRequest,
  SeparateVocalsResult,
  ShortenClippedRequest,
  SnapSegmentsToVocalRequest,
  SnapSegmentsToVocalResult,
  StudioActionCostEstimate,
  SubtitleSegmentDTO,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranslateRequest,
  VoiceVectorMapResult,
  VoiceVectorRequest
} from '../modules/dubbing/dubbing.types';
import { TranslationService } from '../modules/dubbing/translation.service';
import {
  TtsReferenceService, type PromoteSeriesGoldenRefRequest, type SeriesGoldenRefEntry, type SpeakerReferenceBankSnapshot
} from '../modules/dubbing/tts-reference.service';
import { PersistentCamVoiceWorker } from '../modules/dubbing/voice-consistency.service';
import { UvrVocalService } from '../modules/dubbing/uvr-vocal.service';
import { ConfigService } from './config.service';
import type { AnalyzedLineResult } from './gpt.service';
import type { SeriesBrainService } from './series-brain.service';
import type {
  ClusterMatchInput,
  ClusterMatchResult,
  VoiceCatalogStatus
} from './voice-calibration.service';

export * from '../modules/dubbing/dubbing.types';
export type { PromoteSeriesGoldenRefRequest, SeriesGoldenRefEntry, SpeakerReferenceBankSnapshot };
export type { VoiceprintEntry, VoiceprintFilter, VoiceprintKey };
export type {
  AudioJudgeAdvice,
  AudioJudgeReport,
  AudioJudgeRequest,
  AudioJudgeRunOptions,
  AudioJudgeVerdict
} from '../modules/dubbing/audio-judge.service';
export type { CombinedEpisodeRequest, CombinedEpisodeResult, CombinedPipelineOptions };
export type { EpisodeBrief };
export type {
  PipelineCheckpoint, PipelineFeedbackInput, PipelineMode, SeriesNoteDecision, StartUnifiedPipelineRequest
} from '../modules/dubbing/pipeline-orchestrator.service';
export type { TranscribeMediaRequest, TranscribeMediaResult } from '../modules/dubbing/stt.service';

export class DubbingService {
  readonly pipeline: PipelineOrchestratorService;
  private readonly ctx: DubbingContext;
  private readonly uvr: UvrVocalService;
  private readonly diarization: DiarizationService;
  private readonly combinedPipeline: CombinedPipelineService;
  private readonly translation: TranslationService;
  private readonly audioMix: AudioMixService;
  private readonly ttsReference: TtsReferenceService;
  private readonly stt = new SttService();

  constructor(webContents: WebContents, seriesBrainService?: SeriesBrainService) {
    this.ctx = new DubbingContext(webContents, seriesBrainService);
    const uvr = new UvrVocalService(this.ctx, this.stt);
    const ttsReference = this.ttsReference = new TtsReferenceService(this.ctx);
    const overlapSeparation = new OverlapSeparationService(this.ctx);

    this.uvr = uvr;
    this.diarization = new DiarizationService(this.ctx, {
      overlapSeparation,
      findCachedUvrVocalPath: uvr.findCachedUvrVocalPath.bind(uvr)
    });
    this.translation = new TranslationService(this.ctx, uvr);
    this.combinedPipeline = new CombinedPipelineService(this.ctx, this.diarization);
    this.audioMix = new AudioMixService(this.ctx, {
      overlapSeparation,
      findCachedUvrVocalPath: uvr.findCachedUvrVocalPath.bind(uvr),
      extractWaveform: uvr.extractWaveform.bind(uvr),
      computeSpeechThreshold: uvr.computeSpeechThreshold.bind(uvr),
      snapSegmentsToSpeechEnvelope: uvr.snapSegmentsToSpeechEnvelope.bind(uvr),
      prepareSpeakerReferenceClips: ttsReference.prepareSpeakerReferenceClips.bind(ttsReference),
      getSpeakerReferenceBank: ttsReference.getSpeakerReferenceBank.bind(ttsReference),
      resolveSegmentReferences: ttsReference.resolveSegmentReferences.bind(ttsReference),
      inspectMedia: uvr.inspectMedia.bind(uvr)
    }, this.stt);
    const projectDirectory = (projectId: string) =>
      join(this.ctx.getProjectsRoot(), this.ctx.resolveProjectFolderName(projectId));
    this.pipeline = new PipelineOrchestratorService({
      projectDirectory,
      ensureUvr: async (request) => {
        if (!request.sourceFilePath) return null;
        const segments = request.segments.map((s) => ({ ...s, originalText: s.originalText || s.text }));
        const isSong = (s: (typeof segments)[number]) =>
          /^(?:op|ed|chorus|koro)$/i.test((s.speaker || '').trim()) || /[♪♫♩♬]/.test(s.originalText);
        const songRanges = segments.filter(isSong).map(({ start, end }) => ({ start, end }));
        const speechRanges = segments
          .filter((s) => !isSong(s) && !isKeepOriginalText(s.translatedText))
          .map(({ start, end }) => ({ start, end }));
        const separated = await this.separateVocals({
          projectId: request.projectId,
          sourceFilePath: request.sourceFilePath,
          sourceLang: request.sourceLang,
          segments: segments.map(({ id, start, end, originalText, speaker }) => ({ id, start, end, originalText, speaker })),
          speechRanges,
          songRanges
        });
        const updates = new Map(separated.segmentTimingUpdates?.map((update) => [update.id, update]));
        if (ConfigService.getStudioSettings().uvr.autoVocalSnap && separated.vocalPath && updates.size < segments.length) {
          try {
            const snapped = await this.snapSegmentsToVocal({
              projectId: request.projectId,
              sourceFilePath: request.sourceFilePath,
              vocalPath: separated.vocalPath,
              segments: segments.map((segment) => ({
                ...segment, ...updates.get(segment.id)
              }))
            });
            for (const { id, start, end } of snapped.updates) {
              if (!updates.has(id)) updates.set(id, { id, start, end });
            }
          } catch (error) {
            console.warn('[UVR] Automatic subtitle alignment failed:', error);
          }
        }
        return { ...separated, segmentTimingUpdates: [...updates.values()] };
      },
      runRecon: (request) => this.runEpisodeRecon(request),
      runCombined: (request, options) => this.runCombinedAnalyzeAndTranslate(request, options),
      runDub: (request) => this.synthesizeDub(request),
      runDubFeedbackRepair: (request, onClipJudged) => this.runAudioJudge(request, {
        onClipJudged: (_advice, progress) => {
          if (progress) onClipJudged?.(progress.done, progress.total);
        }
      }),
      appendSeriesNote: (projectId, note) => {
        const project = JSON.parse(readFileSync(join(projectDirectory(projectId), 'project.json'), 'utf8'));
        if (!seriesBrainService || project.id !== projectId || typeof project.seriesId !== 'string' || !project.seriesId.trim()) {
          throw new Error('PIPELINE_SERIES_REQUIRED');
        }
        seriesBrainService.appendSeriesNote(project.seriesId, note);
      },
      hasConflictingJob: () => this.ctx.hasActiveJob(),
      onUpdated: (state) => {
        if (!webContents.isDestroyed()) webContents.send('dubbing:pipeline-updated', state);
      }
    });
    this.initListeners();
  }

  runEpisodeRecon(
    req: AnalyzeCharactersRequest & { userFeedbackNotes?: readonly string[] },
    signal?: AbortSignal
  ): Promise<EpisodeBrief> {
    return this.combinedPipeline.runEpisodeRecon(req, signal);
  }

  runCombinedAnalyzeAndTranslate(
    req: CombinedEpisodeRequest,
    options?: CombinedPipelineOptions
  ): Promise<CombinedEpisodeResult> {
    return this.combinedPipeline.runCombinedAnalyzeAndTranslate(req, options);
  }

  runAudioJudge(req: AudioJudgeRequest, options?: AudioJudgeRunOptions): Promise<AudioJudgeReport> {
    return runTwoTierAudioJudge({
      ...req,
      vocalPath: req.vocalPath ?? this.uvr.findCachedUvrVocalPath(req.projectId) ?? undefined
    }, options, (request, repairOptions) => this.audioMix.synthesizePartialDub(request, repairOptions));
  }

  async previewSpeakerReferenceBank(req: PreviewSpeakerRefsRequest): Promise<SpeakerReferenceBankSnapshot[]> {
    const vocalPath = req.vocalPath && existsSync(req.vocalPath)
      ? req.vocalPath : this.uvr.findCachedUvrVocalPath(req.projectId) ?? undefined;
    const worker = ConfigService.getStudioSettings().dubbing.voiceConsistencyCheck
      ? new PersistentCamVoiceWorker(this.ctx.getSpeakerModelsDir()) : undefined;
    try {
      return await this.ttsReference.previewSpeakerReferenceBank(
        { ...req, vocalPath }, worker ? { embedFile: worker.embedFile.bind(worker) } : undefined
      );
    } finally {
      worker?.dispose();
    }
  }

  setSpeakerRefOverride(projectId: string, speakerKey: string, clipPath: string | null): void {
    this.ttsReference.setSpeakerRefOverride(projectId, speakerKey, clipPath);
  }

  listVoiceprints(filter?: VoiceprintFilter): VoiceprintEntry[] {
    return this.diarization.listVoiceprints(filter);
  }

  deleteVoiceprint(key: VoiceprintKey): boolean {
    return this.diarization.deleteVoiceprint(key);
  }

  listSeriesGoldenRefs(seriesId: string): SeriesGoldenRefEntry[] {
    return this.ttsReference.listSeriesGoldenRefs(seriesId);
  }

  promoteSeriesGoldenRef(request: PromoteSeriesGoldenRefRequest): SeriesGoldenRefEntry {
    return this.ttsReference.promoteSeriesGoldenRef(request);
  }

  deleteSeriesGoldenRef(seriesId: string, speakerKey: string): boolean {
    return this.ttsReference.deleteSeriesGoldenRef(seriesId, speakerKey);
  }

  private initListeners(): void {
    ipcMain.handle('inspectMedia', (_e, filePath: string) => this.inspectMedia(filePath));
    ipcMain.handle('preparePreview', (_e, filePath: string, projectId: string) =>
      this.preparePreview(filePath, projectId)
    );
    ipcMain.handle('extractSubtitleTrack', (_e, filePath: string, streamIndex: number) =>
      this.extractSubtitleTrack(filePath, streamIndex)
    );
    ipcMain.handle('importSrtFile', (_e, filePath?: string) => this.importSrtFile(filePath));
    ipcMain.handle('analyzeCharacters', (_e, req: AnalyzeCharactersRequest) =>
      this.analyzeCharacters(req)
    );
    ipcMain.handle('translateSegments', (_e, req: TranslateRequest) => this.translateSegments(req));
    ipcMain.handle('synthesizeDub', (_e, req: SynthesizeDubRequest) => this.synthesizeDub(req));
    ipcMain.handle('dubbing:preview-speaker-refs', (_e, req: PreviewSpeakerRefsRequest) =>
      this.previewSpeakerReferenceBank(req)
    );
    ipcMain.handle('dubbing:set-speaker-ref-override', (_e, projectId: string, speakerKey: string, clipPath: string | null) =>
      this.setSpeakerRefOverride(projectId, speakerKey, clipPath)
    );
    ipcMain.handle('dubbing:estimate-partial-rebuild', (_e, req: EstimatePartialRebuildRequest) =>
      this.estimatePartialRebuild(req)
    );
    ipcMain.handle('synthesizePartialDub', (_e, req: PartialDubRequest) =>
      this.synthesizePartialDub(req)
    );
    ipcMain.handle('separateVocals', (_e, req: SeparateVocalsRequest) => this.separateVocals(req));
    ipcMain.handle('snapSegmentsToVocal', (_e, req: SnapSegmentsToVocalRequest) =>
      this.snapSegmentsToVocal(req)
    );
    ipcMain.handle('exportDubbedVideo', (_e, req: ExportVideoRequest) => this.exportDubbedVideo(req));
    ipcMain.handle('exportSrtFile', (_e, req: ExportSrtRequest) => this.exportSrtFile(req));
    ipcMain.handle('cancelPipeline', () => this.cancelPipeline());
    ipcMain.handle('pausePipeline', () => this.pausePipeline());
    ipcMain.handle('resumePipeline', () => this.resumePipeline());
    ipcMain.handle('saveWorkspaceState', (_e, json: string) => this.saveWorkspaceState(json));
    ipcMain.handle('loadWorkspaceState', () => this.loadWorkspaceState());
    ipcMain.handle('deleteProjectFiles', (_e, projectId: string) => this.deleteProjectFiles(projectId));
    ipcMain.handle('openProjectFolder', (_e, projectId?: string) => this.openProjectFolder(projectId));
    const stems = new StemPreviewService(this.ctx);
    ipcMain.handle('resolveStemPreview', (_e, request: StemPreviewRequest) => stems.resolve(request));
    ipcMain.handle('extractWaveform', (_e, filePath: string, maxSamples?: number, timelineSec?: number) =>
      this.extractWaveform(filePath, maxSamples, timelineSec)
    );
    ipcMain.handle('extractVoiceVectors', (_e, req: VoiceVectorRequest) =>
      this.extractVoiceVectors(req)
    );
    ipcMain.handle('dubbing:preview-voice', (_e, voice: string) =>
      this.ctx.voiceCalibrationService.previewVoice(voice)
    );
    ipcMain.handle('getVoiceCatalogStatus', () =>
      this.diarization.getVoiceCatalogStatus()
    );
    ipcMain.handle('calibrateVoiceProfiles', (_e, force?: boolean) =>
      this.calibrateVoiceProfiles(!!force)
    );
    ipcMain.handle('autoMatchClusterVoices', (_e, clusters: ClusterMatchInput[]) =>
      this.autoMatchClusterVoices(clusters)
    );
    ipcMain.handle('estimateStudioActionCost', (_e, req: EstimateStudioActionRequest) =>
      this.estimateStudioActionCost(req)
    );
    ipcMain.handle('shortenClippedSegments', (_e, req: ShortenClippedRequest) =>
      this.shortenClippedSegments(req)
    );
  }

  saveWorkspaceState(json: string): boolean {
    return this.ctx.saveWorkspaceState(json);
  }

  loadWorkspaceState(): string | null {
    return this.ctx.loadWorkspaceState();
  }

  deleteProjectFiles(projectId: string): boolean {
    if (this.pipeline.getPipelineState(projectId)?.status === 'running') return false;
    return this.ctx.deleteProjectFiles(projectId);
  }

  openProjectFolder(projectId?: string): Promise<boolean> {
    return this.ctx.openProjectFolder(projectId);
  }

  pausePipeline(): boolean {
    return this.ctx.pausePipeline();
  }

  resumePipeline(): boolean {
    return this.ctx.resumePipeline();
  }

  cancelPipeline(): boolean {
    return this.ctx.cancelPipeline();
  }

  extractWaveform(filePath: string, maxSamples = 120000, timelineSec = 0): Promise<number[]> {
    return this.uvr.extractWaveform(filePath, maxSamples, timelineSec);
  }

  inspectMedia(filePath: string): Promise<MediaProbeResult> {
    return this.uvr.inspectMedia(filePath);
  }

  preparePreview(filePath: string, projectId: string): Promise<string> {
    return this.uvr.preparePreview(filePath, projectId);
  }

  extractSubtitleTrack(filePath: string, streamIndex: number): Promise<SubtitleSegmentDTO[]> {
    return this.uvr.extractSubtitleTrack(filePath, streamIndex);
  }

  importSrtFile(filePath?: string): Promise<SubtitleSegmentDTO[] | null> {
    return this.uvr.importSrtFile(filePath);
  }

  async transcribeMediaToSubtitles(req: TranscribeMediaRequest): Promise<TranscribeMediaResult> {
    const controller = this.ctx.beginJob();
    const { signal } = controller;
    try {
      const settings = ConfigService.getStudioSettings().dubbing;
      const result = await this.stt.transcribeMediaToSubtitles({
        ...req, engine: req.engine ?? settings.sttEngine, model: req.model ?? settings.sttModel, signal,
        openrouterSttModel: settings.openrouterSttModel,
        onProgress: (progress) => this.ctx.emitProgress('stt', 'Sesten altyazı üretiliyor...', Math.min(progress, 99))
      });
      await this.ctx.waitIfPaused(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) throw new Error('STT_CANCELLED');
      throw error;
    } finally {
      this.ctx.endJob(controller);
    }
  }

  calibrateVoiceProfiles(force = false): Promise<VoiceCatalogStatus> {
    return this.diarization.calibrateVoiceProfiles(force);
  }

  autoMatchClusterVoices(clusters: ClusterMatchInput[]): ClusterMatchResult {
    return this.diarization.autoMatchClusterVoices(clusters);
  }

  async extractVoiceVectors(req: VoiceVectorRequest): Promise<VoiceVectorMapResult> {
    requireSourceMedia(req.sourceFilePath);
    return this.diarization.extractVoiceVectors(req);
  }

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    if (req.sourceFilePath !== undefined) requireSourceMedia(req.sourceFilePath);
    return this.diarization.analyzeCharacters(req);
  }

  estimateStudioActionCost(
    req: EstimateStudioActionRequest
  ): Promise<StudioActionCostEstimate> {
    return this.translation.estimateStudioActionCost(req);
  }

  shortenClippedSegments(req: ShortenClippedRequest): Promise<TranslatedSegmentDTO[]> {
    return this.translation.shortenClippedSegments(req);
  }

  translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    return this.translation.translateSegments(req);
  }

  synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    return this.audioMix.synthesizeDub(req);
  }

  estimatePartialRebuild(req: EstimatePartialRebuildRequest): Promise<SmartPartialRebuildEstimate> {
    return this.audioMix.estimatePartialRebuild(req);
  }

  synthesizePartialDub(req: PartialDubRequest): Promise<PartialDubResult> {
    return this.audioMix.synthesizePartialDub(req);
  }

  snapSegmentsToVocal(req: SnapSegmentsToVocalRequest): Promise<SnapSegmentsToVocalResult> {
    return this.uvr.snapSegmentsToVocal(req);
  }

  exportSrtFile(req: ExportSrtRequest): Promise<string | null> {
    return this.uvr.exportSrtFile(req);
  }

  separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    return this.uvr.separateVocals(req);
  }

  exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    return this.audioMix.exportDubbedVideo(req);
  }
}
