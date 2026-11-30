import { Injectable } from '@angular/core';
import type { Content } from '../../../../electron/DTOs/content';
import type {
  ExportVideoRequest,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranslateRequest
} from '../../../../electron/services/dubbing.service';
import type {
  AiProvider,
  AppConfigSummary,
  MediaProbeResult,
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

  async getConfig(): Promise<AppConfigSummary> {
    if (this.isElectron && typeof window.API.GetConfig === 'function') {
      return window.API.GetConfig();
    }
    return {
      videosDirectory: 'C:\\Users\\Studio\\Videos\\DubAI (Tarayıcı Önizleme)',
      aiProvider: 'openai',
      hasGptToken: false,
      maskedGptToken: '',
      hasOpenRouterToken: false,
      maskedOpenRouterToken: '',
      openRouterModel: 'openai/gpt-4o-mini',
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

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    this.requireElectron('AI Çeviri');
    return window.API.TranslateSegments(req);
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    this.requireElectron('AI Dublaj sentezi');
    return window.API.SynthesizeDub(req);
  }

  async exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    this.requireElectron('Video dışa aktarma');
    return window.API.ExportDubbedVideo(req);
  }

  onPipelineProgress(cb: (event: PipelineProgressEvent) => void): () => void {
    if (this.isElectron && typeof window.API.OnPipelineProgress === 'function') {
      return window.API.OnPipelineProgress(cb);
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
