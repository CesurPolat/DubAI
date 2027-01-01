import type { OpenRouterDecisionModelInfo, OpenRouterSttModelInfo } from '../shared/studio-presets';
import type { StemPreviewRequest, StemPreviewSources } from './modules/dubbing/stem-preview.service';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DependencyProgress } from './services/dependency-progress';
import {
  AiProvider,
  OpenRouterTaskModels,
  PartialStudioSettings,
  StudioSettings,
  StudioSettingsSection,
  TranslationRule,
  UiLanguage
} from './services/config.service';
import {
  AppConfigSummary,
  OpenRouterLlmModelInfo,
  OpenRouterTtsModelInfo,
  SelectedMediaFile,
  SetupStatus,
  SystemStatusSummary
} from './services/setup.service';
import { Content } from './DTOs/content';
import {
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
  PromoteSeriesGoldenRefRequest,
  SeriesGoldenRefEntry,
  VoiceprintEntry,
  VoiceprintFilter,
  VoiceprintKey,
  SpeakerReferenceBankSnapshot,
  PipelineCheckpoint,
  PipelineFeedbackInput,
  PipelineProgressEvent,
  SeparateVocalsRequest,
  SeparateVocalsResult,
  SeriesNoteDecision,
  StartUnifiedPipelineRequest,
  ShortenClippedRequest,
  SnapSegmentsToVocalRequest,
  SnapSegmentsToVocalResult,
  StudioActionCostEstimate,
  SubtitleSegmentDTO,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranscribeMediaRequest,
  TranscribeMediaResult,
  TranslateRequest,
  VoiceVectorMapResult,
  VoiceVectorRequest
} from './services/dubbing.service';
import { AnalyzedLineResult } from './services/gpt.service';
import {
  ClusterMatchInput,
  ClusterMatchResult,
  VoiceCatalogStatus
} from './services/voice-calibration.service';
import {
  EpisodeSharedContext,
  ResolveEpisodeContextRequest,
  SeriesProfile,
  SeriesRagHit,
  SeriesSummary,
  WikiEpisodeBlueprint,
  WikiSearchHit
} from './services/series-brain.service';
import { McpServerStatus, McpSyncEvent } from './services/mcp-server.service';
import {
  GlobalUsageSummary,
  UsageLedgerEntry,
  UsageQueryFilter
} from './services/usage-ledger.service';
import { LlmTraceEntry, LlmTraceQuery } from './services/llm-trace.service';
import {
  MangaColorizeRequest,
  MangaColorizeResult,
  MangaExportPageItem,
  MangaLocalCheckResult,
  MangaProgressEvent,
  OpenRouterCreditsSummary,
  SelectedMangaImage
} from './services/manga.service';

