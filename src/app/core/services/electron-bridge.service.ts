import { Injectable } from '@angular/core';
import type { DependencyProgress } from '../../../../electron/services/dependency-progress';
import type { StemPreviewRequest, StemPreviewSources } from '../../../../electron/modules/dubbing/stem-preview.service';
import {
  DEFAULT_EMOTION_SETTINGS, DEFAULT_OPENROUTER_DECISION_MODEL, DEFAULT_STT_SETTINGS,
  FALLBACK_OPENROUTER_DECISION_MODELS, FALLBACK_OPENROUTER_STT_MODELS, resetStudioSection
} from '../../../../shared/studio-presets';
import type {
  PartialStudioSettings,
  StudioSettings,
  StudioSettingsSection,
  TranslationRule,
  UiLanguage
} from '../../../../electron/services/config.service';
import type { Content } from '../../../../electron/DTOs/content';
import type {
  AnalyzeCharactersRequest,
  EstimatePartialRebuildRequest,
  SmartPartialRebuildEstimate,
  EstimateStudioActionRequest,
  ExportSrtRequest,
  ExportVideoRequest,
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
  SeparateVocalsRequest,
  SeparateVocalsResult,
  SeriesNoteDecision,
  StartUnifiedPipelineRequest,
  ShortenClippedRequest,
  SnapSegmentsToVocalRequest,
  SnapSegmentsToVocalResult,
  StudioActionCostEstimate,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranscribeMediaRequest,
  TranscribeMediaResult,
  TranslateRequest,
  VoiceVectorMapResult,
  VoiceVectorRequest
} from '../../../../electron/services/dubbing.service';
import type { AnalyzedLineResult } from '../../../../electron/services/gpt.service';
import type {
  ClusterMatchInput,
  ClusterMatchResult,
  VoiceCatalogStatus
} from '../../../../electron/services/voice-calibration.service';
import type {
  EpisodeSharedContext,
  ResolveEpisodeContextRequest,
  SeriesProfile,
  SeriesRagHit,
  SeriesSummary,
  WikiEpisodeBlueprint,
  WikiSearchHit
} from '../../../../electron/services/series-brain.service';
import type {
  McpServerStatus,
  McpSyncEvent
} from '../../../../electron/services/mcp-server.service';
import type {
  GlobalUsageSummary,
  UsageLedgerEntry,
  UsageQueryFilter
} from '../../../../electron/services/usage-ledger.service';
import type {
  LlmTraceEntry,
  LlmTraceQuery
} from '../../../../electron/services/llm-trace.service';
import type {
  MangaColorizeRequest,
  MangaColorizeResult,
  MangaExportPageItem,
  MangaLocalCheckResult,
  MangaProgressEvent,
  OpenRouterCreditsSummary,
  SelectedMangaImage
} from '../../../../electron/services/manga.service';
import type {
  AiProvider,
  AppConfigSummary,
  MediaProbeResult,
  OpenRouterDecisionModelInfo,
  OpenRouterLlmModelInfo,
  OpenRouterTaskModels,
  OpenRouterSttModelInfo,
  OpenRouterTtsModelInfo,
  PipelineProgressEvent,
  SelectedMediaFile,
  SubtitleSegment,
  SystemStatusSummary
} from '../models/workspace.models';

@Injectable({
  providedIn: 'root'
})
export class ElectronBridgeService {
  get isElectron(): boolean {
    return typeof window !== 'undefined' && typeof window.API !== 'undefined';
  }

  async setupChecker(): Promise<number> {
    if (this.isElectron && typeof window.API.SetupChecker === 'function') {
      return window.API.SetupChecker();
    }
    return 0;
  }

  async selectDirectory(): Promise<string> {
    if (this.isElectron && typeof window.API.SelectDirectory === 'function') {
      return window.API.SelectDirectory();
    }
    return 'C:\\Users\\Studio\\Videos\\DubAI';
  }

