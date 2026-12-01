import { Injectable } from '@angular/core';
import type { Content } from '../../../../electron/DTOs/content';
import type {
  AnalyzeCharactersRequest,
  ExportSrtRequest,
  ExportVideoRequest,
  SeparateVocalsRequest,
  SeparateVocalsResult,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranslateRequest
} from '../../../../electron/services/dubbing.service';
import type { AnalyzedLineResult } from '../../../../electron/services/gpt.service';
import type {
  AiProvider,
  AppConfigSummary,
  MediaProbeResult,
  OpenRouterTtsModelInfo,
  PipelineProgressEvent,
  SelectedMediaFile,
  SubtitleSegment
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

  async installUvrCli(gpu = false): Promise<{ ok: boolean; message: string }> {
    this.requireElectron('UVR CLI kurulumu');
    return window.API.InstallUvrCli(gpu);
  }

  async getOpenRouterTtsModels(): Promise<OpenRouterTtsModelInfo[]> {
    if (this.isElectron && typeof window.API.GetOpenRouterTtsModels === 'function') {
      return window.API.GetOpenRouterTtsModels();
    }
    return [];
  }

  async getConfig(): Promise<AppConfigSummary> {
    if (this.isElectron && typeof window.API.GetConfig === 'function') {
      return window.API.GetConfig();
    }
    return {
      videosDirectory: 'C:\\Users\\Studio\\Videos\\DubAI (Tarayıcı Önizleme)',
      aiProvider: 'openai',
      ttsProvider: 'openai',
      hasGptToken: false,
      maskedGptToken: '',
      hasOpenRouterToken: false,
      maskedOpenRouterToken: '',
      openRouterModel: 'openai/gpt-4o-mini',
      openRouterTtsModel: 'openai/gpt-4o-mini-tts-2025-12-15',
      openRouterTtsVoice: '',
      openRouterTtsInstructions: '',
      uvrModel: 'UVR-MDX-NET-Inst_HQ_3.onnx',
      uvrInstalled: false,
      uvrCudaReady: false,
      useGpu: false,
      gpuName: '',
      ffmpegInstalled: false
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

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    this.requireElectron('Karakter ve ton analizi');
    return window.API.AnalyzeCharacters(req);
  }

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    this.requireElectron('AI Çeviri');
    return window.API.TranslateSegments(req);
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    this.requireElectron('AI Dublaj sentezi');
    return window.API.SynthesizeDub(req);
  }

  async separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    this.requireElectron('UVR ses ayrıştırma');
    return window.API.SeparateVocals(req);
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

  async extractWaveform(filePath: string, maxSamples = 3200): Promise<number[]> {
    if (this.isElectron && typeof window.API.ExtractWaveform === 'function') {
      return window.API.ExtractWaveform(filePath, maxSamples);
    }
    return [];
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

  private requireElectron(featureName: string): void {
    if (!this.isElectron) {
      throw new Error(`${featureName} için uygulamayı Electron üzerinden (npm run dev) çalıştırın.`);
    }
  }
}