export interface IAPIs {
  // Setup Service
  SelectDirectory: () => Promise<string>;
  SetGPTToken: (token: string) => Promise<boolean>;
  SetAiProvider: (provider: AiProvider) => Promise<boolean>;
  SetTtsProvider: (provider: AiProvider) => Promise<boolean>;
  SetOpenRouterToken: (token: string) => Promise<boolean>;
  SetOpenRouterModel: (model: string) => Promise<boolean>;
  SetOpenRouterTaskModels: (models: Partial<OpenRouterTaskModels>) => Promise<OpenRouterTaskModels>;
  SetOpenRouterTtsModel: (model: string) => Promise<boolean>;
  SetOpenRouterTtsVoice: (voice: string) => Promise<boolean>;
  SetOpenRouterTtsInstructions: (instructions: string) => Promise<boolean>;
  SetUvrModel: (model: string) => Promise<boolean>;
  SetUseGpu: (enabled: boolean) => Promise<boolean>;
  OnDependencyProgress: (cb: (event: DependencyProgress) => void) => () => void;
  InstallUvrCli: (gpu?: boolean) => Promise<{ ok: boolean; message: string }>;
  InstallFasterWhisper: () => Promise<{ ok: boolean; message: string }>;
  InstallClearVoice: () => Promise<{ ok: boolean; message: string }>;
  InstallLocalSer: () => Promise<{ ok: boolean; message: string }>;
  GetOpenRouterTtsModels: (forceRefresh?: boolean) => Promise<OpenRouterTtsModelInfo[]>;
  GetOpenRouterSttModels: (forceRefresh?: boolean) => Promise<OpenRouterSttModelInfo[]>;
  GetOpenRouterDecisionModels: (forceRefresh?: boolean) => Promise<OpenRouterDecisionModelInfo[]>;
  GetOpenRouterLlmModels: (forceRefresh?: boolean) => Promise<OpenRouterLlmModelInfo[]>;
  GetSystemStatus: (forceRefresh?: boolean) => Promise<SystemStatusSummary>;
  SetupChecker: () => Promise<SetupStatus>;
  GetConfig: () => Promise<AppConfigSummary>;
  SetUiLanguage: (lang: UiLanguage) => Promise<UiLanguage>;
  SelectMediaFile: () => Promise<SelectedMediaFile | null>;
  GetTranslationRules: () => Promise<TranslationRule[]>;
  SaveTranslationRules: (rules: TranslationRule[]) => Promise<TranslationRule[]>;
  ResetTranslationRules: () => Promise<TranslationRule[]>;
  GetStudioSettings: () => Promise<StudioSettings>;
  SetStudioSettings: (partial: PartialStudioSettings) => Promise<StudioSettings>;
  ResetStudioSettings: (section?: StudioSettingsSection) => Promise<StudioSettings>;

  // Web Installation Service
  GetContent: (url: string) => Promise<Content>;

