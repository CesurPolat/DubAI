import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { AiProvider } from './services/config.service';
import { AppConfigSummary, SelectedMediaFile, SetupStatus } from './services/setup.service';
import { Content } from './DTOs/content';
import {
  ExportVideoRequest,
  MediaProbeResult,
  PipelineProgressEvent,
  SubtitleSegmentDTO,
  SynthesizeDubRequest,
  SynthesizeDubResult,
  TranslatedSegmentDTO,
  TranslateRequest
} from './services/dubbing.service';

export interface IAPIs {
  // Setup Service
  SelectDirectory: () => Promise<string>;
  SetGPTToken: (token: string) => Promise<boolean>;
  SetAiProvider: (provider: AiProvider) => Promise<boolean>;
  SetOpenRouterToken: (token: string) => Promise<boolean>;
  SetOpenRouterModel: (model: string) => Promise<boolean>;
  SetupChecker: () => Promise<SetupStatus>;
  GetConfig: () => Promise<AppConfigSummary>;
  SelectMediaFile: () => Promise<SelectedMediaFile | null>;

  // Web Installation Service
  GetContent: (url: string) => Promise<Content>;

  // Dubbing & Media Pipeline Service
  GetPathForFile: (file: File) => string;
  GetMediaUrl: (filePath: string) => string;
  InspectMedia: (filePath: string) => Promise<MediaProbeResult>;
  PreparePreview: (filePath: string, projectId: string) => Promise<string>;
  ExtractSubtitleTrack: (filePath: string, streamIndex: number) => Promise<SubtitleSegmentDTO[]>;
  ImportSrtFile: (filePath?: string) => Promise<SubtitleSegmentDTO[] | null>;
  TranslateSegments: (req: TranslateRequest) => Promise<TranslatedSegmentDTO[]>;
  SynthesizeDub: (req: SynthesizeDubRequest) => Promise<SynthesizeDubResult>;
  ExportDubbedVideo: (req: ExportVideoRequest) => Promise<string | null>;
  OnPipelineProgress: (cb: (event: PipelineProgressEvent) => void) => () => void;
}

const APIs: IAPIs = {
  // Setup Service
  SelectDirectory: () => ipcRenderer.invoke('selectVideosDirectory'),
  SetGPTToken: (token: string) => ipcRenderer.invoke('setGPTToken', token),
  SetAiProvider: (provider: AiProvider) => ipcRenderer.invoke('setAiProvider', provider),
  SetOpenRouterToken: (token: string) => ipcRenderer.invoke('setOpenRouterToken', token),
  SetOpenRouterModel: (model: string) => ipcRenderer.invoke('setOpenRouterModel', model),
  SetupChecker: () => ipcRenderer.invoke('setupChecker'),
  GetConfig: () => ipcRenderer.invoke('getConfig'),
  SelectMediaFile: () => ipcRenderer.invoke('selectMediaFile'),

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
  TranslateSegments: (req: TranslateRequest) => ipcRenderer.invoke('translateSegments', req),
  SynthesizeDub: (req: SynthesizeDubRequest) => ipcRenderer.invoke('synthesizeDub', req),
  ExportDubbedVideo: (req: ExportVideoRequest) => ipcRenderer.invoke('exportDubbedVideo', req),
  OnPipelineProgress: (cb: (event: PipelineProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: PipelineProgressEvent) => cb(payload);
    ipcRenderer.on('pipeline:progress', listener);
    return () => ipcRenderer.removeListener('pipeline:progress', listener);
  }
};

contextBridge.exposeInMainWorld('API', APIs);

// Prevent Back & Next Page Buttons From Mouse
window.addEventListener('mouseup', (e) => {
  if (e.button === 3 || e.button === 4) {
    e.preventDefault();
  }
});