  async setGptToken(token: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetGPTToken === 'function') {
      return window.API.SetGPTToken(token);
    }
    return true;
  }

  async setAiProvider(provider: AiProvider): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetAiProvider === 'function') {
      return window.API.SetAiProvider(provider);
    }
    return true;
  }

  async setTtsProvider(provider: AiProvider): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetTtsProvider === 'function') {
      return window.API.SetTtsProvider(provider);
    }
    return true;
  }

  async setOpenRouterToken(token: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetOpenRouterToken === 'function') {
      return window.API.SetOpenRouterToken(token);
    }
    return true;
  }

  async setOpenRouterModel(model: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetOpenRouterModel === 'function') {
      return window.API.SetOpenRouterModel(model);
    }
    return true;
  }

  async setOpenRouterTaskModels(models: Partial<OpenRouterTaskModels>): Promise<OpenRouterTaskModels> {
    if (this.isElectron && typeof window.API.SetOpenRouterTaskModels === 'function') {
      return window.API.SetOpenRouterTaskModels(models);
    }
    const out: OpenRouterTaskModels = {};
    for (const key of ['translate', 'analyze', 'shorten', 'embedding'] as const) {
      const val = models[key];
      if (typeof val === 'string' && val.trim()) {
        out[key] = val.trim();
      }
    }
    return out;
  }

  async setOpenRouterTtsModel(model: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetOpenRouterTtsModel === 'function') {
      return window.API.SetOpenRouterTtsModel(model);
    }
    return true;
  }

  async setOpenRouterTtsVoice(voice: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetOpenRouterTtsVoice === 'function') {
      return window.API.SetOpenRouterTtsVoice(voice);
    }
    return true;
  }

  async setOpenRouterTtsInstructions(instructions: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetOpenRouterTtsInstructions === 'function') {
      return window.API.SetOpenRouterTtsInstructions(instructions);
    }
    return true;
  }

  async setUvrModel(model: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetUvrModel === 'function') {
      return window.API.SetUvrModel(model);
    }
    return true;
  }

  async setUseGpu(enabled: boolean): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetUseGpu === 'function') {
      return window.API.SetUseGpu(enabled);
    }
    return true;
  }

  onDependencyProgress(cb: (event: DependencyProgress) => void): () => void {
    return this.isElectron && window.API.OnDependencyProgress ? window.API.OnDependencyProgress(cb) : () => {};
  }

  async installUvrCli(gpu = false): Promise<{ ok: boolean; message: string }> {
    this.requireElectron('UVR CLI kurulumu');
    return window.API.InstallUvrCli(gpu);
  }

  async installFasterWhisper(): Promise<{ ok: boolean; message: string }> {
    this.requireElectron('Faster Whisper kurulumu');
    return window.API.InstallFasterWhisper();
  }

  async installClearVoice(): Promise<{ ok: boolean; message: string }> {
    this.requireElectron('ClearerVoice kurulumu');
    return window.API.InstallClearVoice();
  }

  async installLocalSer(): Promise<{ ok: boolean; message: string }> {
    this.requireElectron('Local SER (emotion2vec+) kurulumu');
    return window.API.InstallLocalSer();
  }

  async getOpenRouterTtsModels(forceRefresh = false): Promise<OpenRouterTtsModelInfo[]> {
    if (this.isElectron && typeof window.API.GetOpenRouterTtsModels === 'function') {
      return window.API.GetOpenRouterTtsModels(forceRefresh);
    }
    return [];
  }

  async getOpenRouterDecisionModels(forceRefresh = false): Promise<OpenRouterDecisionModelInfo[]> {
    if (this.isElectron && typeof window.API.GetOpenRouterDecisionModels === 'function') {
      try {
        return await window.API.GetOpenRouterDecisionModels(forceRefresh);
      } catch {
        // Model IDs remain available when the IPC call fails.
      }
    }
    return [...FALLBACK_OPENROUTER_DECISION_MODELS];
  }

  async getOpenRouterSttModels(forceRefresh = false): Promise<OpenRouterSttModelInfo[]> {
    if (this.isElectron && typeof window.API.GetOpenRouterSttModels === 'function') {
      try {
        return await window.API.GetOpenRouterSttModels(forceRefresh);
      } catch {
        // The renderer can still offer model IDs if the IPC call fails.
      }
    }
    return [...FALLBACK_OPENROUTER_STT_MODELS];
  }

  async getOpenRouterLlmModels(forceRefresh = false): Promise<OpenRouterLlmModelInfo[]> {
    if (this.isElectron && typeof window.API.GetOpenRouterLlmModels === 'function') {
      return window.API.GetOpenRouterLlmModels(forceRefresh);
    }
    return [];
  }

  async getSystemStatus(forceRefresh = false): Promise<SystemStatusSummary> {
    if (this.isElectron && typeof window.API.GetSystemStatus === 'function') {
      return window.API.GetSystemStatus(forceRefresh);
    }
    return {
      ffmpegInstalled: false,
      uvrInstalled: false,
      uvrCudaReady: false,
      fasterWhisperReady: false,
      clearVoiceReady: false,
      serReady: false,
      gpuName: '',
      systemStatusChecked: true
    };
  }

  async setUiLanguage(lang: UiLanguage): Promise<UiLanguage> {
    if (this.isElectron && typeof window.API.SetUiLanguage === 'function') {
      return window.API.SetUiLanguage(lang);
    }
    return lang;
  }

  async getConfig(): Promise<AppConfigSummary> {
    if (this.isElectron && typeof window.API.GetConfig === 'function') {
      return window.API.GetConfig();
    }
    return {
      uiLanguage: 'tr',
      videosDirectory: 'C:\\Users\\Studio\\Videos\\DubAI (Tarayıcı Önizleme)',
      aiProvider: 'openai',
      ttsProvider: 'openai',
      hasGptToken: false,
      maskedGptToken: '',
      hasOpenRouterToken: false,
      maskedOpenRouterToken: '',
      openRouterModel: 'openai/gpt-4o-mini',
      openRouterTaskModels: {},
      openRouterTtsModel: 'openai/gpt-4o-mini-tts-2025-12-15',
      openRouterTtsVoice: '',
      openRouterTtsInstructions: '',
      uvrModel: 'UVR-MDX-NET-Inst_HQ_3.onnx',
      uvrInstalled: false,
      uvrCudaReady: false,
      fasterWhisperReady: false,
      clearVoiceReady: false,
      serReady: false,
      useGpu: false,
      gpuName: '',
      ffmpegInstalled: false,
      systemStatusChecked: false
    };
  }

  async selectMediaFile(): Promise<SelectedMediaFile | null> {
    if (this.isElectron && typeof window.API.SelectMediaFile === 'function') {
      return window.API.SelectMediaFile();
    }
    return null;
  }

  getPathForFile(file: File): string {
    if (this.isElectron && typeof window.API.GetPathForFile === 'function') {
      try {
        return window.API.GetPathForFile(file) || '';
      } catch {
        return '';
      }
    }
    return (file as unknown as { path?: string }).path || '';
  }

  getMediaUrl(filePath: string): string {
    if (this.isElectron && typeof window.API.GetMediaUrl === 'function') {
      return window.API.GetMediaUrl(filePath);
    }
    return filePath;
  }

  async inspectMedia(filePath: string): Promise<MediaProbeResult> {
    this.requireElectron('Medya analizi (ffprobe)');
    return window.API.InspectMedia(filePath);
  }

  async preparePreview(filePath: string, projectId: string): Promise<string> {
    this.requireElectron('MKV önizleme hazırlama (ffmpeg)');
    return window.API.PreparePreview(filePath, projectId);
  }

  async extractSubtitleTrack(filePath: string, streamIndex: number): Promise<SubtitleSegment[]> {
    this.requireElectron('MKV altyazı çıkarma (ffmpeg)');
    return window.API.ExtractSubtitleTrack(filePath, streamIndex);
  }

  async importSrtFile(filePath?: string): Promise<SubtitleSegment[] | null> {
    this.requireElectron('SRT dosyası içe aktarma');
    return window.API.ImportSrtFile(filePath);
  }

  async transcribeMediaToSubtitles(req: TranscribeMediaRequest): Promise<TranscribeMediaResult> {
    this.requireElectron('STT');
    return window.API.TranscribeMedia(req);
  }

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    this.requireElectron('Karakter ve ton analizi');
    return window.API.AnalyzeCharacters(req);
  }

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    this.requireElectron('AI Çeviri');
    return window.API.TranslateSegments(req);
  }

  listVoiceprints(filter?: VoiceprintFilter): Promise<VoiceprintEntry[]> {
    return window.API.ListVoiceprints(filter);
  }

  deleteVoiceprint(key: VoiceprintKey): Promise<boolean> {
    return window.API.DeleteVoiceprint(key);
  }

  listSeriesGoldenRefs(seriesId: string): Promise<SeriesGoldenRefEntry[]> {
    return window.API.ListSeriesGoldenRefs(seriesId);
  }

  promoteSeriesGoldenRef(request: PromoteSeriesGoldenRefRequest): Promise<SeriesGoldenRefEntry> {
    return window.API.PromoteSeriesGoldenRef(request);
  }

  deleteSeriesGoldenRef(seriesId: string, speakerKey: string): Promise<boolean> {
    return window.API.DeleteSeriesGoldenRef(seriesId, speakerKey);
  }

  previewSpeakerReferenceBank(req: PreviewSpeakerRefsRequest): Promise<SpeakerReferenceBankSnapshot[]> {
    return window.API.PreviewSpeakerRefs(req);
  }

  setSpeakerRefOverride(projectId: string, speakerKey: string, clipPath: string | null): Promise<void> {
    return window.API.SetSpeakerRefOverride(projectId, speakerKey, clipPath);
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    this.requireElectron('AI Dublaj sentezi');
    return window.API.SynthesizeDub(req);
  }

  async estimatePartialRebuild(req: EstimatePartialRebuildRequest): Promise<SmartPartialRebuildEstimate | null> {
    if (!this.isElectron || !window.API.EstimatePartialRebuild) return null;
    return window.API.EstimatePartialRebuild(req);
  }

  async synthesizePartialDub(req: PartialDubRequest): Promise<PartialDubResult> {
    this.requireElectron('Kısmi dublaj sentezi');
    return window.API.SynthesizePartialDub(req);
  }

  async separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    this.requireElectron('UVR ses ayrıştırma');
    return window.API.SeparateVocals(req);
  }

  async snapSegmentsToVocal(req: SnapSegmentsToVocalRequest): Promise<SnapSegmentsToVocalResult> {
    this.requireElectron('Vokal SRT sıkılaştırma');
    return window.API.SnapSegmentsToVocal(req);
  }

  async estimateStudioActionCost(
    req: EstimateStudioActionRequest
  ): Promise<StudioActionCostEstimate | null> {
    if (this.isElectron && typeof window.API.EstimateStudioActionCost === 'function') {
      return window.API.EstimateStudioActionCost(req);
    }
    return null;
  }

  async shortenClippedSegments(req: ShortenClippedRequest): Promise<TranslatedSegmentDTO[]> {
    this.requireElectron('Kesilen replikleri kısaltma');
    return window.API.ShortenClippedSegments(req);
  }

  async getTranslationRules(): Promise<TranslationRule[]> {
    if (this.isElectron && typeof window.API.GetTranslationRules === 'function') {
      return window.API.GetTranslationRules();
    }
    return [];
  }

  async saveTranslationRules(rules: TranslationRule[]): Promise<TranslationRule[]> {
    if (this.isElectron && typeof window.API.SaveTranslationRules === 'function') {
      return window.API.SaveTranslationRules(rules);
    }
    return rules;
  }

  async resetTranslationRules(): Promise<TranslationRule[]> {
    if (this.isElectron && typeof window.API.ResetTranslationRules === 'function') {
      return window.API.ResetTranslationRules();
    }
    return [];
  }

  private browserStudioSettings?: StudioSettings;

  private getFallbackStudioSettings(): StudioSettings {
    return {
      uvr: {
        autoVocalSnap: true,
        mode: 'selective',
        karaokePass: 'off',
        tailRecoveryMode: 'off',
        karaokeModel: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
        snapLeadPaddingMs: 50,
        snapTailPaddingMs: 100,
        snapMinSafeDurationSec: 0.45,
        snapMinCharsPerSec: 22
      },
      rag: {
        contextMode: 'auto',
        episodeTokenBudget: 19000,
        enablePromptCache: true,
        clusterMaxGapChunks: 15,
        clusterMinProbeVotes: 2
      },
      speaker: {
        camMode: 'full',
        voiceprintScope: 'project',
        overlapSeparation: 'off',
        audioSource: 'uvr-vocal',
        distanceThreshold: 0.5,
        autoDuckOverlap: true,
        overlapDuckLevel: 0.45,
        namedCollisionGuard: false,
        sceneFrameVerification: 'off'
      },
      diarization: {
        includeSpeakerReason: true,
        autoSplitDualVoice: false,
        ...DEFAULT_EMOTION_SETTINGS
      },
      translation: {
        charsPerSecTarget: 13.5,
        translateBatchSize: 40,
        analyzeBatchSize: 30,
        translateTemperature: 0.35,
        analyzeTemperature: 0.2,
        shortenTemperature: 0.3
      },
      dubbing: {
        ttsRefSource: 'uvr-vocal',
        ttsRefClipCount: 3,
        ttsRefScope: 'project',        ttsRefMode: 'fixed',
        sendInstructionsWithRef: true,
        autoForceInstructionsShortRef: true,
        voiceConsistencyCheck: true,
        ...DEFAULT_STT_SETTINGS,
        openRouterDecisionModel: DEFAULT_OPENROUTER_DECISION_MODEL,
        audioJudgeMode: 'decision-hybrid',
        sendRefTranscriptText: true,
        maxTtsSpeed: 1.42,
        adjacentFadeMs: 140,
        refMinVolumeDb: -31,
        normalizeRefLufs: true,
        llmTraceMode: 'full'
      }
    };
  }

  async getStudioSettings(): Promise<StudioSettings> {
    if (this.isElectron && typeof window.API.GetStudioSettings === 'function') {
      return window.API.GetStudioSettings();
    }
    return this.browserStudioSettings ?? this.getFallbackStudioSettings();
  }

  async setStudioSettings(partial: PartialStudioSettings): Promise<StudioSettings> {
    if (this.isElectron && typeof window.API.SetStudioSettings === 'function') {
      return window.API.SetStudioSettings(partial);
    }
    const base = this.browserStudioSettings ?? this.getFallbackStudioSettings();
    this.browserStudioSettings = {
      uvr: { ...base.uvr, ...(partial?.uvr ?? {}) },
      rag: { ...base.rag, ...(partial?.rag ?? {}) },
      speaker: { ...base.speaker, ...(partial?.speaker ?? {}) },
      diarization: { ...base.diarization, ...(partial?.diarization ?? {}) },
      translation: { ...base.translation, ...(partial?.translation ?? {}) },
      dubbing: { ...base.dubbing, ...(partial?.dubbing ?? {}) }
    };
    return this.browserStudioSettings;
  }

  async resetStudioSettings(section?: StudioSettingsSection): Promise<StudioSettings> {
    if (this.isElectron && typeof window.API.ResetStudioSettings === 'function') {
      return window.API.ResetStudioSettings(section);
    }
    const defaults = this.getFallbackStudioSettings();
    this.browserStudioSettings = section ? resetStudioSection(this.browserStudioSettings ?? defaults, defaults, section) : defaults;
    return this.browserStudioSettings;
  }

  async exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    this.requireElectron('Video dışa aktarma');
    return window.API.ExportDubbedVideo(req);
  }

  async exportSrtFile(req: ExportSrtRequest): Promise<string | null> {
    this.requireElectron('SRT kaydetme');
    return window.API.ExportSrtFile(req);
  }

  async cancelPipeline(): Promise<boolean> {
    if (this.isElectron && typeof window.API.CancelPipeline === 'function') {
      return window.API.CancelPipeline();
    }
    return true;
  }

  async pausePipeline(): Promise<boolean> {
    if (this.isElectron && typeof window.API.PausePipeline === 'function') {
      return window.API.PausePipeline();
    }
    return false;
  }

  async resumePipeline(): Promise<boolean> {
    if (this.isElectron && typeof window.API.ResumePipeline === 'function') {
      return window.API.ResumePipeline();
    }
    return false;
  }

  async saveWorkspaceState(json: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SaveWorkspaceState === 'function') {
      return window.API.SaveWorkspaceState(json);
    }
    try {
      localStorage.setItem('dubai_workspace_state', json);
      return true;
    } catch {
      return false;
    }
  }

  async loadWorkspaceState(): Promise<string | null> {
    if (this.isElectron && typeof window.API.LoadWorkspaceState === 'function') {
      return window.API.LoadWorkspaceState();
    }
    try {
      return localStorage.getItem('dubai_workspace_state');
    } catch {
      return null;
    }
  }

  async deleteProjectFiles(projectId: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.DeleteProjectFiles === 'function') {
      return window.API.DeleteProjectFiles(projectId);
    }
    return true;
  }

  async openProjectFolder(projectId?: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.OpenProjectFolder === 'function') {
      return window.API.OpenProjectFolder(projectId);
    }
    return false;
  }

  async resolveStemPreview(request: StemPreviewRequest): Promise<StemPreviewSources | null> {
    return this.isElectron && window.API.ResolveStemPreview ? window.API.ResolveStemPreview(request) : null;
  }

  async extractWaveform(filePath: string, maxSamples = 3200, timelineSec?: number): Promise<number[]> {
    if (this.isElectron && typeof window.API.ExtractWaveform === 'function') {
      return window.API.ExtractWaveform(filePath, maxSamples, timelineSec);
    }
    return [];
  }

  async extractVoiceVectors(req: VoiceVectorRequest): Promise<VoiceVectorMapResult> {
    this.requireElectron('Ses vektör haritası');
    return window.API.ExtractVoiceVectors(req);
  }

  async previewVoice(voice: string): Promise<string> {
    this.requireElectron('Voice Preview');
    return window.API.PreviewVoice(voice);
  }

  async getVoiceCatalogStatus(): Promise<VoiceCatalogStatus> {
    this.requireElectron('Ses kataloğu');
    return window.API.GetVoiceCatalogStatus();
  }

  async calibrateVoiceProfiles(force = false): Promise<VoiceCatalogStatus> {
    this.requireElectron('Ses profili kalibrasyonu');
    return window.API.CalibrateVoiceProfiles(force);
  }

  async autoMatchClusterVoices(clusters: ClusterMatchInput[]): Promise<ClusterMatchResult> {
    this.requireElectron('Otomatik ses eşleştirme');
    return window.API.AutoMatchClusterVoices(clusters);
  }

  get supportsUnifiedPipeline(): boolean {
    return this.isElectron && typeof window.API.PipelineStart === 'function';
  }

  startUnifiedPipeline(request: StartUnifiedPipelineRequest): Promise<PipelineCheckpoint> {
    return window.API.PipelineStart(request);
  }

  pauseUnifiedPipeline(projectId: string): Promise<PipelineCheckpoint> {
    return window.API.PipelinePause(projectId);
  }

  resumeUnifiedPipeline(projectId: string): Promise<PipelineCheckpoint> {
    return window.API.PipelineResume(projectId);
  }

  getUnifiedPipelineState(projectId: string): Promise<PipelineCheckpoint | null> {
    return this.supportsUnifiedPipeline ? window.API.PipelineState(projectId) : Promise.resolve(null);
  }

  submitPipelineFeedback(projectId: string, feedback: PipelineFeedbackInput): Promise<PipelineCheckpoint> {
    return window.API.PipelineFeedback(projectId, feedback);
  }

  resolveSeriesNoteFeedback(projectId: string, feedbackId: string, decision: SeriesNoteDecision): Promise<PipelineCheckpoint> {
    return window.API.PipelineResolveSeriesNote(projectId, feedbackId, decision);
  }

  resetUnifiedPipeline(projectId: string): Promise<boolean> {
    return typeof window.API.PipelineReset === 'function' ? window.API.PipelineReset(projectId) : Promise.resolve(false);
  }

  onPipelineUpdated(cb: (event: PipelineCheckpoint) => void): () => void {
    return this.supportsUnifiedPipeline ? window.API.OnPipelineUpdated(cb) : () => {};
  }

  onPipelineProgress(cb: (event: PipelineProgressEvent) => void): () => void {
    if (this.isElectron && typeof window.API.OnPipelineProgress === 'function') {
      return window.API.OnPipelineProgress(cb);
    }
    return () => {};
  }

  onTranslationBatch(cb: (batch: TranslatedSegmentDTO[]) => void): () => void {
    if (this.isElectron && typeof window.API.OnTranslationBatch === 'function') {
      return window.API.OnTranslationBatch(cb);
    }
    return () => {};
  }

  onAnalysisBatch(cb: (batch: AnalyzedLineResult[]) => void): () => void {
    if (this.isElectron && typeof window.API.OnAnalysisBatch === 'function') {
      return window.API.OnAnalysisBatch(cb);
    }
    return () => {};
  }

  async getContent(url: string): Promise<Content> {
    if (this.isElectron && typeof window.API.GetContent === 'function') {
      return window.API.GetContent(url);
    }
    throw new Error('URL içe aktarma yalnızca Electron masaüstü uygulamasında çalışır.');
  }

  // Manga Colorization Studio
  async mangaSelectImages(): Promise<SelectedMangaImage[]> {
    if (this.isElectron && typeof window.API.MangaSelectImages === 'function') {
      return window.API.MangaSelectImages();
    }
    return [];
  }

  async mangaSelectFolder(): Promise<SelectedMangaImage[]> {
    if (this.isElectron && typeof window.API.MangaSelectFolder === 'function') {
      return window.API.MangaSelectFolder();
    }
    return [];
  }

  async mangaSelectPdf(): Promise<SelectedMangaImage | null> {
    if (this.isElectron && typeof window.API.MangaSelectPdf === 'function') {
      return window.API.MangaSelectPdf();
    }
    return null;
  }

  async mangaSaveExtractedPage(
    chapterId: string,
    fileName: string,
    base64Png: string
  ): Promise<SelectedMangaImage | null> {
    if (this.isElectron && typeof window.API.MangaSaveExtractedPage === 'function') {
      return window.API.MangaSaveExtractedPage(chapterId, fileName, base64Png);
    }
    return null;
  }

  async mangaSelectReferenceImage(): Promise<SelectedMangaImage | null> {
    if (this.isElectron && typeof window.API.MangaSelectReferenceImage === 'function') {
      return window.API.MangaSelectReferenceImage();
    }
    return null;
  }

  async mangaSelectLocalScript(): Promise<string | null> {
    if (this.isElectron && typeof window.API.MangaSelectLocalScript === 'function') {
      return window.API.MangaSelectLocalScript();
    }
    return null;
  }

  async mangaColorizePage(req: MangaColorizeRequest): Promise<MangaColorizeResult> {
    this.requireElectron('Manga renklendirme');
    return window.API.MangaColorizePage(req);
  }

  async mangaCancelColorize(): Promise<boolean> {
    if (this.isElectron && typeof window.API.MangaCancelColorize === 'function') {
      return window.API.MangaCancelColorize();
    }
    return true;
  }

  async mangaCheckLocalBackend(
    endpoint?: string,
    scriptPath?: string
  ): Promise<MangaLocalCheckResult> {
    if (this.isElectron && typeof window.API.MangaCheckLocalBackend === 'function') {
      return window.API.MangaCheckLocalBackend(endpoint, scriptPath);
    }
    return {
      ok: false,
      mode: 'none',
      message: 'Lokal motor testi yalnızca Electron masaüstü uygulamasında çalışır.'
    };
  }

  async mangaExportPages(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    this.requireElectron('Manga dışa aktarma');
    return window.API.MangaExportPages(pages, defaultName);
  }

  async mangaExportPdf(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    this.requireElectron('Manga PDF dışa aktarma');
    return window.API.MangaExportPdf(pages, defaultName);
  }

  async mangaSaveState(json: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.MangaSaveState === 'function') {
      return window.API.MangaSaveState(json);
    }
    try {
      localStorage.setItem('dubai_manga_workspace', json);
      return true;
    } catch {
      return false;
    }
  }

  async mangaLoadState(): Promise<string | null> {
    if (this.isElectron && typeof window.API.MangaLoadState === 'function') {
      return window.API.MangaLoadState();
    }
    try {
      return localStorage.getItem('dubai_manga_workspace');
    } catch {
      return null;
    }
  }

  async mangaOpenFolder(chapterId?: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.MangaOpenFolder === 'function') {
      return window.API.MangaOpenFolder(chapterId);
    }
    return false;
  }

  async mangaGetOpenRouterCredits(): Promise<OpenRouterCreditsSummary> {
    if (this.isElectron && typeof window.API.MangaGetOpenRouterCredits === 'function') {
      return window.API.MangaGetOpenRouterCredits();
    }
    return {
      ok: false,
      totalCredits: 0,
      totalUsage: 0,
      remainingCredits: 0,
      keyLimit: null,
      keyLimitRemaining: null,
      keyUsageDaily: 0,
      keyUsageMonthly: 0,
      error: 'Tarayıcı önizleme modunda kredi sorgulanamaz.'
    };
  }

  onMangaProgress(cb: (event: MangaProgressEvent) => void): () => void {
    if (this.isElectron && typeof window.API.OnMangaProgress === 'function') {
      return window.API.OnMangaProgress(cb);
    }
    return () => {};
  }

  // Series Brain (Wiki-First Shared Manga + Anime Lore & LN RAG)
  async seriesList(): Promise<SeriesSummary[]> {
    if (!this.isElectron || typeof window.API.SeriesList !== 'function') return [];
    return window.API.SeriesList();
  }

  async seriesGet(seriesId: string): Promise<SeriesProfile | null> {
    if (!this.isElectron || typeof window.API.SeriesGet !== 'function') return null;
    return window.API.SeriesGet(seriesId);
  }

  async seriesCreate(name: string, description?: string): Promise<SeriesProfile> {
    this.requireElectron('Seri Hafızası');
    return window.API.SeriesCreate(name, description);
  }

  async seriesUpdate(series: SeriesProfile): Promise<SeriesProfile> {
    this.requireElectron('Seri Hafızası');
    return window.API.SeriesUpdate(series);
  }

  async seriesDelete(seriesId: string): Promise<boolean> {
    this.requireElectron('Seri Hafızası');
    return window.API.SeriesDelete(seriesId);
  }

  async seriesSelectWikiFile(seriesId: string): Promise<SeriesProfile | null> {
    this.requireElectron('Wiki JSONL seçimi');
    return window.API.SeriesSelectWikiFile(seriesId);
  }

  async seriesSelectVisualCatalogDir(seriesId: string): Promise<SeriesProfile | null> {
    this.requireElectron('Görsel Katalog seçimi');
    return window.API.SeriesSelectVisualCatalogDir(seriesId);
  }

  async seriesSearchWiki(
    seriesId: string,
    query = '',
    type: 'all' | 'character' | 'location' = 'all',
    limit = 24
  ): Promise<WikiSearchHit[]> {
    if (!this.isElectron || typeof window.API.SeriesSearchWiki !== 'function') return [];
    return window.API.SeriesSearchWiki(seriesId, query, type, limit);
  }

  async seriesImportDocument(
    seriesId: string,
    volumeTag?: string,
    filePath?: string
  ): Promise<SeriesProfile | null> {
    this.requireElectron('Light Novel yükleme');
    return window.API.SeriesImportDocument(seriesId, volumeTag, filePath);
  }

  async seriesDeleteDocument(seriesId: string, docId: string): Promise<SeriesProfile | null> {
    this.requireElectron('Light Novel silme');
    return window.API.SeriesDeleteDocument(seriesId, docId);
  }

  async seriesEmbedIndex(seriesId: string): Promise<SeriesProfile> {
    this.requireElectron('Vektör indeksleme');
    return window.API.SeriesEmbedIndex(seriesId);
  }

  async seriesQueryRag(
    seriesId: string,
    query: string,
    topK = 5,
    volumeTag?: string
  ): Promise<SeriesRagHit[]> {
    if (!this.isElectron || typeof window.API.SeriesQueryRag !== 'function') return [];
    return window.API.SeriesQueryRag(seriesId, query, topK, volumeTag);
  }

  // Local HTTP MCP Server (127.0.0.1:<port>/mcp)
  async mcpGetStatus(): Promise<McpServerStatus | null> {
    if (this.isElectron && typeof window.API.McpGetStatus === 'function') {
      return window.API.McpGetStatus();
    }
    return null;
  }

  onMcpStatus(cb: (status: McpServerStatus) => void): () => void {
    if (this.isElectron && typeof window.API.OnMcpStatus === 'function') {
      return window.API.OnMcpStatus(cb);
    }
    return () => {};
  }

  onMcpSync(cb: (event: McpSyncEvent) => void): () => void {
    if (this.isElectron && typeof window.API.OnMcpSync === 'function') {
      return window.API.OnMcpSync(cb);
    }
    return () => {};
  }

  // Global Usage & Cost Ledger
  async usageGetSummary(filter?: UsageQueryFilter): Promise<GlobalUsageSummary | null> {
    if (this.isElectron && typeof window.API.UsageGetSummary === 'function') {
      return window.API.UsageGetSummary(filter);
    }
    return null;
  }

  async usageClear(filter?: UsageQueryFilter): Promise<boolean> {
    if (this.isElectron && typeof window.API.UsageClear === 'function') {
      return window.API.UsageClear(filter);
    }
    return false;
  }

  async usageGetCredits(): Promise<OpenRouterCreditsSummary | null> {
    if (this.isElectron && typeof window.API.UsageGetCredits === 'function') {
      return window.API.UsageGetCredits();
    }
    return null;
  }

  onUsageUpdated(cb: (entry: UsageLedgerEntry | null) => void): () => void {
    if (this.isElectron && typeof window.API.OnUsageUpdated === 'function') {
      return window.API.OnUsageUpdated(cb);
    }
    return () => {};
  }

  // LLM & RAG Trace Inspector
  async llmTraceQuery(filter: LlmTraceQuery): Promise<LlmTraceEntry[]> {
    if (this.isElectron && typeof window.API.LlmTraceQuery === 'function') {
      return window.API.LlmTraceQuery(filter);
    }
    return [];
  }

  async llmTraceClear(projectId: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.LlmTraceClear === 'function') {
      return window.API.LlmTraceClear(projectId);
    }
    return false;
  }

  // Episode Blueprint & Shared LN Context
  async seriesListWikiEpisodes(seriesId: string): Promise<WikiEpisodeBlueprint[]> {
    if (this.isElectron && typeof window.API.SeriesListWikiEpisodes === 'function') {
      return window.API.SeriesListWikiEpisodes(seriesId);
    }
    return [];
  }

  async seriesResolveEpisodeContext(
    req: ResolveEpisodeContextRequest
  ): Promise<EpisodeSharedContext | null> {
    if (this.isElectron && typeof window.API.SeriesResolveEpisodeContext === 'function') {
      return window.API.SeriesResolveEpisodeContext(req);
    }
    return null;
  }

  async seriesGetCachedEpisodeContext(projectId: string): Promise<EpisodeSharedContext | null> {
    if (this.isElectron && typeof window.API.SeriesGetCachedEpisodeContext === 'function') {
      return window.API.SeriesGetCachedEpisodeContext(projectId);
    }
    return null;
  }

  async seriesClearCachedEpisodeContext(projectId: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SeriesClearCachedEpisodeContext === 'function') {
      return window.API.SeriesClearCachedEpisodeContext(projectId);
    }
    return false;
  }

  private requireElectron(featureName: string): void {
    if (!this.isElectron) {
      throw new Error(`${featureName} için uygulamayı Electron üzerinden (npm run dev) çalıştırın.`);
    }
  }
}