  // Dubbing & Media Pipeline Service
  GetPathForFile: (file: File) => string;
  GetMediaUrl: (filePath: string) => string;
  InspectMedia: (filePath: string) => Promise<MediaProbeResult>;
  PreparePreview: (filePath: string, projectId: string) => Promise<string>;
  ExtractSubtitleTrack: (filePath: string, streamIndex: number) => Promise<SubtitleSegmentDTO[]>;
  ImportSrtFile: (filePath?: string) => Promise<SubtitleSegmentDTO[] | null>;
  TranscribeMedia: (req: TranscribeMediaRequest) => Promise<TranscribeMediaResult>;
  AnalyzeCharacters: (req: AnalyzeCharactersRequest) => Promise<AnalyzedLineResult[]>;
  TranslateSegments: (req: TranslateRequest) => Promise<TranslatedSegmentDTO[]>;
  SynthesizeDub: (req: SynthesizeDubRequest) => Promise<SynthesizeDubResult>;
  ListVoiceprints: (filter?: VoiceprintFilter) => Promise<VoiceprintEntry[]>;
  DeleteVoiceprint: (key: VoiceprintKey) => Promise<boolean>;
  ListSeriesGoldenRefs: (seriesId: string) => Promise<SeriesGoldenRefEntry[]>;
  PromoteSeriesGoldenRef: (request: PromoteSeriesGoldenRefRequest) => Promise<SeriesGoldenRefEntry>;
  DeleteSeriesGoldenRef: (seriesId: string, speakerKey: string) => Promise<boolean>;
  PreviewSpeakerRefs: (req: PreviewSpeakerRefsRequest) => Promise<SpeakerReferenceBankSnapshot[]>;
  SetSpeakerRefOverride: (projectId: string, speakerKey: string, clipPath: string | null) => Promise<void>;
  SynthesizePartialDub: (req: PartialDubRequest) => Promise<PartialDubResult>;
  EstimatePartialRebuild?: (req: EstimatePartialRebuildRequest) => Promise<SmartPartialRebuildEstimate>;
  SeparateVocals: (req: SeparateVocalsRequest) => Promise<SeparateVocalsResult>;
  SnapSegmentsToVocal: (req: SnapSegmentsToVocalRequest) => Promise<SnapSegmentsToVocalResult>;
  ExportDubbedVideo: (req: ExportVideoRequest) => Promise<string | null>;
  ExportSrtFile: (req: ExportSrtRequest) => Promise<string | null>;
  CancelPipeline: () => Promise<boolean>;
  PausePipeline: () => Promise<boolean>;
  ResumePipeline: () => Promise<boolean>;
  SaveWorkspaceState: (json: string) => Promise<boolean>;
  LoadWorkspaceState: () => Promise<string | null>;
  DeleteProjectFiles: (projectId: string) => Promise<boolean>;
  OpenProjectFolder: (projectId?: string) => Promise<boolean>;
  ResolveStemPreview: (request: StemPreviewRequest) => Promise<StemPreviewSources>;
  ExtractWaveform: (filePath: string, maxSamples?: number, timelineSec?: number) => Promise<number[]>;
  ExtractVoiceVectors: (req: VoiceVectorRequest) => Promise<VoiceVectorMapResult>;
  PreviewVoice: (voice: string) => Promise<string>;
  GetVoiceCatalogStatus: () => Promise<VoiceCatalogStatus>;
  CalibrateVoiceProfiles: (force?: boolean) => Promise<VoiceCatalogStatus>;
  AutoMatchClusterVoices: (clusters: ClusterMatchInput[]) => Promise<ClusterMatchResult>;
  EstimateStudioActionCost: (req: EstimateStudioActionRequest) => Promise<StudioActionCostEstimate>;
  ShortenClippedSegments: (req: ShortenClippedRequest) => Promise<TranslatedSegmentDTO[]>;
  OnPipelineProgress: (cb: (event: PipelineProgressEvent) => void) => () => void;
  PipelineStart: (request: StartUnifiedPipelineRequest) => Promise<PipelineCheckpoint>;
  PipelinePause: (projectId: string) => Promise<PipelineCheckpoint>;
  PipelineResume: (projectId: string) => Promise<PipelineCheckpoint>;
  PipelineState: (projectId: string) => Promise<PipelineCheckpoint | null>;
  PipelineFeedback: (projectId: string, feedback: PipelineFeedbackInput) => Promise<PipelineCheckpoint>;
  PipelineResolveSeriesNote: (projectId: string, feedbackId: string, decision: SeriesNoteDecision) => Promise<PipelineCheckpoint>;
  PipelineReset: (projectId: string) => Promise<boolean>;
  OnPipelineUpdated: (cb: (event: PipelineCheckpoint) => void) => () => void;
  OnTranslationBatch: (cb: (batch: TranslatedSegmentDTO[]) => void) => () => void;
  OnAnalysisBatch: (cb: (batch: AnalyzedLineResult[]) => void) => () => void;

  // Manga Colorization Studio Service
  MangaSelectImages: () => Promise<SelectedMangaImage[]>;
  MangaSelectFolder: () => Promise<SelectedMangaImage[]>;
  MangaSelectPdf: () => Promise<SelectedMangaImage | null>;
  MangaSaveExtractedPage: (chapterId: string, fileName: string, base64Png: string) => Promise<SelectedMangaImage>;
  MangaSelectReferenceImage: () => Promise<SelectedMangaImage | null>;
  MangaSelectLocalScript: () => Promise<string | null>;
  MangaColorizePage: (req: MangaColorizeRequest) => Promise<MangaColorizeResult>;
  MangaCancelColorize: () => Promise<boolean>;
  MangaCheckLocalBackend: (endpoint?: string, scriptPath?: string) => Promise<MangaLocalCheckResult>;
  MangaExportPages: (pages: MangaExportPageItem[], defaultName?: string) => Promise<string | null>;
  MangaExportPdf: (pages: MangaExportPageItem[], defaultName?: string) => Promise<string | null>;
  MangaSaveState: (json: string) => Promise<boolean>;
  MangaLoadState: () => Promise<string | null>;
  MangaOpenFolder: (chapterId?: string) => Promise<boolean>;
  MangaGetOpenRouterCredits: () => Promise<OpenRouterCreditsSummary>;
  OnMangaProgress: (cb: (event: MangaProgressEvent) => void) => () => void;

  // Series Brain (Wiki-First Shared Manga + Anime Lore & LN RAG)
  SeriesList: () => Promise<SeriesSummary[]>;
  SeriesGet: (seriesId: string) => Promise<SeriesProfile | null>;
  SeriesCreate: (name: string, description?: string) => Promise<SeriesProfile>;
  SeriesUpdate: (series: SeriesProfile) => Promise<SeriesProfile>;
  SeriesDelete: (seriesId: string) => Promise<boolean>;
  SeriesSelectWikiFile: (seriesId: string) => Promise<SeriesProfile | null>;
  SeriesSelectVisualCatalogDir: (seriesId: string) => Promise<SeriesProfile | null>;
  SeriesSearchWiki: (
    seriesId: string,
    query?: string,
    type?: 'all' | 'character' | 'location',
    limit?: number
  ) => Promise<WikiSearchHit[]>;
  SeriesImportDocument: (
    seriesId: string,
    volumeTag?: string,
    filePath?: string
  ) => Promise<SeriesProfile | null>;
  SeriesDeleteDocument: (seriesId: string, docId: string) => Promise<SeriesProfile | null>;
  SeriesEmbedIndex: (seriesId: string) => Promise<SeriesProfile>;
  SeriesQueryRag: (
    seriesId: string,
    query: string,
    topK?: number,
    volumeTag?: string
  ) => Promise<SeriesRagHit[]>;
  SeriesListWikiEpisodes: (seriesId: string) => Promise<WikiEpisodeBlueprint[]>;
  SeriesResolveEpisodeContext: (
    req: ResolveEpisodeContextRequest
  ) => Promise<EpisodeSharedContext | null>;
  SeriesGetCachedEpisodeContext: (projectId: string) => Promise<EpisodeSharedContext | null>;
  SeriesClearCachedEpisodeContext: (projectId: string) => Promise<boolean>;

  // Local HTTP MCP Server (127.0.0.1:<port>/mcp)
  McpGetStatus: () => Promise<McpServerStatus>;
  OnMcpStatus: (cb: (status: McpServerStatus) => void) => () => void;
  OnMcpSync: (cb: (event: McpSyncEvent) => void) => () => void;

  // Global Usage & Cost Ledger (Dubbing + Manga + Series Brain)
  UsageGetSummary: (filter?: UsageQueryFilter) => Promise<GlobalUsageSummary>;
  UsageClear: (filter?: UsageQueryFilter) => Promise<boolean>;
  UsageGetCredits: () => Promise<OpenRouterCreditsSummary>;
  OnUsageUpdated: (cb: (entry: UsageLedgerEntry | null) => void) => () => void;

  // LLM & RAG Trace Inspector
  LlmTraceQuery: (filter: LlmTraceQuery) => Promise<LlmTraceEntry[]>;
  LlmTraceClear: (projectId: string) => Promise<boolean>;
}

const APIs: IAPIs = {
  // Setup Service
  SelectDirectory: () => ipcRenderer.invoke('selectVideosDirectory'),
  SetGPTToken: (token: string) => ipcRenderer.invoke('setGPTToken', token),
  SetAiProvider: (provider: AiProvider) => ipcRenderer.invoke('setAiProvider', provider),
  SetTtsProvider: (provider: AiProvider) => ipcRenderer.invoke('setTtsProvider', provider),
  SetOpenRouterToken: (token: string) => ipcRenderer.invoke('setOpenRouterToken', token),
  SetOpenRouterModel: (model: string) => ipcRenderer.invoke('setOpenRouterModel', model),
  SetOpenRouterTaskModels: (models: Partial<OpenRouterTaskModels>) =>
    ipcRenderer.invoke('setOpenRouterTaskModels', models),
  SetOpenRouterTtsModel: (model: string) => ipcRenderer.invoke('setOpenRouterTtsModel', model),
  SetOpenRouterTtsVoice: (voice: string) => ipcRenderer.invoke('setOpenRouterTtsVoice', voice),
  SetOpenRouterTtsInstructions: (instructions: string) =>
    ipcRenderer.invoke('setOpenRouterTtsInstructions', instructions),
  SetUvrModel: (model: string) => ipcRenderer.invoke('setUvrModel', model),
  SetUseGpu: (enabled: boolean) => ipcRenderer.invoke('setUseGpu', enabled),
  OnDependencyProgress: (cb) => {
    let active = true;
    const listener = (_event: Electron.IpcRendererEvent, payload: DependencyProgress) => cb(payload);
    ipcRenderer.on('setup:progress', listener);
    void ipcRenderer.invoke('setup:progress-snapshot').then((events: DependencyProgress[]) => {
      if (active) events.forEach(cb);
    }).catch(() => {});
    return () => {
      active = false;
      ipcRenderer.removeListener('setup:progress', listener);
    };
  },
  InstallUvrCli: (gpu?: boolean) => ipcRenderer.invoke('installUvrCli', gpu),
  InstallFasterWhisper: () => ipcRenderer.invoke('installFasterWhisper'),
  InstallClearVoice: () => ipcRenderer.invoke('installClearVoice'),
  InstallLocalSer: () => ipcRenderer.invoke('installLocalSer'),
  GetOpenRouterTtsModels: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('getOpenRouterTtsModels', forceRefresh),
  GetOpenRouterSttModels: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('setup:openrouter-stt-models', forceRefresh),
  GetOpenRouterDecisionModels: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('setup:openrouter-decision-models', forceRefresh),
  GetOpenRouterLlmModels: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('getOpenRouterLlmModels', forceRefresh),
  GetSystemStatus: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('getSystemStatus', forceRefresh),
  SetupChecker: () => ipcRenderer.invoke('setupChecker'),
  GetConfig: () => ipcRenderer.invoke('getConfig'),
  SetUiLanguage: (lang) => ipcRenderer.invoke('setUiLanguage', lang),
  SelectMediaFile: () => ipcRenderer.invoke('selectMediaFile'),
  GetTranslationRules: () => ipcRenderer.invoke('getTranslationRules'),
  SaveTranslationRules: (rules: TranslationRule[]) => ipcRenderer.invoke('saveTranslationRules', rules),
  ResetTranslationRules: () => ipcRenderer.invoke('resetTranslationRules'),
  GetStudioSettings: () => ipcRenderer.invoke('getStudioSettings'),
  SetStudioSettings: (partial: PartialStudioSettings) => ipcRenderer.invoke('setStudioSettings', partial),
  ResetStudioSettings: (section?: StudioSettingsSection) => ipcRenderer.invoke('resetStudioSettings', section),

  // Web Installation Service
  GetContent: (url: string) => ipcRenderer.invoke('getContent', url),

  // Dubbing & Media Pipeline Service
  GetPathForFile: (file: File) => webUtils.getPathForFile(file),
  GetMediaUrl: (filePath: string) => `dubai-media://local?path=${encodeURIComponent(filePath)}`,
  InspectMedia: (filePath: string) => ipcRenderer.invoke('inspectMedia', filePath),
  PreparePreview: (filePath: string, projectId: string) =>
    ipcRenderer.invoke('preparePreview', filePath, projectId),
  ExtractSubtitleTrack: (filePath: string, streamIndex: number) =>
    ipcRenderer.invoke('extractSubtitleTrack', filePath, streamIndex),
  ImportSrtFile: (filePath?: string) => ipcRenderer.invoke('importSrtFile', filePath),
  TranscribeMedia: (req) => ipcRenderer.invoke('dubbing:transcribe-media', req),
  AnalyzeCharacters: (req: AnalyzeCharactersRequest) => ipcRenderer.invoke('analyzeCharacters', req),
  TranslateSegments: (req: TranslateRequest) => ipcRenderer.invoke('translateSegments', req),
  SynthesizeDub: (req: SynthesizeDubRequest) => ipcRenderer.invoke('synthesizeDub', req),
  ListVoiceprints: (filter) => ipcRenderer.invoke('dubbing:list-voiceprints', filter),
  DeleteVoiceprint: (key) => ipcRenderer.invoke('dubbing:delete-voiceprint', key),
  ListSeriesGoldenRefs: (seriesId) => ipcRenderer.invoke('dubbing:list-series-golden-refs', seriesId),
  PromoteSeriesGoldenRef: (request) => ipcRenderer.invoke('dubbing:promote-series-golden-ref', request),
  DeleteSeriesGoldenRef: (seriesId, speakerKey) => ipcRenderer.invoke('dubbing:delete-series-golden-ref', seriesId, speakerKey),
  PreviewSpeakerRefs: (req) => ipcRenderer.invoke('dubbing:preview-speaker-refs', req),
  SetSpeakerRefOverride: (projectId, speakerKey, clipPath) =>
    ipcRenderer.invoke('dubbing:set-speaker-ref-override', projectId, speakerKey, clipPath),
  SynthesizePartialDub: (req: PartialDubRequest) =>
    ipcRenderer.invoke('synthesizePartialDub', req),
  EstimatePartialRebuild: (req: EstimatePartialRebuildRequest) =>
    ipcRenderer.invoke('dubbing:estimate-partial-rebuild', req),
  SeparateVocals: (req: SeparateVocalsRequest) => ipcRenderer.invoke('separateVocals', req),
  SnapSegmentsToVocal: (req: SnapSegmentsToVocalRequest) =>
    ipcRenderer.invoke('snapSegmentsToVocal', req),
  ExportDubbedVideo: (req: ExportVideoRequest) => ipcRenderer.invoke('exportDubbedVideo', req),
  ExportSrtFile: (req: ExportSrtRequest) => ipcRenderer.invoke('exportSrtFile', req),
  CancelPipeline: () => ipcRenderer.invoke('cancelPipeline'),
  PausePipeline: () => ipcRenderer.invoke('pausePipeline'),
  ResumePipeline: () => ipcRenderer.invoke('resumePipeline'),
  SaveWorkspaceState: (json: string) => ipcRenderer.invoke('saveWorkspaceState', json),
  LoadWorkspaceState: () => ipcRenderer.invoke('loadWorkspaceState'),
  DeleteProjectFiles: (projectId: string) => ipcRenderer.invoke('deleteProjectFiles', projectId),
  OpenProjectFolder: (projectId?: string) => ipcRenderer.invoke('openProjectFolder', projectId),
  ResolveStemPreview: (request) => ipcRenderer.invoke('resolveStemPreview', request),
  ExtractWaveform: (filePath: string, maxSamples?: number, timelineSec?: number) =>
    ipcRenderer.invoke('extractWaveform', filePath, maxSamples, timelineSec),
  ExtractVoiceVectors: (req: VoiceVectorRequest) =>
    ipcRenderer.invoke('extractVoiceVectors', req),
  PreviewVoice: (voice: string) => ipcRenderer.invoke('dubbing:preview-voice', voice),
  GetVoiceCatalogStatus: () => ipcRenderer.invoke('getVoiceCatalogStatus'),
  CalibrateVoiceProfiles: (force?: boolean) => ipcRenderer.invoke('calibrateVoiceProfiles', force),
  AutoMatchClusterVoices: (clusters: ClusterMatchInput[]) =>
    ipcRenderer.invoke('autoMatchClusterVoices', clusters),
  EstimateStudioActionCost: (req: EstimateStudioActionRequest) =>
    ipcRenderer.invoke('estimateStudioActionCost', req),
  ShortenClippedSegments: (req: ShortenClippedRequest) =>
    ipcRenderer.invoke('shortenClippedSegments', req),
  OnPipelineProgress: (cb: (event: PipelineProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: PipelineProgressEvent) => cb(payload);
    ipcRenderer.on('pipeline:progress', listener);
    return () => ipcRenderer.removeListener('pipeline:progress', listener);
  },
  PipelineStart: (request) => ipcRenderer.invoke('dubbing:pipeline-start', request),
  PipelinePause: (projectId) => ipcRenderer.invoke('dubbing:pipeline-pause', projectId),
  PipelineResume: (projectId) => ipcRenderer.invoke('dubbing:pipeline-resume', projectId),
  PipelineState: (projectId) => ipcRenderer.invoke('dubbing:pipeline-state', projectId),
  PipelineFeedback: (projectId, feedback) => ipcRenderer.invoke('dubbing:pipeline-feedback', projectId, feedback),
  PipelineResolveSeriesNote: (projectId, feedbackId, decision) =>
    ipcRenderer.invoke('dubbing:pipeline-resolve-series-note', projectId, feedbackId, decision),
  PipelineReset: (projectId) => ipcRenderer.invoke('dubbing:pipeline-reset', projectId),
  OnPipelineUpdated: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: PipelineCheckpoint) => cb(payload);
    ipcRenderer.on('dubbing:pipeline-updated', listener);
    return () => ipcRenderer.removeListener('dubbing:pipeline-updated', listener);
  },
  OnTranslationBatch: (cb: (batch: TranslatedSegmentDTO[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: TranslatedSegmentDTO[]) => cb(payload);
    ipcRenderer.on('pipeline:translationBatch', listener);
    return () => ipcRenderer.removeListener('pipeline:translationBatch', listener);
  },
  OnAnalysisBatch: (cb: (batch: AnalyzedLineResult[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AnalyzedLineResult[]) => cb(payload);
    ipcRenderer.on('pipeline:analysisBatch', listener);
    return () => ipcRenderer.removeListener('pipeline:analysisBatch', listener);
  },

  // Manga Colorization Studio Service
  MangaSelectImages: () => ipcRenderer.invoke('manga:selectImages'),
  MangaSelectFolder: () => ipcRenderer.invoke('manga:selectFolder'),
  MangaSelectPdf: () => ipcRenderer.invoke('manga:selectPdf'),
  MangaSaveExtractedPage: (chapterId: string, fileName: string, base64Png: string) =>
    ipcRenderer.invoke('manga:saveExtractedPage', chapterId, fileName, base64Png),
  MangaSelectReferenceImage: () => ipcRenderer.invoke('manga:selectReferenceImage'),
  MangaSelectLocalScript: () => ipcRenderer.invoke('manga:selectLocalScript'),
  MangaColorizePage: (req: MangaColorizeRequest) => ipcRenderer.invoke('manga:colorizePage', req),
  MangaCancelColorize: () => ipcRenderer.invoke('manga:cancelColorize'),
  MangaCheckLocalBackend: (endpoint?: string, scriptPath?: string) =>
    ipcRenderer.invoke('manga:checkLocalBackend', endpoint, scriptPath),
  MangaExportPages: (pages: MangaExportPageItem[], defaultName?: string) =>
    ipcRenderer.invoke('manga:exportPages', pages, defaultName),
  MangaExportPdf: (pages: MangaExportPageItem[], defaultName?: string) =>
    ipcRenderer.invoke('manga:exportPdf', pages, defaultName),
  MangaSaveState: (json: string) => ipcRenderer.invoke('manga:saveState', json),
  MangaLoadState: () => ipcRenderer.invoke('manga:loadState'),
  MangaOpenFolder: (chapterId?: string) => ipcRenderer.invoke('manga:openFolder', chapterId),
  MangaGetOpenRouterCredits: () => ipcRenderer.invoke('manga:getOpenRouterCredits'),
  OnMangaProgress: (cb: (event: MangaProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MangaProgressEvent) => cb(payload);
    ipcRenderer.on('manga:progress', listener);
    return () => ipcRenderer.removeListener('manga:progress', listener);
  },

  // Series Brain (Wiki-First Shared Manga + Anime Lore & LN RAG)
  SeriesList: () => ipcRenderer.invoke('seriesList'),
  SeriesGet: (seriesId: string) => ipcRenderer.invoke('seriesGet', seriesId),
  SeriesCreate: (name: string, description?: string) =>
    ipcRenderer.invoke('seriesCreate', name, description),
  SeriesUpdate: (series: SeriesProfile) => ipcRenderer.invoke('seriesUpdate', series),
  SeriesDelete: (seriesId: string) => ipcRenderer.invoke('seriesDelete', seriesId),
  SeriesSelectWikiFile: (seriesId: string) => ipcRenderer.invoke('seriesSelectWikiFile', seriesId),
  SeriesSelectVisualCatalogDir: (seriesId: string) =>
    ipcRenderer.invoke('seriesSelectVisualCatalogDir', seriesId),
  SeriesSearchWiki: (
    seriesId: string,
    query?: string,
    type?: 'all' | 'character' | 'location',
    limit?: number
  ) => ipcRenderer.invoke('seriesSearchWiki', seriesId, query, type, limit),
  SeriesImportDocument: (seriesId: string, volumeTag?: string, filePath?: string) =>
    ipcRenderer.invoke('seriesImportDocument', seriesId, volumeTag, filePath),
  SeriesDeleteDocument: (seriesId: string, docId: string) =>
    ipcRenderer.invoke('seriesDeleteDocument', seriesId, docId),
  SeriesEmbedIndex: (seriesId: string) => ipcRenderer.invoke('seriesEmbedIndex', seriesId),
  SeriesQueryRag: (seriesId: string, query: string, topK?: number, volumeTag?: string) =>
    ipcRenderer.invoke('seriesQueryRag', seriesId, query, topK, volumeTag),
  SeriesListWikiEpisodes: (seriesId: string) =>
    ipcRenderer.invoke('seriesListWikiEpisodes', seriesId),
  SeriesResolveEpisodeContext: (req: ResolveEpisodeContextRequest) =>
    ipcRenderer.invoke('seriesResolveEpisodeContext', req),
  SeriesGetCachedEpisodeContext: (projectId: string) =>
    ipcRenderer.invoke('seriesGetCachedEpisodeContext', projectId),
  SeriesClearCachedEpisodeContext: (projectId: string) =>
    ipcRenderer.invoke('seriesClearCachedEpisodeContext', projectId),

  // Local HTTP MCP Server (127.0.0.1:<port>/mcp)
  McpGetStatus: () => ipcRenderer.invoke('mcp:getStatus'),
  OnMcpStatus: (cb: (status: McpServerStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: McpServerStatus) => cb(payload);
    ipcRenderer.on('mcp:status', listener);
    return () => ipcRenderer.removeListener('mcp:status', listener);
  },
  OnMcpSync: (cb: (event: McpSyncEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: McpSyncEvent) => cb(payload);
    ipcRenderer.on('mcp:sync', listener);
    return () => ipcRenderer.removeListener('mcp:sync', listener);
  },

  // Global Usage & Cost Ledger
  UsageGetSummary: (filter?: UsageQueryFilter) => ipcRenderer.invoke('usage:getSummary', filter),
  UsageClear: (filter?: UsageQueryFilter) => ipcRenderer.invoke('usage:clear', filter),
  UsageGetCredits: () => ipcRenderer.invoke('usage:getCredits'),
  OnUsageUpdated: (cb: (entry: UsageLedgerEntry | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: UsageLedgerEntry | null) =>
      cb(payload);
    ipcRenderer.on('usage:updated', listener);
    return () => ipcRenderer.removeListener('usage:updated', listener);
  },

  // LLM & RAG Trace Inspector
  LlmTraceQuery: (filter: LlmTraceQuery) => ipcRenderer.invoke('llmTrace:query', filter),
  LlmTraceClear: (projectId: string) => ipcRenderer.invoke('llmTrace:clear', projectId)
};

contextBridge.exposeInMainWorld('API', APIs);

// Prevent Back & Next Page Buttons From Mouse
window.addEventListener('mouseup', (e) => {
  if (e.button === 3 || e.button === 4) {
    e.preventDefault();
  }
});
