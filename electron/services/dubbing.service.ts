import { app, dialog, ipcMain, shell, WebContents } from 'electron';
import { ChildProcess, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from './config.service';
import {
  AnalyzedLineResult,
  CharacterProfile,
  GptService,
  KEEP_ORIGINAL_MARKER,
  RateLimitError,
  isKeepOriginalText,
  isNonVerbalVocalization
} from './gpt.service';
import { SPEAKER_EMBED_PY } from './speaker-embed-script';
import { FEMALE_VOICE_SET, MALE_VOICE_SET } from './voice-catalog';
import {
  ClusterMatchInput,
  ClusterMatchResult,
  VoiceCalibrationService,
  VoiceCatalogStatus
} from './voice-calibration.service';
import type { EpisodeSharedContext, SeriesBrainService } from './series-brain.service';
import { llmTraceService, type LlmTraceRagInfo } from './llm-trace.service';
import { fetchOpenRouterLlmCatalog, fetchOpenRouterTtsCatalog } from './setup.service';
import {
  PricingSource,
  estimateLlmCostUsd,
  estimateTtsCostUsd,
  usageLedger
} from './usage-ledger.service';

const execFilePromise = promisify(execFile);

export interface EmbeddedSubtitleTrack {
  streamIndex: number;
  codec: string;
  language: string;
  title: string;
  isTextBased: boolean;
}

export interface MediaProbeResult {
  filePath: string;
  fileName: string;
  fileSize: number;
  duration: number;
  resolution: string;
  videoCodec: string;
  audioCodec: string;
  hasVideo: boolean;
  hasAudio: boolean;
  subtitleTracks: EmbeddedSubtitleTrack[];
}

export interface SubtitleSegmentDTO {
  id: string;
  start: number;
  end: number;
  speaker: string;
  originalText: string;
  translatedText: string;
  voice: string;
  speakingStyle?: string;
  forceInstructions?: boolean;
  status: 'draft' | 'translated' | 'dubbed';
}

export interface AnalyzeCharactersRequest {
  projectId?: string;
  projectName?: string;
  sourceFilePath?: string;
  seriesId?: string;
  episodeKey?: string;
  volumeTag?: string;
  segments: Array<{ id: string; text: string; originalText?: string; start: number; end: number }>;
}

export interface TranslateRequest {
  projectId?: string;
  projectName?: string;
  sourceFilePath?: string;
  seriesId?: string;
  episodeKey?: string;
  volumeTag?: string;
  segments: Array<{
    id: string;
    originalText: string;
    start: number;
    end: number;
    speaker?: string;
    speakingStyle?: string;
  }>;
  sourceLang: string;
  targetLang: string;
}

export interface TranslatedSegmentDTO {
  id: string;
  translatedText: string;
}

export interface DubFitInfo {
  status: 'fit' | 'sped' | 'clipped';
  tempo: number;
  trimmedSec?: number;
  snappedStartDelta?: number;
  snappedEndDelta?: number;
}

export interface SynthesizeDubRequest {
  projectId: string;
  projectName?: string;
  sourceFilePath?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    speaker?: string;
    translatedText: string;
    voice: string;
    speakingStyle?: string;
    forceInstructions?: boolean;
    volume?: number;
  }>;
  duration: number;
}

export interface SynthesizeDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
  groupCount?: number;
  backgroundDuckCount?: number;
  snappedCount?: number;
  fitBySegmentId?: Record<string, DubFitInfo>;
}

export interface PartialDubRequest {
  projectId: string;
  projectName?: string;
  sourceFilePath?: string;
  existingDubTrackPath?: string;
  targetSegmentIds: string[];
  forceRegenerate?: boolean;
  segments: SynthesizeDubRequest['segments'];
  duration: number;
}

export interface PartialDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
  patchedExisting: boolean;
  fitBySegmentId?: Record<string, DubFitInfo>;
}

export interface SeparateVocalsRequest {
  projectId: string;
  sourceFilePath: string;
  speechRanges?: Array<{ start: number; end: number }>;
}

export interface SeparateVocalsResult {
  instrumentalPath: string;
  vocalPath?: string;
  selectiveMode?: boolean;
  processedPct?: number;
}

export interface SnapSegmentsToVocalRequest {
  projectId: string;
  vocalPath?: string;
  sourceFilePath?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText?: string;
    translatedText?: string;
  }>;
}

export interface SnapSegmentsToVocalResult {
  snappedCount: number;
  savedSilenceSec: number;
  usedVocalTrack: boolean;
  updates: Array<{
    id: string;
    start: number;
    end: number;
    startDelta: number;
    endDelta: number;
  }>;
}

export interface ExportVideoRequest {
  projectId: string;
  sourceFilePath: string;
  dubTrackPath: string;
  instrumentalPath?: string;
  vocalPath?: string;
  mixMode: 'original' | 'vocal' | 'instrumental' | 'mix' | 'dubbed';
  defaultFileName: string;
}

export interface ExportSrtRequest {
  projectId?: string;
  content: string;
  defaultFileName: string;
}

export interface ShortenClippedRequest {
  projectId?: string;
  projectName?: string;
  targetLang: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText: string;
    translatedText: string;
    speaker?: string;
    trimmedSec?: number;
    tempo?: number;
  }>;
}

export interface EstimateStudioActionRequest {
  mode: 'translate' | 'analyze' | 'dub';
  projectId: string;
  hasSeriesContext?: boolean;
  seriesId?: string;
  episodeKey?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText: string;
    translatedText: string;
    speaker?: string;
    voice?: string;
    speakingStyle?: string;
  }>;
}

export interface StudioActionCostEstimate {
  mode: 'translate' | 'analyze' | 'dub';
  provider: string;
  model: string;
  isFree: boolean;
  totalSegments: number;
  billableSegments: number;
  cachedSegments: number;
  skippedSegments: number;
  billableChars: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedCostUsd: number;
  costPerUnitUsd: number;
  priceSource: PricingSource;
  priceDetail: string;
  remainingCreditsUsd: number | null;
  insufficientCredits: boolean;
  isReasoningRisk: boolean;
  warning?: string;
}

export interface PipelineProgressEvent {
  stage: string;
  label: string;
  progress: number;
  paused?: boolean;
}

export interface VoiceVectorRequest {
  projectId: string;
  seriesId?: string;
  sourceFilePath: string;
  segments: Array<{ id: string; start: number; end: number }>;
  distanceThreshold?: number;
  forceRefresh?: boolean;
}

export interface VoiceVectorPoint {
  segmentId: string;
  clusterId: string;
  x: number;
  y: number;
  pitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  centroidSim: number;
  nearest: Array<{ id: string; sim: number }>;
  matchedSpeaker: string | null;
}

export interface VoiceVectorCluster {
  clusterId: string;
  count: number;
  x: number;
  y: number;
  medianPitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  similarities: Record<string, number>;
  matchedSpeaker: string | null;
  matchedVoice: string | null;
  matchScore: number | null;
  centroid?: number[];
}

export interface VoiceVectorMapResult {
  points: VoiceVectorPoint[];
  clusters: VoiceVectorCluster[];
  totalSegments: number;
  embeddedSegments: number;
  cached: boolean;
}

const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text'
]);

const BROWSER_FRIENDLY_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const BROWSER_FRIENDLY_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);

export class DubbingService {
  private readonly gptService = new GptService();
  private readonly voiceCalibrationService: VoiceCalibrationService;
  private readonly seriesBrainService?: SeriesBrainService;
  private readonly webContents: WebContents;
  private activeAbortController: AbortController | null = null;
  private activeChildProcess: ChildProcess | null = null;
  private isPaused = false;
  private pauseResumeResolvers: Array<() => void> = [];
  private lastProgress: PipelineProgressEvent = { stage: '', label: '', progress: 0 };

  constructor(webContents: WebContents, seriesBrainService?: SeriesBrainService) {
    this.webContents = webContents;
    this.seriesBrainService = seriesBrainService;
    this.voiceCalibrationService = new VoiceCalibrationService(
      this.gptService,
      () => this.getBaseWorkRoot(),
      () => this.getSpeakerModelsDir()
    );
    this.initListeners();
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
    ipcMain.handle('extractWaveform', (_e, filePath: string, maxSamples?: number, timelineSec?: number) =>
      this.extractWaveform(filePath, maxSamples, timelineSec)
    );
    ipcMain.handle('extractVoiceVectors', (_e, req: VoiceVectorRequest) =>
      this.extractVoiceVectors(req)
    );
    ipcMain.handle('getVoiceCatalogStatus', () =>
      this.voiceCalibrationService.getCatalogStatus()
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

  private getVideosRoot(): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  private getProjectsRoot(): string {
    const dir = path.join(this.getVideosRoot(), 'projects');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getWorkspaceIndexPath(): string {
    return path.join(this.getVideosRoot(), 'workspace.json');
  }

  private readWorkspaceIndex(): {
    activeProjectId?: string;
    projectOrder?: string[];
    projectFolders?: Record<string, string>;
  } {
    try {
      const idxPath = this.getWorkspaceIndexPath();
      if (!fs.existsSync(idxPath)) return {};
      return JSON.parse(fs.readFileSync(idxPath, 'utf-8')) as {
        activeProjectId?: string;
        projectOrder?: string[];
        projectFolders?: Record<string, string>;
      };
    } catch {
      return {};
    }
  }

  private sanitizeProjectSlug(name: string): string {
    const trMap: Record<string, string> = {
      ç: 'c',
      ğ: 'g',
      ı: 'i',
      ö: 'o',
      ş: 's',
      ü: 'u',
      Ç: 'c',
      Ğ: 'g',
      İ: 'i',
      Ö: 'o',
      Ş: 's',
      Ü: 'u'
    };
    const ascii = (name || 'proje')
      .replace(/[çğıöşüÇĞİÖŞÜ]/g, (ch) => trMap[ch] || ch)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36);
    return ascii || 'proje';
  }

  private resolveProjectFolderName(projectId: string, projectName?: string): string {
    const idx = this.readWorkspaceIndex();
    const mapped = idx.projectFolders?.[projectId];
    if (mapped) {
      return mapped;
    }

    const projectsRoot = this.getProjectsRoot();
    // Check if an existing folder ends with this projectId suffix
    const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const shortId = safeId.replace(/^proj-/, '').slice(-8) || safeId;
    try {
      const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const pjPath = path.join(projectsRoot, entry.name, 'project.json');
        if (fs.existsSync(pjPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(pjPath, 'utf-8')) as { id?: string };
            if (parsed.id === projectId) return entry.name;
          } catch {
            // ignore unreadable project.json
          }
        }
      }
    } catch {
      // ignore scan error
    }

    const slug = this.sanitizeProjectSlug(projectName || projectId);
    return `${slug}__${shortId}`;
  }

  private ensureProjectStructure(projectId: string, projectName?: string): string {
    const folderName = this.resolveProjectFolderName(projectId, projectName);
    const projectDir = path.join(this.getProjectsRoot(), folderName);
    fs.mkdirSync(projectDir, { recursive: true });
    for (const sub of ['preview', 'dubs', 'uvr', 'exports']) {
      fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
    }
    return projectDir;
  }

  private getProjectSubDir(
    projectId: string,
    sub: 'preview' | 'dubs' | 'uvr' | 'exports' | 'refs'
  ): string {
    const projectDir = this.ensureProjectStructure(projectId);
    const dir = path.join(projectDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  saveWorkspaceState(json: string): boolean {
    try {
      const parsed = JSON.parse(json) as {
        activeProjectId?: string;
        projects?: Array<{ id: string; name?: string; [key: string]: unknown }>;
      };
      const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
      const prevIdx = this.readWorkspaceIndex();
      const projectFolders: Record<string, string> = { ...(prevIdx.projectFolders || {}) };
      const projectOrder: string[] = [];

      for (const proj of projects) {
        if (!proj?.id) continue;
        const folderName =
          projectFolders[proj.id] || this.resolveProjectFolderName(proj.id, proj.name);
        projectFolders[proj.id] = folderName;
        projectOrder.push(proj.id);

        const projectDir = path.join(this.getProjectsRoot(), folderName);
        fs.mkdirSync(projectDir, { recursive: true });
        for (const sub of ['preview', 'dubs', 'uvr', 'exports']) {
          fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
        }
        fs.writeFileSync(
          path.join(projectDir, 'project.json'),
          JSON.stringify(proj, null, 2),
          'utf-8'
        );
      }

      // Prune stale folder mappings for deleted projects
      const activeIds = new Set(projectOrder);
      for (const key of Object.keys(projectFolders)) {
        if (!activeIds.has(key)) {
          delete projectFolders[key];
        }
      }

      fs.writeFileSync(
        this.getWorkspaceIndexPath(),
        JSON.stringify(
          {
            activeProjectId: parsed.activeProjectId || projectOrder[0] || null,
            projectOrder,
            projectFolders
          },
          null,
          2
        ),
        'utf-8'
      );
      return true;
    } catch {
      return false;
    }
  }

  loadWorkspaceState(): string | null {
    try {
      const projectsRoot = this.getProjectsRoot();
      const idx = this.readWorkspaceIndex();
      const loadedById = new Map<string, { id: string; [key: string]: unknown }>();

      const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const pjPath = path.join(projectsRoot, entry.name, 'project.json');
        if (!fs.existsSync(pjPath)) continue;
        try {
          const proj = JSON.parse(fs.readFileSync(pjPath, 'utf-8')) as {
            id?: string;
            [key: string]: unknown;
          };
          if (proj?.id) {
            loadedById.set(proj.id, proj as { id: string; [key: string]: unknown });
          }
        } catch {
          // Skip corrupted project.json
        }
      }

      if (loadedById.size > 0) {
        const ordered: Array<{ id: string; [key: string]: unknown }> = [];
        for (const id of idx.projectOrder || []) {
          const found = loadedById.get(id);
          if (found) {
            ordered.push(found);
            loadedById.delete(id);
          }
        }
        for (const leftover of loadedById.values()) {
          ordered.push(leftover);
        }
        return JSON.stringify({
          activeProjectId: idx.activeProjectId || ordered[0]?.id,
          projects: ordered
        });
      }

      // Backward-compatible migration from legacy .dubai-work/workspace_state.json
      const legacyPath = path.join(this.getBaseWorkRoot(), 'workspace_state.json');
      if (fs.existsSync(legacyPath)) {
        const raw = fs.readFileSync(legacyPath, 'utf-8');
        this.saveWorkspaceState(raw);
        return raw;
      }

      return null;
    } catch {
      return null;
    }
  }

  deleteProjectFiles(projectId: string): boolean {
    try {
      llmTraceService.clear(projectId);
      this.seriesBrainService?.clearCachedEpisodeSharedContext(projectId);
      const idx = this.readWorkspaceIndex();
      const projectsRoot = this.getProjectsRoot();
      const targetFolders = new Set<string>();

      if (idx.projectFolders?.[projectId]) {
        targetFolders.add(idx.projectFolders[projectId]);
      }

      const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const shortId = safeId.replace(/^proj-/, '').slice(-8) || safeId;

      if (fs.existsSync(projectsRoot)) {
        for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (entry.name.endsWith(`__${shortId}`)) {
            targetFolders.add(entry.name);
            continue;
          }
          const pjPath = path.join(projectsRoot, entry.name, 'project.json');
          if (fs.existsSync(pjPath)) {
            try {
              const parsed = JSON.parse(fs.readFileSync(pjPath, 'utf-8')) as { id?: string };
              if (parsed.id === projectId) targetFolders.add(entry.name);
            } catch {
              // ignore
            }
          }
        }
      }

      for (const folderName of targetFolders) {
        const projectDir = path.join(projectsRoot, folderName);
        if (!fs.existsSync(projectDir)) continue;
        // Remove project.json first so a deleted project can never reappear even if a video handle lags
        const pjPath = path.join(projectDir, 'project.json');
        try {
          if (fs.existsSync(pjPath)) fs.unlinkSync(pjPath);
        } catch {
          // ignore
        }
        fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      }

      // Also clean up any legacy .dubai-work/<projectId> directory
      const legacyDir = path.join(this.getBaseWorkRoot(), safeId);
      if (fs.existsSync(legacyDir)) {
        fs.rmSync(legacyDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      }
      return true;
    } catch {
      return false;
    }
  }

  async openProjectFolder(projectId?: string): Promise<boolean> {
    try {
      const targetDir = projectId
        ? this.ensureProjectStructure(projectId)
        : this.getProjectsRoot();
      const errMsg = await shell.openPath(targetDir);
      return errMsg === '';
    } catch {
      return false;
    }
  }

  pausePipeline(): boolean {
    if (!this.activeAbortController || this.isPaused) return false;
    this.isPaused = true;
    this.emitProgress(
      this.lastProgress.stage || 'job',
      `Duraklatıldı (${this.lastProgress.progress}%) — Devam Et'e basın`,
      this.lastProgress.progress,
      true
    );
    return true;
  }

  resumePipeline(): boolean {
    if (!this.isPaused) return false;
    this.isPaused = false;
    const resolvers = this.pauseResumeResolvers.splice(0);
    resolvers.forEach((r) => r());
    this.emitProgress(
      this.lastProgress.stage || 'job',
      'Kaldığı yerden devam ediyor...',
      this.lastProgress.progress,
      false
    );
    return true;
  }

  cancelPipeline(): boolean {
    this.isPaused = false;
    const resolvers = this.pauseResumeResolvers.splice(0);
    resolvers.forEach((r) => r());

    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    if (this.activeChildProcess && !this.activeChildProcess.killed) {
      this.activeChildProcess.kill('SIGTERM');
      this.activeChildProcess = null;
    }
    this.emitProgress('cancel', 'İşlem iptal edildi.', 100, false);
    return true;
  }

  private waitIfPaused(signal: AbortSignal): Promise<void> {
    if (!this.isPaused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        return;
      }
      const onResume = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.pauseResumeResolvers = this.pauseResumeResolvers.filter((r) => r !== onResume);
        reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
      };
      this.pauseResumeResolvers.push(onResume);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private beginJob(): AbortController {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.isPaused = false;
    this.pauseResumeResolvers = [];
    const controller = new AbortController();
    this.activeAbortController = controller;
    return controller;
  }

  private endJob(controller: AbortController): void {
    this.isPaused = false;
    const resolvers = this.pauseResumeResolvers.splice(0);
    resolvers.forEach((r) => r());
    if (this.activeAbortController === controller) {
      this.activeAbortController = null;
    }
  }

  private isAbortError(err: unknown): boolean {
    return (
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.includes('iptal edildi'))
    );
  }

  private sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private isModerationError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
      msg.includes('prohibited_content') ||
      msg.includes('content moderation') ||
      msg.includes('safety') ||
      msg.includes('blocked this request')
    );
  }

  private isInFlightBudgetError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    return msg.includes('in_flight_budget') || msg.includes('in-flight requests');
  }

  private isTransientNetworkError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    return (
      msg.includes('in_flight_budget') ||
      msg.includes('in-flight requests') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('epipe') ||
      msg.includes('socket hang up') ||
      msg.includes('fetch failed') ||
      msg.includes('terminated') ||
      msg.includes('(500)') ||
      msg.includes('(502)') ||
      msg.includes('(503)') ||
      msg.includes('(504)')
    );
  }

  private async runWithRateLimitRetry<T>(
    fn: () => Promise<T>,
    stage: string,
    baseProgress: number,
    signal: AbortSignal,
    maxRetries = 5
  ): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      try {
        return await fn();
      } catch (err) {
        if (signal.aborted || this.isAbortError(err)) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }
        if (err instanceof RateLimitError && attempt < maxRetries) {
          let remainingSec = Math.max(2, Math.ceil(err.retryAfterMs / 1000));
          while (remainingSec > 0) {
            this.emitProgress(
              stage,
              `Hız sınırı (429) — ${remainingSec} sn sonra otomatik devam edilecek...`,
              baseProgress
            );
            await this.sleepCancellable(1000, signal);
            remainingSec--;
          }
          continue;
        }
        if (this.isTransientNetworkError(err) && attempt < maxRetries) {
          const isBudget = this.isInFlightBudgetError(err);
          let remainingSec = Math.min(15, 3 * (attempt + 1));
          while (remainingSec > 0) {
            this.emitProgress(
              stage,
              isBudget
                ? `OpenRouter eşzamanlı kredi rezervasyonu bekleniyor — ${remainingSec} sn sonra yeniden deneniyor (${attempt + 1}/${maxRetries})...`
                : `Bağlantı koptu (ECONNRESET) — ${remainingSec} sn sonra yeniden deneniyor (${attempt + 1}/${maxRetries})...`,
              baseProgress
            );
            await this.sleepCancellable(1000, signal);
            remainingSec--;
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error('Bağlantı veya hız sınırı nedeniyle işlem tamamlanamadı.');
  }

  private emitProgress(stage: string, label: string, progress: number, paused?: boolean): void {
    const evt: PipelineProgressEvent = {
      stage,
      label,
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      paused: paused ?? this.isPaused
    };
    this.lastProgress = evt;
    if (!this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:progress', evt);
    }
  }

  private emitTranslationBatch(batch: TranslatedSegmentDTO[]): void {
    if (batch.length > 0 && !this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:translationBatch', batch);
    }
  }

  private emitAnalysisBatch(batch: AnalyzedLineResult[]): void {
    if (batch.length > 0 && !this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:analysisBatch', batch);
    }
  }

  private getBaseWorkRoot(): string {
    const root = path.join(this.getVideosRoot(), '.dubai-work');
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  private getWorkDir(projectId: string): string {
    return this.ensureProjectStructure(projectId);
  }

  private getSharedTtsCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_tts_cache');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getWaveformCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_waveforms');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async extractWaveform(filePath: string, maxSamples = 120000, timelineSec = 0): Promise<number[]> {
    if (!filePath || !fs.existsSync(filePath)) {
      return [];
    }

    const stat = fs.statSync(filePath);
    const clampedMax = Math.max(400, Math.min(180000, Math.round(maxSamples)));
    const cacheKey = crypto
      .createHash('sha1')
      .update(`v4|${timelineSec}|${filePath}|${stat.size}|${Math.floor(stat.mtimeMs)}|${clampedMax}`)
      .digest('hex');
    const cachePath = path.join(this.getWaveformCacheDir(), `${cacheKey}.json`);

    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as number[];
        if (Array.isArray(cached) && cached.length > 0) {
          return cached;
        }
      } catch {
        // Recompute if cache file is corrupted
      }
    }

    // Stream mono 8kHz signed 16-bit PCM from FFmpeg and compute 10ms peak buckets on the fly
    const sampleRate = 8000;
    const samplesPerChunk = 80; // 10ms per raw peak bucket
    const rawPeaks: number[] = [];

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          filePath,
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(sampleRate),
          '-f',
          's16le',
          'pipe:1'
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let leftover: Buffer | null = null;
      let bucketMax = 0;
      let bucketCount = 0;

      child.stdout.on('data', (chunk: Buffer) => {
        const buf = leftover ? Buffer.concat([leftover, chunk]) : chunk;
        const evenLen = buf.length - (buf.length % 2);
        leftover = evenLen < buf.length ? buf.subarray(evenLen) : null;

        for (let i = 0; i < evenLen; i += 2) {
          const sample = Math.abs(buf.readInt16LE(i));
          if (sample > bucketMax) bucketMax = sample;
          bucketCount++;
          if (bucketCount >= samplesPerChunk) {
            rawPeaks.push(bucketMax / 32768);
            bucketMax = 0;
            bucketCount = 0;
          }
        }
      });

      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (bucketCount > 0) {
          rawPeaks.push(bucketMax / 32768);
        }
        if (code === 0 || rawPeaks.length > 0) {
          resolve();
        } else {
          reject(new Error(`FFmpeg waveform extraction exited with code ${code}`));
        }
      });
    });

    if (rawPeaks.length === 0) {
      return [];
    }

    // Preserve the 10 ms time scale when dialogue ends before the video.
    if (Number.isFinite(timelineSec) && timelineSec > 0) {
      const buckets = Math.round(timelineSec * sampleRate / samplesPerChunk);
      const previous = rawPeaks.length;
      rawPeaks.length = buckets;
      if (buckets > previous) rawPeaks.fill(0, previous);
    }

    // Downsample to clampedMax while preserving local maxima (speech bursts stay sharp)
    let result: number[];
    if (rawPeaks.length <= clampedMax) {
      result = rawPeaks;
    } else {
      result = new Array<number>(clampedMax);
      const step = rawPeaks.length / clampedMax;
      for (let i = 0; i < clampedMax; i++) {
        const start = Math.floor(i * step);
        const end = Math.min(rawPeaks.length, Math.max(start + 1, Math.floor((i + 1) * step)));
        let peak = 0;
        for (let j = start; j < end; j++) {
          if (rawPeaks[j] > peak) peak = rawPeaks[j];
        }
        result[i] = peak;
      }
    }

    // Normalize relative to 98th-percentile-ish max so quiet videos are still readable
    let maxPeak = 0;
    for (let i = 0; i < result.length; i++) {
      if (result[i] > maxPeak) maxPeak = result[i];
    }
    const norm = maxPeak > 0.01 ? 1 / maxPeak : 1;
    const normalized = result.map((v) => Math.min(1, Math.round(v * norm * 1000) / 1000));

    try {
      fs.writeFileSync(cachePath, JSON.stringify(normalized), 'utf-8');
    } catch {
      // Ignore cache write errors
    }

    return normalized;
  }

  async inspectMedia(filePath: string): Promise<MediaProbeResult> {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Medya dosyası diskte bulunamadı.');
    }

    const stat = fs.statSync(filePath);
    let stdout = '';
    try {
      const res = await execFilePromise(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { encoding: 'utf-8', maxBuffer: 15 * 1024 * 1024 }
      );
      stdout = res.stdout;
    } catch (err) {
      const stderr = String((err as { stderr?: string })?.stderr || '').trim();
      if (
        stderr.includes('EBML header parsing failed') ||
        stderr.includes('Invalid data found')
      ) {
        throw new Error(
          `Bu video dosyası bozuk veya henüz tam indirilmemiş (ör. tamamlanmamış torrent/indirme): ${path.basename(filePath)}`
        );
      }
      throw new Error(
        `Medya analiz edilemedi (${path.basename(filePath)}): ${stderr || (err instanceof Error ? err.message : 'Bilinmeyen ffprobe hatası')}`
      );
    }

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        index: number;
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        tags?: Record<string, string>;
      }>;
    };

    const streams = parsed.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

    const duration = Number(parsed.format?.duration) || 0;
    const resolution =
      videoStream?.width && videoStream?.height
        ? `${videoStream.width}×${videoStream.height}`
        : videoStream
          ? 'Video'
          : 'Audio';

    const subtitleTracks: EmbeddedSubtitleTrack[] = subtitleStreams.map((s, idx) => {
      const codec = (s.codec_name || 'unknown').toLowerCase();
      const lang = s.tags?.['language'] || s.tags?.['LANGUAGE'] || 'und';
      const title = s.tags?.['title'] || s.tags?.['TITLE'] || `Altyazı Kanalı ${idx + 1}`;
      return {
        streamIndex: s.index,
        codec,
        language: lang,
        title,
        isTextBased: TEXT_SUBTITLE_CODECS.has(codec)
      };
    });

    return {
      filePath,
      fileName: path.basename(filePath),
      fileSize: stat.size,
      duration: Math.round(duration * 10) / 10,
      resolution,
      videoCodec: (videoStream?.codec_name || '').toLowerCase(),
      audioCodec: (audioStream?.codec_name || '').toLowerCase(),
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
      subtitleTracks
    };
  }

  async preparePreview(filePath: string, projectId: string): Promise<string> {
    const probe = await this.inspectMedia(filePath);
    const ext = path.extname(filePath).toLowerCase();

    const isContainerFriendly = ext === '.mp4' || ext === '.webm' || ext === '.mp3' || ext === '.wav';
    const isVideoFriendly = !probe.hasVideo || BROWSER_FRIENDLY_VIDEO.has(probe.videoCodec);
    const isAudioFriendly = !probe.hasAudio || BROWSER_FRIENDLY_AUDIO.has(probe.audioCodec);

    if (isContainerFriendly && isVideoFriendly && isAudioFriendly) {
      return filePath;
    }

    const stat = fs.statSync(filePath);
    const hash = crypto
      .createHash('md5')
      .update(`${filePath}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 12);

    const previewDir = this.getProjectSubDir(projectId, 'preview');
    const previewPath = path.join(previewDir, `preview_${hash}.mp4`);

    if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) {
      return previewPath;
    }

    const useGpu = Boolean(ConfigService.get('useGpu'));
    const buildPreviewArgs = (useNvenc: boolean): string[] => {
      const a: string[] = ['-y', '-i', filePath];
      if (probe.hasVideo) {
        a.push('-map', '0:v:0');
        if (probe.videoCodec === 'h264') {
          a.push('-c:v', 'copy');
        } else if (useNvenc) {
          a.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '26', '-pix_fmt', 'yuv420p');
        } else {
          a.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p');
        }
      }
      if (probe.hasAudio) {
        a.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
      }
      a.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', previewPath);
      return a;
    };

    this.emitProgress('preview', 'MKV önizleme için hazırlanıyor...', 5);
    try {
      await this.runFfmpegWithProgress(
        buildPreviewArgs(useGpu && probe.videoCodec !== 'h264'),
        probe.duration,
        'preview',
        useGpu && probe.videoCodec !== 'h264'
          ? 'MKV önizleme hazırlanıyor (GPU NVENC)...'
          : 'MKV önizleme hazırlanıyor...'
      );
    } catch (err) {
      if (useGpu && probe.videoCodec !== 'h264') {
        await this.runFfmpegWithProgress(
          buildPreviewArgs(false),
          probe.duration,
          'preview',
          'MKV önizleme hazırlanıyor (CPU fallback)...'
        );
      } else {
        throw err;
      }
    }
    this.emitProgress('preview', 'Önizleme hazır.', 100);
    return previewPath;
  }

  async extractSubtitleTrack(filePath: string, streamIndex: number): Promise<SubtitleSegmentDTO[]> {
    this.emitProgress('subtitle', 'MKV gömülü altyazı çıkarılıyor...', 35);
    const { stdout } = await execFilePromise(
      'ffmpeg',
      ['-v', 'error', '-i', filePath, '-map', `0:${streamIndex}`, '-f', 'srt', 'pipe:1'],
      { encoding: 'utf-8', maxBuffer: 25 * 1024 * 1024 }
    );
    const segments = this.parseSrt(stdout);
    this.emitProgress('subtitle', `${segments.length} altyazı segmenti çıkarıldı.`, 100);
    return segments;
  }

  async importSrtFile(filePath?: string): Promise<SubtitleSegmentDTO[] | null> {
    let targetPath = filePath;
    if (!targetPath) {
      const picked = dialog.showOpenDialogSync({
        properties: ['openFile'],
        filters: [{ name: 'Altyazı Dosyaları', extensions: ['srt'] }]
      })?.[0];
      if (!picked) return null;
      targetPath = picked;
    }

    const raw = fs.readFileSync(targetPath, 'utf-8');
    return this.parseSrt(raw);
  }

  private async extractPitchFrames(filePath: string, signal?: AbortSignal): Promise<number[]> {
    // Stream mono 8kHz PCM band-limited to human vocal fundamental range (75-400Hz)
    // and compute normalized autocorrelation F0 every 50ms (400 samples)
    const sampleRate = 8000;
    const frameSize = 400; // 50ms
    const minLag = 22; // ~363 Hz
    const maxLag = 95; // ~84 Hz
    const pitchFrames: number[] = [];

    await new Promise<void>((resolve) => {
      const child = spawn(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          filePath,
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(sampleRate),
          '-af',
          'highpass=f=75,lowpass=f=400',
          '-f',
          's16le',
          'pipe:1'
        ],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );

      const onAbort = () => {
        if (!child.killed) child.kill('SIGTERM');
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const frameBuf = new Float32Array(frameSize);
      let framePos = 0;
      let leftover: Buffer | null = null;

      const processFrame = () => {
        let energy = 0;
        for (let i = 0; i < frameSize; i++) {
          energy += frameBuf[i] * frameBuf[i];
        }
        const rms = Math.sqrt(energy / frameSize);
        if (rms < 0.015) {
          pitchFrames.push(0);
          return;
        }

        let bestLag = 0;
        let bestCorr = 0;
        for (let lag = minLag; lag <= maxLag; lag++) {
          let sum = 0;
          let e1 = 0;
          let e2 = 0;
          const len = frameSize - lag;
          for (let i = 0; i < len; i++) {
            const a = frameBuf[i];
            const b = frameBuf[i + lag];
            sum += a * b;
            e1 += a * a;
            e2 += b * b;
          }
          const denom = Math.sqrt(e1 * e2);
          if (denom > 0) {
            const corr = sum / denom;
            if (corr > bestCorr) {
              bestCorr = corr;
              bestLag = lag;
            }
          }
        }

        if (bestCorr >= 0.56 && bestLag > 0) {
          pitchFrames.push(Math.round(sampleRate / bestLag));
        } else {
          pitchFrames.push(0);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const buf = leftover ? Buffer.concat([leftover, chunk]) : chunk;
        const evenLen = buf.length - (buf.length % 2);
        leftover = evenLen < buf.length ? buf.subarray(evenLen) : null;

        for (let i = 0; i < evenLen; i += 2) {
          frameBuf[framePos++] = buf.readInt16LE(i) / 32768;
          if (framePos >= frameSize) {
            processFrame();
            framePos = 0;
          }
        }
      });

      child.on('error', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
      child.on('close', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });

    return pitchFrames;
  }

  private estimateSegmentPitch(
    pitchFrames: number[],
    startSec: number,
    endSec: number
  ): { pitchHz?: number; audioGenderHint: 'female' | 'male' | 'uncertain' } {
    if (pitchFrames.length === 0) return { audioGenderHint: 'uncertain' };
    const frameDur = 0.05; // 50ms per frame
    const sIdx = Math.max(0, Math.floor(startSec / frameDur));
    const eIdx = Math.min(pitchFrames.length - 1, Math.ceil(endSec / frameDur));

    const voiced: number[] = [];
    for (let i = sIdx; i <= eIdx; i++) {
      if (pitchFrames[i] > 0) voiced.push(pitchFrames[i]);
    }

    if (voiced.length < 3) {
      return { audioGenderHint: 'uncertain' };
    }

    voiced.sort((a, b) => a - b);
    const median = voiced[Math.floor(voiced.length / 2)];
    return { pitchHz: median, audioGenderHint: 'uncertain' };
  }

  private getSpeakerModelsDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_speaker_models');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getVoiceprintsPath(seriesId?: string, projectId?: string): string {
    const root = this.getVideosRoot();
    if (seriesId && seriesId.trim()) {
      const safeSeries = seriesId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const dir = path.join(root, '.dubai-work', '_series_brain', safeSeries);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, 'voiceprints.json');
    }
    if (projectId && projectId.trim()) {
      const safeProj = projectId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const dir = path.join(root, '.dubai-work', 'projects', safeProj);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, 'voiceprints.json');
    }
    return path.join(root, 'voiceprints.json');
  }

  private getVoiceVectorsCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_vectors');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getVoiceVectorCachePath(
    sourceFilePath: string,
    segments: Array<{ id: string; start: number; end: number }>,
    distanceThreshold = 0.5,
    audioSource: 'uvr-vocal' | 'original' = 'uvr-vocal'
  ): string | null {
    try {
      const stat = fs.statSync(sourceFilePath);
      const segSig = segments
        .map((s) => `${s.id}:${Math.round(s.start * 10)}-${Math.round(s.end * 10)}`)
        .join('|');
      const threshKey = Math.round(distanceThreshold * 100);
      const srcTag = audioSource === 'original' ? ':orig' : '';
      const key = crypto
        .createHash('md5')
        .update(`v6:${threshKey}${srcTag}:${sourceFilePath}:${stat.size}:${stat.mtimeMs}:${segSig}`)
        .digest('hex')
        .slice(0, 16);
      return path.join(this.getVoiceVectorsCacheDir(), `vec_${key}.json`);
    } catch {
      return null;
    }
  }

  private buildVoiceVectorMapFromDiarization(
    diarization: NonNullable<Awaited<ReturnType<DubbingService['runSpeakerEmbeddingDiarization']>>>,
    totalSegments: number,
    cached: boolean
  ): VoiceVectorMapResult {
    const points: VoiceVectorPoint[] = [];
    for (const [segmentId, info] of Object.entries(diarization.segments)) {
      if (
        info.clusterId &&
        typeof info.x === 'number' &&
        typeof info.y === 'number' &&
        Number.isFinite(info.x) &&
        Number.isFinite(info.y)
      ) {
        points.push({
          segmentId,
          clusterId: info.clusterId,
          x: info.x,
          y: info.y,
          pitchHz: info.pitchHz,
          genderHint: info.genderHint,
          centroidSim: typeof info.centroidSim === 'number' ? info.centroidSim : 1,
          nearest: Array.isArray(info.nearest) ? info.nearest : [],
          matchedSpeaker: info.matchedSpeaker
        });
      }
    }

    const clusters: VoiceVectorCluster[] = diarization.clusters
      .filter((c) => typeof c.x === 'number' && typeof c.y === 'number')
      .map((c) => ({
        clusterId: c.clusterId,
        count: c.count,
        x: c.x!,
        y: c.y!,
        medianPitchHz: c.medianPitchHz,
        genderHint: c.genderHint,
        similarities: c.similarities || {},
        matchedSpeaker: c.matchedSpeaker,
        matchedVoice: c.matchedVoice,
        matchScore: c.matchScore,
        centroid: c.centroid
      }));

    return {
      points,
      clusters,
      totalSegments,
      embeddedSegments: points.length,
      cached
    };
  }

  async calibrateVoiceProfiles(force = false): Promise<VoiceCatalogStatus> {
    const controller = this.beginJob();
    this.gptService.setActiveUsageContext({ ttsOpOverride: 'calibrate' });
    try {
      return await this.voiceCalibrationService.calibrateActiveProvider({
        force,
        signal: controller.signal,
        onProgress: (message, percent) => {
          this.emitProgress('calibrate', message, percent);
        }
      });
    } finally {
      this.gptService.setActiveUsageContext({});
      this.endJob(controller);
    }
  }

  autoMatchClusterVoices(clusters: ClusterMatchInput[]): ClusterMatchResult {
    return this.voiceCalibrationService.matchClustersToVoices(clusters);
  }

  async extractVoiceVectors(req: VoiceVectorRequest): Promise<VoiceVectorMapResult> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('Ses vektörü çıkarmak için yerel video dosyası bulunamadı.');
    }
    const valid = (req.segments || []).filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
    if (valid.length === 0) {
      return {
        points: [],
        clusters: [],
        totalSegments: 0,
        embeddedSegments: 0,
        cached: false
      };
    }

    const studio = ConfigService.getStudioSettings();
    if (studio.speaker.camMode === 'off') {
      return {
        points: [],
        clusters: [],
        totalSegments: valid.length,
        embeddedSegments: 0,
        cached: false
      };
    }

    const distanceThreshold =
      typeof req.distanceThreshold === 'number' && Number.isFinite(req.distanceThreshold)
        ? Math.max(0.25, Math.min(0.75, req.distanceThreshold))
        : studio.speaker.distanceThreshold;

    const audioSource = studio.speaker.audioSource;
    const cachePath = this.getVoiceVectorCachePath(
      req.sourceFilePath,
      valid,
      distanceThreshold,
      audioSource
    );
    if (!req.forceRefresh && cachePath && fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as VoiceVectorMapResult;
        if (parsed && Array.isArray(parsed.points) && Array.isArray(parsed.clusters)) {
          return { ...parsed, cached: true };
        }
      } catch {
        // cache corrupted, regenerate
      }
    }

    const controller = this.beginJob();
    const { signal } = controller;
    try {
      const uvrVocalPath =
        audioSource === 'uvr-vocal' && req.projectId
          ? this.findCachedUvrVocalPath(req.projectId)
          : null;
      const diarizationAudioPath =
        uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
      this.emitProgress(
        'vectors',
        uvrVocalPath
          ? 'UVR vokal kanalından CAM++ ses vektörleri çıkarılıyor...'
          : 'CAM++ ses vektörleri çıkarılıyor ve 2D uzaya yansıtılıyor...',
        15
      );
      const diarization = await this.runSpeakerEmbeddingDiarization(
        diarizationAudioPath,
        valid,
        signal,
        distanceThreshold,
        req.seriesId,
        req.projectId
      );
      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      if (!diarization) {
        throw new Error(
          'Ses vektörleri çıkarılamadı. Python ortamında onnxruntime, librosa ve scikit-learn kurulu olmalıdır.'
        );
      }
      const result = this.buildVoiceVectorMapFromDiarization(diarization, valid.length, false);
      if (cachePath) {
        try {
          fs.writeFileSync(cachePath, JSON.stringify(result), 'utf-8');
        } catch {
          // ignore cache write error
        }
      }
      this.emitProgress('vectors', `${result.embeddedSegments} replik ses vektörü haritalandı.`, 100);
      return result;
    } finally {
      this.endJob(controller);
    }
  }

  private async runSpeakerEmbeddingDiarization(
    audioPath: string,
    segments: Array<{ id: string; start: number; end: number }>,
    signal?: AbortSignal,
    distanceThreshold = 0.5,
    seriesId?: string,
    projectId?: string
  ): Promise<{
    segments: Record<
      string,
      {
        clusterId: string | null;
        pitchHz: number | null;
        genderHint: 'female' | 'male' | 'uncertain';
        matchedSpeaker: string | null;
        matchedVoice: string | null;
        x?: number;
        y?: number;
        centroidSim?: number;
        nearest?: Array<{ id: string; sim: number }>;
      }
    >;
    clusters: Array<{
      clusterId: string;
      count: number;
      medianPitchHz: number | null;
      genderHint: 'female' | 'male' | 'uncertain';
      centroid: number[];
      x?: number;
      y?: number;
      similarities?: Record<string, number>;
      matchedSpeaker: string | null;
      matchedVoice: string | null;
      matchedGender: 'female' | 'male' | null;
      matchScore: number | null;
    }>;
  } | null> {
    const modelsDir = this.getSpeakerModelsDir();
    const scriptPath = path.join(modelsDir, 'speaker_embed.py');
    const modelPath = path.join(modelsDir, 'voxceleb_CAM++.onnx');
    const voiceprintsPath = this.getVoiceprintsPath(seriesId, projectId);
    fs.writeFileSync(scriptPath, SPEAKER_EMBED_PY, 'utf-8');

    const runWithPython = (pyCmd: string) =>
      new Promise<string | null>((resolve) => {
        const child = spawn(pyCmd, [scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
        this.activeChildProcess = child;

        const onAbort = () => {
          if (!child.killed) child.kill('SIGTERM');
          resolve(null);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        let stdout = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8');
        });
        child.on('error', () => {
          signal?.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          resolve(null);
        });
        child.on('close', (code) => {
          signal?.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          resolve(code === 0 && stdout.trim() ? stdout.trim() : null);
        });

        try {
          child.stdin.write(
            JSON.stringify({
              audioPath,
              modelPath,
              voiceprintsPath,
              distanceThreshold,
              segments: segments.map((s) => ({ id: s.id, start: s.start, end: s.end }))
            })
          );
          child.stdin.end();
        } catch {
          resolve(null);
        }
      });

    const raw = (await runWithPython('py')) || (await runWithPython('python'));
    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as {
        segments?: Record<
          string,
          {
            clusterId: string | null;
            pitchHz: number | null;
            genderHint: 'female' | 'male' | 'uncertain';
            matchedSpeaker: string | null;
            matchedVoice: string | null;
            x?: number;
            y?: number;
            centroidSim?: number;
            nearest?: Array<{ id: string; sim: number }>;
          }
        >;
        clusters?: Array<{
          clusterId: string;
          count: number;
          medianPitchHz: number | null;
          genderHint: 'female' | 'male' | 'uncertain';
          centroid: number[];
          x?: number;
          y?: number;
          similarities?: Record<string, number>;
          matchedSpeaker: string | null;
          matchedVoice: string | null;
          matchedGender: 'female' | 'male' | null;
          matchScore: number | null;
        }>;
      };
      if (parsed && parsed.segments && Array.isArray(parsed.clusters)) {
        return { segments: parsed.segments, clusters: parsed.clusters };
      }
      return null;
    } catch {
      return null;
    }
  }

  private saveClusterVoiceprints(
    clusters: Array<{ clusterId: string; count: number; centroid: number[] }>,
    clusterIdentity: Map<string, { name: string; voice: string; gender: 'female' | 'male' }>,
    seriesId?: string,
    projectId?: string
  ): void {
    try {
      const vpPath = this.getVoiceprintsPath(seriesId, projectId);
      let existing: Array<{
        name: string;
        voice: string;
        gender: 'female' | 'male';
        embedding: number[];
        samples: number;
      }> = [];
      if (fs.existsSync(vpPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(vpPath, 'utf-8'));
          if (Array.isArray(parsed)) existing = parsed;
        } catch {
          existing = [];
        }
      }

      const byName = new Map(existing.map((v) => [v.name.toLowerCase(), v]));
      for (const c of clusters) {
        if (!c.centroid?.length || c.count < 2) continue;
        const id = clusterIdentity.get(c.clusterId);
        if (
          !id ||
          !id.name ||
          /^(konuşmacı|konusmaci|erkek|kadın|kadin|çocuk(\s+erkek|\s+kız)?|cocuk(\s+erkek|\s+kiz)?|kız(\s+çocuk)?|kiz(\s+cocuk)?|speaker|man|woman|boy|girl)\s*\d*$/i.test(
            id.name.trim()
          )
        ) {
          continue;
        }

        const key = id.name.toLowerCase();
        const prev = byName.get(key);
        if (prev && prev.embedding.length === c.centroid.length) {
          // Weighted moving average of normalized embeddings
          const total = prev.samples + c.count;
          const blended = prev.embedding.map(
            (v, idx) => (v * prev.samples + c.centroid[idx] * c.count) / total
          );
          const norm = Math.sqrt(blended.reduce((acc, x) => acc + x * x, 0)) || 1;
          prev.embedding = blended.map((x) => Math.round((x / norm) * 100000) / 100000);
          prev.samples = Math.min(total, 500);
          prev.voice = id.voice;
          prev.gender = id.gender;
        } else {
          byName.set(key, {
            name: id.name,
            voice: id.voice,
            gender: id.gender,
            embedding: c.centroid,
            samples: c.count
          });
        }
      }

      fs.writeFileSync(vpPath, JSON.stringify(Array.from(byName.values()), null, 2), 'utf-8');
    } catch {
      // Ignore voiceprint persistence errors
    }
  }

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    const valid = req.segments.filter((s) => s.text.trim().length > 0);
    if (valid.length === 0) {
      throw new Error('Analiz edilecek altyazı segmenti bulunamadı.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    this.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });
    const studio = ConfigService.getStudioSettings();
    const batchSize = studio.translation.analyzeBatchSize;
    const totalBatches = Math.ceil(valid.length / batchSize);
    const knownCharacters: CharacterProfile[] = [];
    const canonicalBySpeaker = new Map<string, CharacterProfile>();
    const allResults: AnalyzedLineResult[] = [];
    const femaleVoices = FEMALE_VOICE_SET;
    const maleVoices = MALE_VOICE_SET;
    const camMode = studio.speaker.camMode;
    const ragMode = studio.rag.contextMode;

    try {
      // 1. Neural 512-dim CAM++ voice embedding diarization + F0 pitch (falls back to F0-only if Python unavailable)
      let diarization: Awaited<ReturnType<DubbingService['runSpeakerEmbeddingDiarization']>> = null;
      let fallbackPitchFrames: number[] = [];

      if (camMode !== 'off' && req.sourceFilePath && fs.existsSync(req.sourceFilePath)) {
        const audioSource = studio.speaker.audioSource;
        const uvrVocalPath =
          audioSource === 'uvr-vocal' && req.projectId
            ? this.findCachedUvrVocalPath(req.projectId)
            : null;
        const diarizationAudioPath =
          uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
        this.emitProgress(
          'analyze',
          uvrVocalPath
            ? 'UVR vokal kanalından CAM++ ses parmak izi ile konuşmacılar kümeleniyor...'
            : 'Ses parmak izi (CAM++ Voice Embedding) ile konuşmacılar kümeleniyor...',
          4
        );
        diarization = await this.runSpeakerEmbeddingDiarization(
          diarizationAudioPath,
          valid,
          signal,
          studio.speaker.distanceThreshold,
          req.seriesId,
          req.projectId
        );
        if (diarization) {
          const vecCachePath = this.getVoiceVectorCachePath(
            req.sourceFilePath,
            valid,
            studio.speaker.distanceThreshold,
            audioSource
          );
          if (vecCachePath) {
            try {
              const vecMap = this.buildVoiceVectorMapFromDiarization(diarization, valid.length, false);
              fs.writeFileSync(vecCachePath, JSON.stringify(vecMap), 'utf-8');
            } catch {
              // ignore cache write error
            }
          }
        }

        if (!diarization && !signal.aborted) {
          this.emitProgress(
            'analyze',
            'Orijinal sesten konuşmacı ses tonu (kadın/erkek) analiz ediliyor...',
            6
          );
          fallbackPitchFrames = await this.extractPitchFrames(diarizationAudioPath, signal);
        }
      }

      // Seed knownCharacters with any clusters already recognized from saved cross-episode voiceprints
      if (diarization) {
        for (const c of diarization.clusters) {
          if (c.matchedSpeaker && c.matchedVoice) {
            const key = c.matchedSpeaker.toLowerCase();
            if (!canonicalBySpeaker.has(key)) {
              const prof: CharacterProfile = {
                name: c.matchedSpeaker,
                voice: c.matchedVoice,
                gender: c.matchedGender ?? (femaleVoices.has(c.matchedVoice) ? 'female' : 'male')
              };
              canonicalBySpeaker.set(key, prof);
              knownCharacters.push(prof);
            }
          }
        }
      }

      const enriched = valid.map((seg) => {
        const dSeg = diarization?.segments[seg.id];
        if (dSeg) {
          return {
            ...seg,
            pitchHz: dSeg.pitchHz ?? undefined,
            audioGenderHint: dSeg.genderHint,
            clusterId: dSeg.clusterId ?? undefined,
            matchedSpeaker: dSeg.matchedSpeaker ?? undefined
          };
        }
        const pitch = this.estimateSegmentPitch(fallbackPitchFrames, seg.start, seg.end);
        return {
          ...seg,
          pitchHz: pitch.pitchHz,
          audioGenderHint: pitch.audioGenderHint,
          clusterId: undefined,
          matchedSpeaker: undefined
        };
      });
      const enrichedById = new Map(enriched.map((e) => [e.id, e]));

      const rawSeriesCast =
        req.seriesId && this.seriesBrainService
          ? this.seriesBrainService.buildAnimeCastContext(req.seriesId)
          : [];

      // Resolve shared 2-layer Episode Context once per episode (Wiki Episode Blueprint + safe RAG Episode-Span fallback)
      let episodeContext: EpisodeSharedContext | null = null;
      let episodeContextFromCache = false;
      if (
        ragMode === 'auto' &&
        req.seriesId &&
        this.seriesBrainService &&
        req.episodeKey !== 'off'
      ) {
        const hadCached = req.projectId
          ? this.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
          : null;
        this.emitProgress('analyze', 'Bölüm Wiki & Light Novel bağlamı hazırlanıyor...', 8);
        episodeContext = await this.seriesBrainService
          .resolveEpisodeSharedContext({
            projectId: req.projectId || '_global',
            projectName: req.projectName,
            seriesId: req.seriesId,
            episodeKey: req.episodeKey,
            volumeTag: req.volumeTag,
            originalLines: valid.map((s) => this.cleanSubtitleText(s.originalText || s.text) || s.text),
            episodeTokenBudget: studio.rag.episodeTokenBudget
          })
          .catch(() => null);
        episodeContextFromCache = Boolean(
          hadCached && episodeContext && hadCached.fingerprint === episodeContext.fingerprint
        );
      }

      // Prioritize Wiki episode characters at top of seriesCast (without excluding other series characters)
      let seriesCast = rawSeriesCast;
      if (episodeContext && episodeContext.episodeCharacters.length > 0) {
        const epNames = new Set(episodeContext.episodeCharacters.map((c) => c.name.toLowerCase()));
        const prioritized = rawSeriesCast.filter(
          (c) => epNames.has(c.name.toLowerCase()) || (c.aliases || []).some((a) => epNames.has(a.toLowerCase()))
        );
        const rest = rawSeriesCast.filter((c) => !prioritized.includes(c));
        const existingLower = new Set(rawSeriesCast.map((c) => c.name.toLowerCase()));
        const extraEpChars = episodeContext.episodeCharacters
          .filter((c) => !existingLower.has(c.name.toLowerCase()))
          .map((c) => ({
            name: c.name,
            aliases: [] as string[],
            gender: (c.gender === 'female' || c.gender === 'male' ? c.gender : 'unknown') as
              | 'female'
              | 'male'
              | 'unknown',
            ageGroup: 'adult',
            ...(c.personality ? { personality: c.personality } : {})
          }));
        seriesCast = [...prioritized, ...extraEpChars, ...rest];
      }

      const preferredVoiceByChar = new Map<string, string>();
      for (const sc of seriesCast) {
        if (sc.preferredVoice) {
          preferredVoiceByChar.set(sc.name.toLowerCase(), sc.preferredVoice);
          for (const al of sc.aliases || []) {
            preferredVoiceByChar.set(al.toLowerCase(), sc.preferredVoice);
          }
        }
      }

      const clusterCountLabel = diarization?.clusters.length
        ? ` (${diarization.clusters.length} akustik ses kümesi)`
        : '';
      const ttsRefCap = await this.gptService.getActiveTtsReferenceCapability();
      const skipSpeakingStyle = Boolean(ttsRefCap.supportsAudioReference);

      for (let i = 0; i < totalBatches; i++) {
        await this.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const slice = enriched.slice(i * batchSize, (i + 1) * batchSize).map((s) => ({
          ...s,
          text: this.cleanSubtitleText(s.text) || s.text
        }));
        const pct = Math.round((i / totalBatches) * 82) + 10;
        this.emitProgress(
          'analyze',
          skipSpeakingStyle
            ? `Karakterler analiz ediliyor (Ref-Ses TTS: tonlama atlandı)${clusterCountLabel} (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, enriched.length)} / ${enriched.length})...`
            : `Karakterler & konuşma tonları analiz ediliyor${clusterCountLabel} (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, enriched.length)} / ${enriched.length})...`,
          pct
        );

        const useSharedEpisodeLn = Boolean(episodeContext && episodeContext.lnContextText);
        let ragCtx: { ragPassages?: Array<{ docTitle: string; text: string }> } | null = null;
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
          const ragResult =
            req.seriesId && this.seriesBrainService
              ? await this.seriesBrainService
                  .buildAnimeTranslationContextWithTrace(
                    req.seriesId,
                    slice.map((s) => s.originalText || s.text).join(' '),
                    knownCharacters.map((c) => c.name),
                    req.volumeTag
                  )
                  .catch(() => null)
              : null;
          ragCtx = ragResult?.context ?? null;
          ragTrace = ragResult?.ragTrace ?? {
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

        const previousLines = allResults.slice(-6).map((r) => ({
          speaker: r.speaker,
          text: this.cleanSubtitleText(enrichedById.get(r.id)?.text || '')
        }));

        const res = await this.runWithRateLimitRetry(
          () =>
            this.gptService.analyzeCharactersBatch(slice, knownCharacters, signal, seriesCast, {
              ragPassages: ragCtx?.ragPassages,
              previousLines,
              episodeContext: useSharedEpisodeLn ? episodeContext : null,
              ragTrace,
              skipSpeakingStyle,
              camMode
            }),
          'analyze',
          pct,
          signal
        );

        for (const c of res.characters) {
          const key = c.name.toLowerCase();
          if (!canonicalBySpeaker.has(key)) {
            canonicalBySpeaker.set(key, c);
            knownCharacters.push(c);
          }
        }

        const normalizedLines = res.lines.map((line) => {
          const key = line.speaker.toLowerCase();
          let voice = line.voice;

          const canonical = canonicalBySpeaker.get(key);
          if (canonical) {
            voice = canonical.voice;
          } else {
            const prof: CharacterProfile = {
              name: line.speaker,
              voice,
              gender: femaleVoices.has(voice) ? 'female' : 'male'
            };
            canonicalBySpeaker.set(key, prof);
            knownCharacters.push(prof);
          }

          return { ...line, voice };
        });

        allResults.push(...normalizedLines);
        this.emitAnalysisBatch(normalizedLines);
      }

      // 2. Harmonize every acoustic voice cluster so all lines in SPK_k share the exact same speaker & voice,
      // and save their voiceprints for automatic cross-episode recognition!
      if (diarization && diarization.clusters.length > 0 && camMode === 'full') {
        const votesByCluster = new Map<string, Map<string, { name: string; voice: string; count: number }>>();
        for (const line of allResults) {
          const cid = enrichedById.get(line.id)?.clusterId;
          if (!cid) continue;
          const map = votesByCluster.get(cid) ?? new Map();
          const key = line.speaker.toLowerCase();
          const cur = map.get(key) ?? { name: line.speaker, voice: line.voice, count: 0 };
          cur.count++;
          map.set(key, cur);
          votesByCluster.set(cid, map);
        }

        const dotCosine = (a: number[], b: number[]): number => {
          if (!a?.length || a.length !== b?.length) return 0;
          let dot = 0;
          let na = 0;
          let nb = 0;
          for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            na += a[i] * a[i];
            nb += b[i] * b[i];
          }
          const denom = Math.sqrt(na) * Math.sqrt(nb);
          return denom > 1e-8 ? dot / denom : 0;
        };

        const usedSpeakerNames = new Set<string>();
        const claimedBySpeaker = new Map<
          string,
          Array<{ clusterId: string; centroid: number[]; voice: string; gender: 'female' | 'male' }>
        >();

        const isGenericSpeakerLabel = (name: string): boolean => {
          const clean = (name || '').trim().toLowerCase();
          return /^(erkek|kad[ıi]n|çocuk|cocuk|k[ıi]z|o[ğg]lan|adam|gen[çc]|konu[şs]mac[ıi]|k[öo]yl[üu]|muhaf[ıi]z|asker|hizmet[çc]i|[öo][ğg]renci|soylu|fig[üu]ran|speaker|man|woman|boy|girl|child|guard|soldier|villager|noble|extra)(\s+\d+)?$/i.test(
            clean
          );
        };

        const allocateUniqueName = (baseName: string): string => {
          const stripped = baseName.replace(/\s+\d+$/, '').trim() || baseName;
          let n = 2;
          while (usedSpeakerNames.has(`${stripped} ${n}`.toLowerCase())) {
            n++;
          }
          return `${stripped} ${n}`;
        };

        const clusterIdentity = new Map<string, { name: string; voice: string; gender: 'female' | 'male' }>();
        // Process clusters from largest (SPK_1) to smallest so lead characters keep the primary name/voice
        const sortedClusters = [...diarization.clusters].sort((a, b) => b.count - a.count);

        for (const cluster of sortedClusters) {
          const votes = votesByCluster.get(cluster.clusterId);
          if (!votes || votes.size === 0) continue;
          const winner = Array.from(votes.values()).sort((a, b) => b.count - a.count)[0];
          let finalName = winner.name.trim();
          const finalVoice = winner.voice;
          const gender: 'female' | 'male' = femaleVoices.has(finalVoice.toLowerCase()) ? 'female' : 'male';

          // Acoustic Collision Guard (DUB-02):
          // Only force-split generic labels (e.g. "Erkek 1", "Kadın 1") when centroid sim < 0.72.
          // Named canonical characters (e.g. "Child Rudeus", "Eris Greyrat") can naturally split across
          // calm vs shouting/emotional acoustic clusters — keep them merged unless opposite gender + very distant (< 0.45).
          const existingClaims = claimedBySpeaker.get(finalName.toLowerCase());
          if (cluster.count >= 3 && existingClaims && existingClaims.length > 0 && cluster.centroid?.length) {
            const maxSimToClaimed = existingClaims.reduce(
              (best, claim) => Math.max(best, dotCosine(cluster.centroid, claim.centroid)),
              -1
            );
            const isGeneric = isGenericSpeakerLabel(finalName);
            const oppositeGenderMismatch =
              existingClaims.every((c) => c.gender !== gender) && maxSimToClaimed < 0.45;
            if (
              ((isGeneric || studio.speaker.namedCollisionGuard) && maxSimToClaimed < 0.72) ||
              oppositeGenderMismatch
            ) {
              finalName = allocateUniqueName(finalName);
            }
          }

          usedSpeakerNames.add(finalName.toLowerCase());
          const claimList = claimedBySpeaker.get(finalName.toLowerCase()) ?? [];
          claimList.push({
            clusterId: cluster.clusterId,
            centroid: cluster.centroid || [],
            voice: finalVoice,
            gender
          });
          claimedBySpeaker.set(finalName.toLowerCase(), claimList);

          clusterIdentity.set(cluster.clusterId, {
            name: finalName,
            voice: finalVoice,
            gender
          });
        }

        // Automatically calibrate (if missing) & match all clusters to the acoustically closest unique TTS voices
        // using multi-emotion calibrated 512D CAM++ profiles + pitch-envelope matching (Hungarian 1-to-1).
        // Skip entirely when the active TTS model uses stateless reference-audio cloning (Fish Audio, Qwen Next, etc.).
        const usesAudioReferenceCloning =
          ttsRefCap.supportsAudioReference && ttsRefCap.maxAudioReferences > 0;

        if (!usesAudioReferenceCloning) {
          const clustersToMatch: ClusterMatchInput[] = [];
          for (const cluster of sortedClusters) {
            const id = clusterIdentity.get(cluster.clusterId);
            if (!id) continue;
            // Preserve explicit Series Bible preferredVoice if configured for this canonical character
            const seriesPrefVoice = preferredVoiceByChar.get(id.name.toLowerCase());
            if (seriesPrefVoice) {
              id.voice = seriesPrefVoice;
              continue;
            }
            // Preserve cross-episode voiceprint voice if already matched from previous episode
            if (cluster.matchedSpeaker && cluster.matchedVoice) continue;
            clustersToMatch.push({
              clusterId: cluster.clusterId,
              centroid: cluster.centroid || [],
              pitchHz: cluster.medianPitchHz ?? undefined,
              count: cluster.count,
              gender: id.gender
            });
          }

          if (clustersToMatch.length > 0) {
            const catalogStatus = this.voiceCalibrationService.getCatalogStatus();
            if (
              catalogStatus.totalVoices > 0 &&
              catalogStatus.calibratedCount < catalogStatus.totalVoices
            ) {
              this.emitProgress(
                'analyze',
                `${catalogStatus.providerGroup.toUpperCase()} sesleri 4 duygu ile kalibre ediliyor...`,
                92
              );
              try {
                this.gptService.setActiveUsageContext({
                  projectId: req.projectId,
                  projectName: req.projectName,
                  ttsOpOverride: 'calibrate'
                });
                await this.voiceCalibrationService.calibrateActiveProvider({
                  force: false,
                  signal,
                  onProgress: (message, percent) => {
                    this.emitProgress(
                      'analyze',
                      message,
                      Math.min(97, 92 + Math.round((percent / 100) * 5))
                    );
                  }
                });
              } catch (err) {
                if (signal.aborted) throw err;
                console.warn('[DubAI] Auto 4-emotion voice calibration skipped:', err);
              } finally {
                this.gptService.setActiveUsageContext({
                  projectId: req.projectId,
                  projectName: req.projectName
                });
              }
            }

            const matchResult = this.voiceCalibrationService.matchClustersToVoices(clustersToMatch);
            for (const [cid, matched] of Object.entries(matchResult.assignments)) {
              const existing = clusterIdentity.get(cid);
              if (existing && matched?.voice) {
                existing.voice = matched.voice;
              }
            }
          }
        }

        const harmonizedBase: AnalyzedLineResult[] = allResults.map((line) => {
          const cid = enrichedById.get(line.id)?.clusterId;
          const id = cid ? clusterIdentity.get(cid) : undefined;
          if (!id) return line;
          return { ...line, speaker: id.name, voice: id.voice };
        });
        const harmonized = this.assignOverlapVolumes(harmonizedBase, valid);

        this.saveClusterVoiceprints(
          diarization.clusters,
          clusterIdentity,
          req.seriesId,
          req.projectId
        );
        this.emitAnalysisBatch(harmonized);

        const uniqueSpeakers = new Set(harmonized.map((h) => h.speaker)).size;
        this.emitProgress(
          'analyze',
          `${uniqueSpeakers} karakter (${diarization.clusters.length} ses kümesi) ve ${harmonized.length} satır tonu belirlendi.`,
          100
        );
        return harmonized;
      }

      const withOverlapVol = this.assignOverlapVolumes(allResults, valid);
      this.emitAnalysisBatch(withOverlapVol);
      this.emitProgress(
        'analyze',
        `${knownCharacters.length} karakter ve ${withOverlapVol.length} satır tonu belirlendi.`,
        100
      );
      return withOverlapVol;
    } finally {
      this.endJob(controller);
    }
  }

  private assignOverlapVolumes(
    lines: AnalyzedLineResult[],
    segments: Array<{ id: string; start: number; end: number }>
  ): AnalyzedLineResult[] {
    const { autoDuckOverlap, overlapDuckLevel } = ConfigService.getStudioSettings().speaker;
    if (!autoDuckOverlap) {
      return lines.map((l) => ({ ...l, volume: 1.0 }));
    }

    const segById = new Map(segments.map((s) => [s.id, s]));
    const speakerCounts = new Map<string, number>();
    for (const l of lines) {
      const k = (l.speaker || '').trim().toLowerCase();
      if (k) speakerCounts.set(k, (speakerCounts.get(k) || 0) + 1);
    }

    const sorted = [...lines]
      .filter((l) => segById.has(l.id))
      .sort((a, b) => {
        const sa = segById.get(a.id)!;
        const sb = segById.get(b.id)!;
        return sa.start - sb.start || sa.end - sb.end;
      });

    const duckedIds = new Set<string>();
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      const sa = segById.get(a.id)!;
      const durA = Math.max(0.1, sa.end - sa.start);
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j];
        const sb = segById.get(b.id)!;
        if (sb.start >= sa.end - 0.15) break;
        const overlap = Math.min(sa.end, sb.end) - sb.start;
        if (overlap < 0.25) continue;

        const durB = Math.max(0.1, sb.end - sb.start);
        const spA = (a.speaker || '').trim().toLowerCase();
        const spB = (b.speaker || '').trim().toLowerCase();
        const cntA = speakerCounts.get(spA) || 1;
        const cntB = speakerCounts.get(spB) || 1;

        if (cntA > cntB) {
          duckedIds.add(b.id);
        } else if (cntB > cntA) {
          duckedIds.add(a.id);
        } else if (durB <= durA) {
          duckedIds.add(b.id);
        } else {
          duckedIds.add(a.id);
        }
      }
    }

    return lines.map((l) => ({
      ...l,
      volume: duckedIds.has(l.id) ? overlapDuckLevel : 1.0
    }));
  }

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
      const { cacheSalt } = this.gptService.getActiveTtsSignature();
      const cacheDir = this.getSharedTtsCacheDir();
      const indexPath = path.join(cacheDir, 'text_index.json');
      let textIndex: Record<string, string> = {};
      try {
        if (fs.existsSync(indexPath)) {
          textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
        }
      } catch {
        textIndex = {};
      }

      const refCap = await this.gptService.getActiveTtsReferenceCapability();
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
      req.mode === 'translate'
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
        ? Boolean((await this.gptService.getActiveTtsReferenceCapability()).supportsAudioReference)
        : false;
    const baseSystemTokens = req.mode === 'translate' ? 750 : analyzeSkipStyle ? 750 : 850;
    const ragMode = studio.rag.contextMode;
    const cachedEpisodeCtx =
      ragMode === 'auto' && req.hasSeriesContext && req.episodeKey !== 'off' && this.seriesBrainService
        ? this.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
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
        priceDetail = `$${catalogHit.promptPricePerM.toFixed(2)} / $${catalogHit.completionPricePerM.toFixed(2)} / 1M tok (canlı)`;
      } else {
        const observed = usageLedger.getObservedOpCostPerUnit(model, req.mode);
        if (observed) {
          estimatedCostUsd = observed.avgCostPerUnit * billableSegments;
          priceSource = 'ledger';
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
      remainingCreditsUsd,
      insufficientCredits,
      isReasoningRisk,
      warning
    };
  }

  async shortenClippedSegments(req: ShortenClippedRequest): Promise<TranslatedSegmentDTO[]> {
    const valid = req.segments.filter((s) => (s.translatedText || '').trim().length > 0);
    if (valid.length === 0) return [];

    const controller = this.beginJob();
    const { signal } = controller;
    this.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });

    const results: TranslatedSegmentDTO[] = [];
    const batchSize = 40;
    try {
      for (let i = 0; i < valid.length; i += batchSize) {
        await this.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }
        const slice = valid.slice(i, i + batchSize);
        const pct = Math.min(95, Math.round((i / valid.length) * 90) + 5);
        this.emitProgress(
          'translate',
          `Kesilen replikler AI ile kısaltılıyor (${i + 1}–${Math.min(i + slice.length, valid.length)} / ${valid.length})...`,
          pct
        );

        const maxTtsSpeed = ConfigService.getStudioSettings().dubbing.maxTtsSpeed;
        const items = slice.map((s) => {
          const dur = Math.max(0.5, s.end - s.start);
          const trimmedSec = Math.max(0.1, Number(s.trimmedSec || 0.35));
          const tempo = Math.max(1, Number(s.tempo || maxTtsSpeed));
          const curLen = s.translatedText.trim().length;
          // Reduce proportional to overflow + 15% breathing room
          const keepRatio = Math.max(0.45, Math.min(0.82, dur / (dur + trimmedSec * tempo) * 0.92));
          const targetMaxChars = Math.max(8, Math.round(curLen * keepRatio));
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

        const map = await this.runWithRateLimitRetry(
          () => this.gptService.shortenClippedBatch(items, req.targetLang, signal),
          'translate',
          pct,
          signal
        );

        const batchOut: TranslatedSegmentDTO[] = [];
        for (const seg of slice) {
          const nextText = (map[seg.id] || '').trim();
          if (nextText) {
            const dto = { id: seg.id, translatedText: nextText };
            results.push(dto);
            batchOut.push(dto);
          }
        }
        if (batchOut.length > 0) {
          this.emitTranslationBatch(batchOut);
        }
      }
      this.emitProgress('translate', `${results.length} kesilen replik kısaltıldı.`, 100);
      return results;
    } finally {
      this.endJob(controller);
    }
  }

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    const validSegments = req.segments.filter((s) => s.originalText.trim().length > 0);
    if (validSegments.length === 0) {
      throw new Error('Çevrilecek altyazı segmenti bulunamadı.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    this.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });

    // Load cached UVR vocal (if available) or original audio waveform to measure real spoken duration (stripping SRT reader-padding)
    let origPeaks: number[] = [];
    let speechThreshold = 0.12;
    let totalDuration = validSegments.reduce((acc, s) => Math.max(acc, s.end), 0);
    const uvrVocalPath = req.projectId ? this.findCachedUvrVocalPath(req.projectId) : null;
    const waveSourcePath =
      uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
    if (waveSourcePath && fs.existsSync(waveSourcePath)) {
      this.emitProgress(
        'translate',
        uvrVocalPath
          ? 'UVR vokal dalgasına göre gerçek konuşma süreleri ölçülüyor...'
          : 'Ses dalgasına göre gerçek konuşma süreleri ölçülüyor...',
        3
      );
      try {
        const probedDur = await this.probeAudioDuration(waveSourcePath);
        if (probedDur > 0) totalDuration = Math.max(totalDuration, probedDur);
        const peaks = await this.extractWaveform(waveSourcePath, 24000, totalDuration);
        origPeaks = peaks;
        if (origPeaks.length > 0) {
          speechThreshold = this.computeSpeechThreshold(origPeaks);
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
    for (const seg of validSegments) {
      if (isNonVerbalVocalization(seg.originalText)) {
        const dto: TranslatedSegmentDTO = { id: seg.id, translatedText: KEEP_ORIGINAL_MARKER };
        translated.push(dto);
        translatedById.set(seg.id, KEEP_ORIGINAL_MARKER);
        preSkipped.push(dto);
      }
    }
    if (preSkipped.length > 0) {
      this.emitTranslationBatch(preSkipped);
    }

    // Resolve shared 2-layer Episode Context once per episode (reuses cache if already built in analyzeCharacters)
    let episodeContext: EpisodeSharedContext | null = null;
    let episodeContextFromCache = false;
    if (
      ragMode === 'auto' &&
      req.seriesId &&
      this.seriesBrainService &&
      req.episodeKey !== 'off'
    ) {
      const hadCached = req.projectId
        ? this.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
        : null;
      this.emitProgress('translate', 'Bölüm Wiki & Light Novel bağlamı hazırlanıyor...', 4);
      episodeContext = await this.seriesBrainService
        .resolveEpisodeSharedContext({
          projectId: req.projectId || '_global',
          projectName: req.projectName,
          seriesId: req.seriesId,
          episodeKey: req.episodeKey,
          volumeTag: req.volumeTag,
          originalLines: validSegments.map(
            (s) => this.cleanSubtitleText(s.originalText) || s.originalText
          ),
          episodeTokenBudget: studio.rag.episodeTokenBudget
        })
        .catch(() => null);
      episodeContextFromCache = Boolean(
        hadCached && episodeContext && hadCached.fingerprint === episodeContext.fingerprint
      );
    }

    try {
      let cursor = 0;
      while (cursor < validSegments.length) {
        await this.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        // Skip any lines already translated
        while (cursor < validSegments.length && translatedById.has(validSegments[cursor].id)) {
          cursor++;
        }
        if (cursor >= validSegments.length) break;

        const startIdx = cursor;
        const endIdx = Math.min(startIdx + batchSize, validSegments.length);
        const slice = validSegments.slice(startIdx, endIdx).filter((s) => !translatedById.has(s.id));
        if (slice.length === 0) {
          cursor = endIdx;
          continue;
        }

        const doneCount = translatedById.size;
        const pct = Math.min(95, Math.round((doneCount / validSegments.length) * 90) + 5);
        this.emitProgress(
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

        const useSharedEpisodeLn = Boolean(episodeContext && episodeContext.lnContextText);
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
            req.seriesId && this.seriesBrainService
              ? await this.seriesBrainService.buildAnimeTranslationContextWithTrace(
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

        const map = await this.runWithRateLimitRetry(
          () =>
            this.gptService.translateBatch(
              slice.map((s) => {
                const segPos = validSegments.indexOf(s);
                const nextSeg = segPos >= 0 ? validSegments[segPos + 1] : undefined;
                const gapAfterSec = nextSeg ? Math.max(0, nextSeg.start - s.end) : undefined;
                const spokenDurationSec = this.measureActiveSpeechDuration(
                  origPeaks,
                  totalDuration,
                  s.start,
                  s.end,
                  speechThreshold
                );
                return {
                  id: s.id,
                  text: this.cleanSubtitleText(s.originalText) || s.originalText,
                  start: s.start,
                  end: s.end,
                  spokenDurationSec,
                  speaker: s.speaker,
                  speakingStyle: s.speakingStyle,
                  gapAfterSec
                };
              }),
              req.sourceLang,
              req.targetLang,
              signal,
              {
                previous,
                next,
                seriesContext,
                episodeContext: useSharedEpisodeLn ? episodeContext : null,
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
          this.emitTranslationBatch(batchResult);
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
              this.emitTranslationBatch([dto]);
            }
          }
          // Cursor stays at the first still-untranslated segment in the next loop iteration
        }
      }

      this.emitProgress('translate', 'Çeviri tamamlandı.', 100);
      return translated;
    } finally {
      this.endJob(controller);
    }
  }

  private buildRefCacheSalt(speakerKey: string, refPaths: string[], forceInstructions = false): string {
    if (!refPaths || refPaths.length === 0) return '';
    const dub = ConfigService.getStudioSettings().dubbing;
    const flags: string[] = [];
    if (dub.ttsRefSource !== 'uvr-vocal') flags.push(`src=${dub.ttsRefSource}`);
    if (dub.ttsRefClipCount !== 3) flags.push(`cnt=${dub.ttsRefClipCount}`);
    if (!dub.normalizeRefLufs) flags.push('raw');
    if (!dub.sendRefTranscriptText) flags.push('notxt');
    if (!dub.sendInstructionsWithRef) {
      flags.push(forceInstructions ? 'forceinst' : 'noinst');
    }
    const flagSuffix = flags.length > 0 ? `|${flags.join(',')}` : '';
    const sig = crypto
      .createHash('md5')
      .update(`${refPaths.map((p) => path.basename(p)).join('|')}${flagSuffix}`)
      .digest('hex')
      .slice(0, 8);
    return `|ref:${speakerKey}:${sig}`;
  }

  private async probeAudioVolumeDb(
    audioPath: string
  ): Promise<{ meanDb: number; maxDb: number } | null> {
    try {
      const { stderr } = await execFilePromise(
        'ffmpeg',
        ['-hide_banner', '-i', audioPath, '-af', 'volumedetect', '-f', 'null', '-'],
        { maxBuffer: 4 * 1024 * 1024 }
      );
      const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
      const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
      if (!meanMatch || !maxMatch) return null;
      const meanDb = Number(meanMatch[1]);
      const maxDb = Number(maxMatch[1]);
      if (!Number.isFinite(meanDb) || !Number.isFinite(maxDb)) return null;
      return { meanDb, maxDb };
    } catch {
      return null;
    }
  }

  private async prepareSpeakerReferenceClips(
    projectId: string,
    sourceFilePath: string | undefined,
    segments: Array<{ start: number; end: number; speaker?: string; originalText?: string; translatedText: string }>,
    maxRefsPerSpeaker: number
  ): Promise<Map<string, string[]>> {
    type RefCandidateSeg = { start: number; end: number; speaker?: string; originalText?: string; translatedText: string };
    const result = new Map<string, string[]>();
    if (!sourceFilePath || !fs.existsSync(sourceFilePath) || maxRefsPerSpeaker <= 0) {
      return result;
    }

    const refsDir = this.getProjectSubDir(projectId, 'refs');
    const bySpeaker = new Map<string, RefCandidateSeg[]>();
    for (const seg of segments) {
      const dur = Math.max(0, (seg.end || 0) - (seg.start || 0));
      if (dur < 0.4 || isKeepOriginalText(seg.translatedText)) continue;
      const key = (seg.speaker || 'konuşmacı 1').trim().toLowerCase();
      const arr = bySpeaker.get(key) || [];
      arr.push(seg);
      bySpeaker.set(key, arr);
    }

    const dubSettings = ConfigService.getStudioSettings().dubbing;
    const MIN_VALID_REF_WAV_BYTES = 24_000; // >= ~0.5s of 24kHz 16-bit mono PCM
    const MIN_CLEAN_MEAN_DB = dubSettings.refMinVolumeDb;
    const MIN_CLEAN_MAX_DB = -16.0;
    const MIN_FALLBACK_MAX_DB = -30.0;
    const normalizeRefLufs = dubSettings.normalizeRefLufs;
    const normTag = normalizeRefLufs ? 'v2_norm' : 'v2_raw';

    for (const [speakerKey, segs] of bySpeaker.entries()) {
      // Score segments: prefer clean mid-length dialogue (3.0s - 8.5s) for best voice cloning quality
      const scored = segs
        .map((s) => {
          const dur = Math.max(0, s.end - s.start);
          const idealDist = Math.abs(dur - 5.5);
          const textLen = (s.originalText || s.translatedText || '').trim().length;
          const score = 10 - idealDist + Math.min(textLen / 40, 2);
          return { seg: s, dur, score };
        })
        .sort((a, b) => b.score - a.score);

      const speakerHash = crypto.createHash('md5').update(speakerKey).digest('hex').slice(0, 10);
      const clipPaths: string[] = [];
      const chosenStarts: number[] = [];
      let bestQuietFallback: { file: string; meanDb: number; maxDb: number } | null = null;

      // Inspect up to top 8 candidates so quiet/windy/silent clips (e.g. -34 dB / -51 dB) are skipped in favor of crisp dialogue
      const maxAttempts = Math.min(scored.length, Math.max(maxRefsPerSpeaker * 4, 8));
      for (let attempt = 0; attempt < maxAttempts && clipPaths.length < maxRefsPerSpeaker; attempt++) {
        const { seg, dur } = scored[attempt];
        if (chosenStarts.length > 0 && chosenStarts.some((st) => Math.abs(st - seg.start) < 5)) {
          continue;
        }

        const clipDuration = Math.min(9.0, Math.max(1.2, dur));
        const clipHash = crypto
          .createHash('md5')
          .update(`${normTag}|${sourceFilePath}|${seg.start.toFixed(2)}|${clipDuration.toFixed(2)}`)
          .digest('hex')
          .slice(0, 8);
        const outWav = path.join(refsDir, `ref_${speakerHash}_${clipPaths.length}_${clipHash}.wav`);

        if (fs.existsSync(outWav) && fs.statSync(outWav).size >= MIN_VALID_REF_WAV_BYTES) {
          clipPaths.push(outWav);
          chosenStarts.push(seg.start);
          continue;
        }

        const rawTmpWav = path.join(refsDir, `tmp_raw_${speakerHash}_${clipHash}.wav`);
        try {
          await execFilePromise(
            'ffmpeg',
            [
              '-y',
              '-ss',
              Math.max(0, seg.start).toFixed(3),
              '-i',
              sourceFilePath,
              '-t',
              clipDuration.toFixed(3),
              '-map',
              '0:a:0',
              '-vn',
              '-ar',
              '24000',
              '-ac',
              '1',
              '-c:a',
              'pcm_s16le',
              rawTmpWav
            ],
            { maxBuffer: 10 * 1024 * 1024 }
          );
        } catch {
          try { if (fs.existsSync(rawTmpWav)) fs.unlinkSync(rawTmpWav); } catch {}
          continue;
        }

        if (!fs.existsSync(rawTmpWav) || fs.statSync(rawTmpWav).size < MIN_VALID_REF_WAV_BYTES) {
          try { if (fs.existsSync(rawTmpWav)) fs.unlinkSync(rawTmpWav); } catch {}
          continue;
        }

        const vol = await this.probeAudioVolumeDb(rawTmpWav);
        const isCleanLoud = !vol || (vol.meanDb >= MIN_CLEAN_MEAN_DB && vol.maxDb >= MIN_CLEAN_MAX_DB);
        const isCompletelySilent = vol ? vol.maxDb < MIN_FALLBACK_MAX_DB : false;

        if (isCompletelySilent) {
          try { fs.unlinkSync(rawTmpWav); } catch {}
          continue;
        }

        // Normalize reference clip (-16 LUFS, highpass 80Hz) when enabled so voice cloning models get crisp, consistent timbre
        try {
          if (normalizeRefLufs) {
            await execFilePromise(
              'ffmpeg',
              [
                '-y',
                '-i',
                rawTmpWav,
                '-af',
                'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11',
                '-ar',
                '24000',
                '-ac',
                '1',
                '-c:a',
                'pcm_s16le',
                outWav
              ],
              { maxBuffer: 10 * 1024 * 1024 }
            );
          } else {
            fs.copyFileSync(rawTmpWav, outWav);
          }
        } catch {
          try { fs.copyFileSync(rawTmpWav, outWav); } catch {}
        } finally {
          try { if (fs.existsSync(rawTmpWav)) fs.unlinkSync(rawTmpWav); } catch {}
        }

        if (!fs.existsSync(outWav) || fs.statSync(outWav).size < MIN_VALID_REF_WAV_BYTES) {
          try { if (fs.existsSync(outWav)) fs.unlinkSync(outWav); } catch {}
          continue;
        }

        if (isCleanLoud) {
          clipPaths.push(outWav);
          chosenStarts.push(seg.start);
        } else if (vol && (!bestQuietFallback || vol.meanDb > bestQuietFallback.meanDb)) {
          if (bestQuietFallback && bestQuietFallback.file !== outWav) {
            try { if (fs.existsSync(bestQuietFallback.file)) fs.unlinkSync(bestQuietFallback.file); } catch {}
          }
          bestQuietFallback = { file: outWav, meanDb: vol.meanDb, maxDb: vol.maxDb };
        } else {
          try { fs.unlinkSync(outWav); } catch {}
        }
      }

      if (clipPaths.length === 0 && bestQuietFallback && fs.existsSync(bestQuietFallback.file)) {
        clipPaths.push(bestQuietFallback.file);
      } else if (clipPaths.length > 0 && bestQuietFallback && !clipPaths.includes(bestQuietFallback.file)) {
        try { if (fs.existsSync(bestQuietFallback.file)) fs.unlinkSync(bestQuietFallback.file); } catch {}
      }

      if (clipPaths.length > 0) {
        result.set(speakerKey, clipPaths);
      }
    }

    return result;
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    const rawTargets = req.segments
      .filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    if (rawTargets.length === 0) {
      throw new Error('Dublaj üretmek için önce çevrilmiş altyazı segmentleri gerekir.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    this.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName,
      ttsOpOverride: 'tts'
    });
    const workDir = this.getProjectSubDir(req.projectId, 'dubs');
    const cacheDir = this.getSharedTtsCacheDir();

    const studio = ConfigService.getStudioSettings();
    const { isFreeModel, isOpenRouter, cacheSalt } = this.gptService.getActiveTtsSignature();
    const uvrVocalPath = this.findCachedUvrVocalPath(req.projectId);
    const cleanVocalPath =
      uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
    const refSourcePath =
      studio.dubbing.ttsRefSource === 'original'
        ? req.sourceFilePath
        : cleanVocalPath || req.sourceFilePath;
    const refCap = await this.gptService.getActiveTtsReferenceCapability();
    const effectiveMaxRefs = Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount);
    const speakerRefMap =
      refCap.supportsAudioReference && effectiveMaxRefs > 0
        ? await this.prepareSpeakerReferenceClips(
            req.projectId,
            refSourcePath,
            req.segments,
            effectiveMaxRefs
          )
        : new Map<string, string[]>();
    const concurrency = isFreeModel || isOpenRouter ? 1 : 2;
    const paceDelayMs = isFreeModel ? 3200 : 0;

    // 1. Extract/load clean vocal (if UVR exists) or original audio waveform
    let origPeaks: number[] = [];
    let speechThreshold = 0.12;
    const totalDuration = Math.max(
      req.duration || 0,
      rawTargets[rawTargets.length - 1]?.end || 0
    );

    const waveSourcePath = cleanVocalPath || req.sourceFilePath;

    if (waveSourcePath && fs.existsSync(waveSourcePath)) {
      this.emitProgress(
        'dub',
        cleanVocalPath
          ? 'UVR vokal dalga formu analiz ediliyor ve SRT hizalanıyor...'
          : 'Orijinal ses dalga formu analiz ediliyor ve SRT hizalanıyor...',
        3
      );
      try {
        origPeaks = await this.extractWaveform(waveSourcePath, 24000, totalDuration);
        if (origPeaks.length > 0) {
          speechThreshold = this.computeSpeechThreshold(origPeaks);
        }
      } catch {
        origPeaks = [];
      }
    }

    // 1b. Pre-dub vocal waveform SRT snap: strip inflated SRT reading padding without breaking real overlaps
    const snapResult = this.snapSegmentsToSpeechEnvelope(
      rawTargets,
      origPeaks,
      totalDuration,
      speechThreshold
    );
    const alignedTargets = snapResult.segments;

    // 2. Smart waveform-aware SRT merging: merge consecutive same-speaker lines ONLY when
    // there is no real speech pause/silence gap in the original waveform between them.
    const groups = this.buildWaveformAwareUtteranceGroups(
      alignedTargets,
      origPeaks,
      totalDuration,
      speechThreshold
    );

    // Load persistent text->clip index so previously synthesized lines are never wasted
    const indexPath = path.join(cacheDir, 'text_index.json');
    let textIndex: Record<string, string> = {};
    try {
      if (fs.existsSync(indexPath)) {
        textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
      }
    } catch {
      textIndex = {};
    }
    const saveTextIndex = () => {
      try {
        fs.writeFileSync(indexPath, JSON.stringify(textIndex), 'utf-8');
      } catch {
        // ignore index write errors
      }
    };

    const synthesizedGroups: Array<{
      segmentIds: string[];
      start: number;
      end: number;
      speaker: string;
      speakingStyle: string;
      explicitVolume?: number;
      text: string;
      filePath: string;
      rawDurationSec: number;
    }> = [];
    let completed = 0;
    let cursor = 0;

    try {
      const worker = async () => {
        while (true) {
          await this.waitIfPaused(signal);
          if (signal.aborted) {
            throw new Error('İşlem kullanıcı tarafından iptal edildi.');
          }

          const index = cursor++;
          if (index >= groups.length) break;
          const grp = groups[index];
          if (!grp) break;
          const text = grp.text;
          const style = grp.speakingStyle;
          const forceInst = Boolean(grp.forceInstructions);
          const speakerKey = (grp.speaker || 'konuşmacı 1').trim().toLowerCase();
          const refPaths = speakerRefMap.get(speakerKey) || [];
          const refSalt = this.buildRefCacheSalt(speakerKey, refPaths, forceInst);

          const exactHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}${refSalt}|${grp.voice}|${style}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const legacyHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}${refSalt}|${grp.voice}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const textKey = crypto
            .createHash('md5')
            .update(`${grp.voice}${refSalt}|${text}`)
            .digest('hex')
            .slice(0, 16);

          const exactFile = path.join(cacheDir, `clip_${exactHash}.mp3`);
          const legacyFile = path.join(cacheDir, `clip_${legacyHash}.mp3`);
          const indexedName = textIndex[textKey];
          const indexedFile = indexedName ? path.join(cacheDir, indexedName) : '';

          let outFile = exactFile;
          let isCached = false;

          if (fs.existsSync(exactFile) && fs.statSync(exactFile).size > 0) {
            outFile = exactFile;
            isCached = true;
          } else if (fs.existsSync(legacyFile) && fs.statSync(legacyFile).size > 0) {
            outFile = legacyFile;
            isCached = true;
          } else if (indexedFile && fs.existsSync(indexedFile) && fs.statSync(indexedFile).size > 0) {
            outFile = indexedFile;
            isCached = true;
          }

          const pctBefore = 6 + Math.round((completed / groups.length) * 72);

          if (!isCached) {
            let synthesizedOk = false;
            try {
              await this.runWithRateLimitRetry(
                () => this.gptService.synthesizeSpeech(text, grp.voice, outFile, signal, style, refPaths, forceInst),
                'dub',
                pctBefore,
                signal
              );
              synthesizedOk = true;
            } catch (err) {
              if (this.isModerationError(err)) {
                if (style) {
                  try {
                    await this.runWithRateLimitRetry(
                      () => this.gptService.synthesizeSpeech(text, grp.voice, outFile, signal, '', refPaths, forceInst),
                      'dub',
                      pctBefore,
                      signal
                    );
                    synthesizedOk = true;
                  } catch (retryErr) {
                    if (!this.isModerationError(retryErr)) throw retryErr;
                  }
                }
                if (!synthesizedOk) {
                  console.warn(`[DubAI] İçerik filtresi nedeniyle atlandı (${grp.segmentIds.join(',')}): ${text}`);
                  completed++;
                  const pctSkip = 6 + Math.round((completed / groups.length) * 72);
                  this.emitProgress(
                    'dub',
                    `Dublaj (${completed}/${groups.length}) — 1 konuşma filtre nedeniyle atlandı`,
                    pctSkip
                  );
                  continue;
                }
              } else {
                throw err;
              }
            }
            textIndex[textKey] = path.basename(outFile);
            saveTextIndex();
            if (paceDelayMs > 0 && cursor < groups.length) {
              await this.sleepCancellable(paceDelayMs, signal);
            }
          } else if (!textIndex[textKey]) {
            textIndex[textKey] = path.basename(outFile);
            saveTextIndex();
          }

          const rawDurationSec = await this.probeAudioDuration(outFile);

          synthesizedGroups.push({
            segmentIds: grp.segmentIds,
            start: grp.start,
            end: grp.end,
            speaker: grp.speaker,
            speakingStyle: grp.speakingStyle,
            explicitVolume: grp.explicitVolume,
            text: grp.text,
            filePath: outFile,
            rawDurationSec
          });

          completed++;
          const pct = 6 + Math.round((completed / groups.length) * 72);
          this.emitProgress(
            'dub',
            `Dublaj sesleri sentezleniyor (${completed}/${groups.length}${isCached ? ' • önbellek' : ''})...`,
            pct
          );
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, groups.length) }, () => worker()));

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      synthesizedGroups.sort((a, b) => a.start - b.start);

      // 3. Waveform-aware zero-overlap scheduling, natural tempo fitting & background speech ducking
      this.emitProgress('dub', 'Konuşmalar hizalanıyor ve arka plan konuşmaları dengeleniyor...', 81);
      const scheduledClips = this.scheduleClipsWithoutOverlap(
        synthesizedGroups,
        origPeaks,
        totalDuration,
        speechThreshold
      );
      const backgroundDuckCount = scheduledClips.filter(
        (c) => c.isBackground || c.volume < 0.95
      ).length;
      const fitBySegmentId: Record<string, DubFitInfo> = {};
      for (const clip of scheduledClips) {
        for (const sid of clip.segmentIds) {
          const snapDelta = snapResult.deltasById.get(sid);
          fitBySegmentId[sid] = {
            ...clip.fit,
            ...(snapDelta ? snapDelta : {})
          };
        }
      }

      // 3b. Restore original vocal audio for [ORİJİNAL] segments when UVR removed them from the instrumental track
      if (cleanVocalPath) {
        const keepOrigSegs = req.segments.filter(
          (s) => isKeepOriginalText(s.translatedText) && s.end - s.start >= 0.08
        );
        for (const seg of keepOrigSegs) {
          if (signal.aborted) break;
          const clipStart = Math.max(0, seg.start - 0.04);
          const clipDur = Math.max(0.12, seg.end - clipStart + 0.1);
          const keepHash = crypto
            .createHash('md5')
            .update(`origkeep|${cleanVocalPath}|${clipStart.toFixed(2)}|${clipDur.toFixed(2)}`)
            .digest('hex')
            .slice(0, 12);
          const keepFile = path.join(workDir, `keep_orig_${keepHash}.mp3`);
          if (!fs.existsSync(keepFile) || fs.statSync(keepFile).size < 256) {
            try {
              await execFilePromise(
                'ffmpeg',
                [
                  '-y',
                  '-ss',
                  clipStart.toFixed(3),
                  '-i',
                  cleanVocalPath,
                  '-t',
                  clipDur.toFixed(3),
                  '-map',
                  '0:a:0',
                  '-vn',
                  '-ar',
                  '44100',
                  '-ac',
                  '2',
                  '-c:a',
                  'libmp3lame',
                  '-b:a',
                  '192k',
                  keepFile
                ],
                { maxBuffer: 10 * 1024 * 1024 }
              );
            } catch {
              continue;
            }
          }
          if (fs.existsSync(keepFile) && fs.statSync(keepFile).size >= 256) {
            scheduledClips.push({
              segmentIds: [seg.id],
              startMs: Math.round(clipStart * 1000),
              filePath: keepFile,
              tempo: 1,
              effectiveDurSec: clipDur,
              fadeInSec: 0.025,
              fadeOutSec: 0.05,
              volume: typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1.0,
              isBackground: false,
              fit: { status: 'fit', tempo: 1 }
            });
          }
        }
        scheduledClips.sort((a, b) => a.startMs - b.startMs);
      }

      this.emitProgress('dub', 'Dublaj kanalı zaman kodlarına miksleniyor...', 85);
      const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}.mp3`);
      await this.mixSegmentsIntoTrack(scheduledClips, dubTrackPath, workDir, signal);

      this.emitProgress('dub', 'Dublaj kanalı hazır.', 100);
      return {
        dubTrackPath,
        synthesizedIds: synthesizedGroups.flatMap((g) => g.segmentIds),
        groupCount: synthesizedGroups.length,
        backgroundDuckCount,
        snappedCount: snapResult.snappedCount,
        fitBySegmentId
      };
    } finally {
      this.endJob(controller);
    }
  }

  /**
   * Partial / Surgical Dub:
   * Synthesizes ONLY the specified targetSegmentIds (1 or more lines) and splices them
   * directly into existingDubTrackPath without touching or re-synthesizing other lines.
   */
  async synthesizePartialDub(req: PartialDubRequest): Promise<PartialDubResult> {
    const targetIdSet = new Set(req.targetSegmentIds || []);
    const allSorted = req.segments
      .filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText))
      .sort((a, b) => a.start - b.start || a.end - b.end);

    const targets = allSorted.filter((s) => targetIdSet.has(s.id));
    const keepOrigTargets = req.segments.filter(
      (s) => targetIdSet.has(s.id) && isKeepOriginalText(s.translatedText) && s.end - s.start >= 0.08
    );
    if (targets.length === 0 && keepOrigTargets.length === 0) {
      throw new Error('Kısmi dublaj için çevrilmiş en az bir segment seçilmelidir.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    this.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName,
      ttsOpOverride: 'tts'
    });
    const workDir = this.getProjectSubDir(req.projectId, 'dubs');
    const cacheDir = this.getSharedTtsCacheDir();
    const studio = ConfigService.getStudioSettings();
    const { isFreeModel, cacheSalt } = this.gptService.getActiveTtsSignature();
    const uvrVocalPath = this.findCachedUvrVocalPath(req.projectId);
    const cleanVocalPath =
      uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
    const refSourcePath =
      studio.dubbing.ttsRefSource === 'original'
        ? req.sourceFilePath
        : cleanVocalPath || req.sourceFilePath;
    const refCap = await this.gptService.getActiveTtsReferenceCapability();
    const effectiveMaxRefs = Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount);
    const speakerRefMap =
      refCap.supportsAudioReference && effectiveMaxRefs > 0
        ? await this.prepareSpeakerReferenceClips(
            req.projectId,
            refSourcePath,
            req.segments,
            effectiveMaxRefs
          )
        : new Map<string, string[]>();
    const forceRegenerate = req.forceRegenerate !== false;

    const indexPath = path.join(cacheDir, 'text_index.json');
    let textIndex: Record<string, string> = {};
    try {
      if (fs.existsSync(indexPath)) {
        textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
      }
    } catch {
      textIndex = {};
    }

    const scheduledClips: Array<{
      segmentId: string;
      startMs: number;
      muteStartSec: number;
      muteEndSec: number;
      filePath: string;
      tempo: number;
      maxDurationSec?: number;
      effectiveDurSec?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
      volume: number;
      isBackground: boolean;
      fit: DubFitInfo;
    }> = [];

    try {
      const totalDuration = Math.max(
        req.duration || 0,
        allSorted[allSorted.length - 1]?.end || 0
      );

      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const seg = targets[i];
        const text = seg.translatedText.trim();
        const style = (seg.speakingStyle || '').trim();
        const forceInst = Boolean(seg.forceInstructions);
        const voice = (seg.voice || 'nova').trim();
        const speakerKey = (seg.speaker || 'konuşmacı 1').trim().toLowerCase();
        const refPaths = speakerRefMap.get(speakerKey) || [];
        const refSalt = this.buildRefCacheSalt(speakerKey, refPaths, forceInst);

        const pct = Math.round(10 + (i / targets.length) * 65);
        this.emitProgress(
          'dub',
          targets.length === 1
            ? `Seçili replik dublajlanıyor (${seg.speaker || 'Konuşmacı'})...`
            : `Seçili replikler dublajlanıyor (${i + 1}/${targets.length})...`,
          pct
        );

        const exactHash = crypto
          .createHash('md5')
          .update(`${cacheSalt}${refSalt}|${voice}|${style}|${text}`)
          .digest('hex')
          .slice(0, 16);
        const textKey = crypto
          .createHash('md5')
          .update(`${voice}${refSalt}|${text}`)
          .digest('hex')
          .slice(0, 16);

        const outFile = path.join(cacheDir, `clip_${exactHash}.mp3`);
        const hasCached = !forceRegenerate && fs.existsSync(outFile) && fs.statSync(outFile).size > 0;

        if (!hasCached) {
          let synthesizedOk = false;
          try {
            await this.runWithRateLimitRetry(
              () => this.gptService.synthesizeSpeech(text, voice, outFile, signal, style, refPaths, forceInst),
              'dub',
              pct,
              signal
            );
            synthesizedOk = true;
          } catch (err) {
            if (this.isModerationError(err) && style) {
              await this.runWithRateLimitRetry(
                () => this.gptService.synthesizeSpeech(text, voice, outFile, signal, '', refPaths, forceInst),
                'dub',
                pct,
                signal
              );
              synthesizedOk = true;
            } else {
              throw err;
            }
          }

          if (synthesizedOk) {
            textIndex[textKey] = path.basename(outFile);
            try {
              fs.writeFileSync(indexPath, JSON.stringify(textIndex), 'utf-8');
            } catch {
              // ignore
            }
          }

          if (isFreeModel && i + 1 < targets.length) {
            await this.sleepCancellable(2200, signal);
          }
        }

        const rawDurationSec = await this.probeAudioDuration(outFile);
        const allIdx = allSorted.findIndex((s) => s.id === seg.id);
        const nextSeg = allIdx >= 0 && allIdx + 1 < allSorted.length ? allSorted[allIdx + 1] : null;
        const slotDur = Math.max(0.4, seg.end - seg.start);
        const hardSlotDur = nextSeg
          ? Math.max(slotDur, Math.min(slotDur + 1.1, nextSeg.start - seg.start - 0.06))
          : Math.max(slotDur, Math.min(slotDur + 1.5, totalDuration - seg.start + 1.0));

        const effectiveDur = Math.max(0.25, rawDurationSec - 0.08);
        const maxTtsSpeed = studio.dubbing.maxTtsSpeed;
        const partialMaxTempo = maxTtsSpeed === 1.42 ? 1.38 : maxTtsSpeed;
        const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;
        let tempo = 1.0;
        let maxDurationSec: number | undefined;

        if (effectiveDur > hardSlotDur * 1.04) {
          tempo = Math.min(partialMaxTempo, Math.max(1.02, effectiveDur / hardSlotDur));
          if (effectiveDur / tempo > hardSlotDur + 0.05) {
            maxDurationSec = Math.max(0.35, hardSlotDur);
          }
        }

        const fittedDur = maxDurationSec ?? effectiveDur / tempo;
        const segVolume =
          typeof seg.volume === 'number' && Number.isFinite(seg.volume)
            ? Math.min(1.5, Math.max(0.15, seg.volume))
            : 1.0;
        const tightNext = Boolean(nextSeg && nextSeg.start - (seg.start + fittedDur) < 0.16);
        const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;
        const trimmedSec = maxDurationSec
          ? Math.max(0, Math.round((effectiveDur / tempo - maxDurationSec) * 100) / 100)
          : undefined;
        const fitStatus: DubFitInfo['status'] = maxDurationSec
          ? 'clipped'
          : tempo > 1.25
            ? 'sped'
            : 'fit';

        const muteStartSec = Math.max(0, seg.start - 0.03);
        const muteEndSec = Math.max(
          seg.end + 0.04,
          Math.min(
            nextSeg ? Math.max(seg.end, nextSeg.start - 0.04) : seg.start + fittedDur + 0.08,
            seg.start + Math.max(slotDur, fittedDur) + 0.04
          )
        );

        scheduledClips.push({
          segmentId: seg.id,
          startMs: Math.max(0, Math.round(seg.start * 1000)),
          muteStartSec,
          muteEndSec,
          filePath: outFile,
          tempo,
          maxDurationSec,
          effectiveDurSec: fittedDur,
          fadeInSec: 0.02,
          fadeOutSec,
          volume: segVolume,
          isBackground: segVolume <= 0.65,
          fit: { status: fitStatus, tempo: Math.round(tempo * 100) / 100, trimmedSec }
        });
      }

      if (cleanVocalPath && keepOrigTargets.length > 0) {
        for (const seg of keepOrigTargets) {
          if (signal.aborted) break;
          const clipStart = Math.max(0, seg.start - 0.04);
          const clipDur = Math.max(0.12, seg.end - clipStart + 0.1);
          const keepHash = crypto
            .createHash('md5')
            .update(`origkeep|${cleanVocalPath}|${clipStart.toFixed(2)}|${clipDur.toFixed(2)}`)
            .digest('hex')
            .slice(0, 12);
          const keepFile = path.join(workDir, `keep_orig_${keepHash}.mp3`);
          if (!fs.existsSync(keepFile) || fs.statSync(keepFile).size < 256) {
            try {
              await execFilePromise(
                'ffmpeg',
                [
                  '-y',
                  '-ss',
                  clipStart.toFixed(3),
                  '-i',
                  cleanVocalPath,
                  '-t',
                  clipDur.toFixed(3),
                  '-map',
                  '0:a:0',
                  '-vn',
                  '-ar',
                  '44100',
                  '-ac',
                  '2',
                  '-c:a',
                  'libmp3lame',
                  '-b:a',
                  '192k',
                  keepFile
                ],
                { maxBuffer: 10 * 1024 * 1024 }
              );
            } catch {
              continue;
            }
          }
          if (fs.existsSync(keepFile) && fs.statSync(keepFile).size >= 256) {
            scheduledClips.push({
              segmentId: seg.id,
              startMs: Math.round(clipStart * 1000),
              muteStartSec: Math.max(0, seg.start - 0.03),
              muteEndSec: seg.end + 0.06,
              filePath: keepFile,
              tempo: 1,
              effectiveDurSec: clipDur,
              fadeInSec: 0.025,
              fadeOutSec: 0.05,
              volume: typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1.0,
              isBackground: false,
              fit: { status: 'fit', tempo: 1 }
            });
          }
        }
      }

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}.mp3`);
      const canPatchExisting = Boolean(
        req.existingDubTrackPath &&
          fs.existsSync(req.existingDubTrackPath) &&
          fs.statSync(req.existingDubTrackPath).size > 1024
      );

      if (canPatchExisting && req.existingDubTrackPath) {
        this.emitProgress('dub', 'Mevcut dublaj kanalında sadece seçili replik değiştiriliyor...', 85);
        await this.patchDubTrackWithClips(
          req.existingDubTrackPath,
          scheduledClips,
          dubTrackPath,
          workDir,
          signal
        );
      } else {
        this.emitProgress('dub', 'Kısmi dublaj kanalı oluşturuluyor...', 85);
        await this.mixSegmentsIntoTrack(scheduledClips, dubTrackPath, workDir, signal);
      }

      this.emitProgress('dub', 'Kısmi dublaj tamamlandı.', 100);
      const fitBySegmentId: Record<string, DubFitInfo> = {};
      for (const c of scheduledClips) {
        fitBySegmentId[c.segmentId] = c.fit;
      }
      return {
        dubTrackPath,
        synthesizedIds: scheduledClips.map((c) => c.segmentId),
        patchedExisting: canPatchExisting,
        fitBySegmentId
      };
    } finally {
      this.endJob(controller);
    }
  }

  private async patchDubTrackWithClips(
    existingDubTrackPath: string,
    clips: Array<{
      startMs: number;
      muteStartSec: number;
      muteEndSec: number;
      filePath: string;
      tempo?: number;
      maxDurationSec?: number;
      effectiveDurSec?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
      volume?: number;
    }>,
    outputPath: string,
    workDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    const args: string[] = ['-y', '-i', existingDubTrackPath];
    const filterLines: string[] = [];

    // Mute only the exact replaced segment time windows on the existing dub track
    const muteExpr = clips
      .map((c) => `between(t,${c.muteStartSec.toFixed(3)},${c.muteEndSec.toFixed(3)})`)
      .join('+');
    filterLines.push(`[0:a]volume=0:enable='${muteExpr}'[base]`);

    const labels: string[] = ['[base]'];
    clips.forEach((clip, idx) => {
      const inputIdx = idx + 1;
      args.push('-i', clip.filePath);

      const chain: string[] = [
        'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-42dB',
        'areverse',
        'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-46dB',
        'areverse'
      ];
      if (clip.tempo && clip.tempo > 1.01) {
        const clampedTempo = Math.min(2.0, Math.max(0.5, clip.tempo));
        chain.push(`atempo=${clampedTempo.toFixed(3)}`);
      }
      if (clip.maxDurationSec && clip.maxDurationSec > 0.15) {
        const dur = clip.maxDurationSec;
        chain.push(`atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS`);
      }
      const clipDur = clip.maxDurationSec ?? clip.effectiveDurSec ?? 0;
      const fadeIn = Math.min(clip.fadeInSec ?? 0.018, clipDur > 0 ? clipDur * 0.2 : 0.025);
      if (fadeIn >= 0.008) {
        chain.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}:curve=qsin`);
      }
      if (clipDur > 0.18) {
        const fadeOut = Math.min(clip.fadeOutSec ?? 0.045, clipDur * 0.25);
        const fadeStart = Math.max(0, clipDur - fadeOut);
        if (fadeOut >= 0.012) {
          chain.push(`afade=t=out:st=${fadeStart.toFixed(3)}:d=${fadeOut.toFixed(3)}:curve=qsin`);
        }
      }
      if (clip.volume !== undefined && Math.abs(clip.volume - 1) > 0.02) {
        chain.push(`volume=${clip.volume.toFixed(2)}`);
      }
      if (clip.startMs > 0) {
        chain.push(`adelay=${clip.startMs}|${clip.startMs}`);
      }

      filterLines.push(`[${inputIdx}:a]${chain.join(',')}[p${idx}]`);
      labels.push(`[p${idx}]`);
    });

    filterLines.push(
      `${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100[out]`
    );

    const scriptPath = path.join(workDir, `filter_patch_${Date.now()}.txt`);
    fs.writeFileSync(scriptPath, filterLines.join(';\n'), 'utf-8');
    args.push('-filter_complex_script', scriptPath, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '192k', outputPath);

    try {
      await this.runFfmpegSimple(args, signal);
    } finally {
      try {
        if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
      } catch {
        // ignore
      }
    }
  }

  private computeSpeechThreshold(peaks: number[]): number {
    if (peaks.length === 0) return 0.12;
    const sampleStep = Math.max(1, Math.floor(peaks.length / 2000));
    const sampled: number[] = [];
    for (let i = 0; i < peaks.length; i += sampleStep) {
      sampled.push(peaks[i]);
    }
    sampled.sort((a, b) => a - b);
    const p25 = sampled[Math.floor(sampled.length * 0.25)] ?? 0.03;
    return Math.max(0.07, Math.min(0.24, p25 * 2.2 + 0.045));
  }

  private hasSilenceGapInWaveform(
    peaks: number[],
    totalDuration: number,
    fromSec: number,
    toSec: number,
    threshold: number,
    minSilenceSec: number
  ): boolean {
    if (peaks.length === 0 || totalDuration <= 0 || toSec <= fromSec) return false;
    const secPerBucket = totalDuration / peaks.length;
    const startIdx = Math.max(0, Math.floor((fromSec / totalDuration) * peaks.length));
    const endIdx = Math.min(peaks.length - 1, Math.ceil((toSec / totalDuration) * peaks.length));

    let quietRun = 0;
    let maxQuietRun = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      if (peaks[i] < threshold) {
        quietRun++;
        if (quietRun > maxQuietRun) maxQuietRun = quietRun;
      } else {
        quietRun = 0;
      }
    }
    return maxQuietRun * secPerBucket >= minSilenceSec;
  }

  private findSilenceAllowanceAfter(
    peaks: number[],
    totalDuration: number,
    afterSec: number,
    hardLimitSec: number,
    threshold: number
  ): number {
    if (hardLimitSec <= afterSec) return afterSec;
    if (peaks.length === 0 || totalDuration <= 0) {
      return Math.min(hardLimitSec, afterSec + 0.75);
    }

    const secPerBucket = totalDuration / peaks.length;
    const startIdx = Math.max(0, Math.floor((afterSec / totalDuration) * peaks.length));
    const limitIdx = Math.min(peaks.length - 1, Math.floor((hardLimitSec / totalDuration) * peaks.length));

    // Allow extending into trailing silence until a sustained new speech burst (~150ms) appears
    let speechRun = 0;
    const speechBurstBuckets = Math.max(2, Math.round(0.15 / secPerBucket));

    for (let i = startIdx; i <= limitIdx; i++) {
      if (peaks[i] >= threshold) {
        speechRun++;
        if (speechRun >= speechBurstBuckets) {
          const burstStartSec = (i - speechRun) * secPerBucket;
          return Math.max(afterSec, burstStartSec - 0.04);
        }
      } else {
        speechRun = 0;
      }
    }
    return hardLimitSec;
  }

  private findCachedUvrVocalPath(projectId: string): string | null {
    try {
      const uvrDir = this.getProjectSubDir(projectId, 'uvr');
      if (!fs.existsSync(uvrDir)) return null;
      const vocals = fs
        .readdirSync(uvrDir)
        .filter((f) => /vocal/i.test(f) && /\.(wav|mp3|flac)$/i.test(f))
        .map((f) => {
          const full = path.join(uvrDir, f);
          const stat = fs.statSync(full);
          return { full, size: stat.size, mtimeMs: stat.mtimeMs };
        })
        .filter((item) => item.size > 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      return vocals.length > 0 ? vocals[0].full : null;
    } catch {
      return null;
    }
  }

  async snapSegmentsToVocal(req: SnapSegmentsToVocalRequest): Promise<SnapSegmentsToVocalResult> {
    const segments = Array.isArray(req.segments) ? req.segments : [];
    if (segments.length === 0) {
      return { snappedCount: 0, savedSilenceSec: 0, usedVocalTrack: false, updates: [] };
    }

    const cachedVocal = req.projectId ? this.findCachedUvrVocalPath(req.projectId) : null;
    const vocalCandidate =
      (req.vocalPath && fs.existsSync(req.vocalPath) ? req.vocalPath : null) ||
      (cachedVocal && fs.existsSync(cachedVocal) ? cachedVocal : null);
    const audioPath =
      vocalCandidate || (req.sourceFilePath && fs.existsSync(req.sourceFilePath) ? req.sourceFilePath : null);
    if (!audioPath) {
      return { snappedCount: 0, savedSilenceSec: 0, usedVocalTrack: false, updates: [] };
    }

    let totalDuration = segments.reduce((acc, s) => Math.max(acc, s.end), 0);
    const probedDur = await this.probeAudioDuration(audioPath).catch(() => 0);
    if (probedDur > 0) totalDuration = Math.max(totalDuration, probedDur);
    if (totalDuration <= 0) {
      return { snappedCount: 0, savedSilenceSec: 0, usedVocalTrack: Boolean(vocalCandidate), updates: [] };
    }

    const peaks = await this.extractWaveform(audioPath, 24000, totalDuration).catch(() => [] as number[]);
    if (!peaks.length) {
      return { snappedCount: 0, savedSilenceSec: 0, usedVocalTrack: Boolean(vocalCandidate), updates: [] };
    }

    const uvrSettings = ConfigService.getStudioSettings().uvr;
    const leadPadSec = uvrSettings.snapLeadPaddingMs / 1000;
    const tailPadSec = uvrSettings.snapTailPaddingMs / 1000;
    const minSafeDurationSec = uvrSettings.snapMinSafeDurationSec;
    const minCharsPerSec = uvrSettings.snapMinCharsPerSec;

    const threshold = this.computeSpeechThreshold(peaks);
    const secPerBucket = totalDuration / peaks.length;
    const updates: SnapSegmentsToVocalResult['updates'] = [];
    let savedSilenceSec = 0;

    for (const seg of segments) {
      const rawDur = seg.end - seg.start;
      if (rawDur < 0.7) continue;
      if (isKeepOriginalText(seg.translatedText) || isNonVerbalVocalization(seg.originalText)) {
        continue;
      }

      const sIdx = Math.max(
        0,
        Math.min(peaks.length - 1, Math.floor((seg.start / totalDuration) * peaks.length))
      );
      const eIdx = Math.max(
        sIdx,
        Math.min(peaks.length - 1, Math.ceil((seg.end / totalDuration) * peaks.length))
      );

      let firstActive = -1;
      let lastActive = -1;
      for (let i = sIdx; i <= eIdx; i++) {
        if (peaks[i] >= threshold) {
          if (firstActive === -1) firstActive = i;
          lastActive = i;
        }
      }
      if (firstActive === -1 || lastActive <= firstActive) continue;

      const speechStartSec = firstActive * secPerBucket;
      const speechEndSec = (lastActive + 1) * secPerBucket;

      const textLen = (seg.originalText || seg.translatedText || '').trim().length;
      const minSafeDur = Math.max(minSafeDurationSec, Math.min(rawDur, textLen / minCharsPerSec));

      let newStart = seg.start;
      let newEnd = seg.end;

      const leadSilence = speechStartSec - seg.start;
      if (leadSilence > 0.14 && leadSilence <= 0.85) {
        newStart = Math.min(seg.end - minSafeDur, Math.max(seg.start, speechStartSec - leadPadSec));
      }

      const tailSilence = seg.end - speechEndSec;
      if (tailSilence > 0.2) {
        newEnd = Math.max(newStart + minSafeDur, Math.min(seg.end, speechEndSec + tailPadSec));
      }

      newStart = Math.round(newStart * 100) / 100;
      newEnd = Math.round(newEnd * 100) / 100;
      const startDelta = Math.round((newStart - seg.start) * 100) / 100;
      const endDelta = Math.round((newEnd - seg.end) * 100) / 100;

      if (Math.abs(startDelta) >= 0.08 || Math.abs(endDelta) >= 0.12) {
        const trimmed = Math.max(0, rawDur - (newEnd - newStart));
        savedSilenceSec += trimmed;
        updates.push({
          id: seg.id,
          start: newStart,
          end: newEnd,
          startDelta,
          endDelta
        });
      }
    }

    return {
      snappedCount: updates.length,
      savedSilenceSec: Math.round(savedSilenceSec * 10) / 10,
      usedVocalTrack: Boolean(vocalCandidate),
      updates
    };
  }

  private snapSegmentsToSpeechEnvelope(
    segments: SynthesizeDubRequest['segments'],
    peaks: number[],
    totalDuration: number,
    threshold: number
  ): {
    segments: SynthesizeDubRequest['segments'];
    snappedCount: number;
    deltasById: Map<string, { snappedStartDelta?: number; snappedEndDelta?: number }>;
  } {
    const deltasById = new Map<string, { snappedStartDelta?: number; snappedEndDelta?: number }>();
    if (!peaks.length || totalDuration <= 0) {
      return { segments, snappedCount: 0, deltasById };
    }

    const uvrSettings = ConfigService.getStudioSettings().uvr;
    const leadPadSec = uvrSettings.snapLeadPaddingMs / 1000;
    const tailPadSec = uvrSettings.snapTailPaddingMs / 1000;
    const minSafeDurationSec = uvrSettings.snapMinSafeDurationSec;

    const secPerBucket = totalDuration / peaks.length;
    let snappedCount = 0;
    const snapped = segments.map((seg) => {
      const rawDur = seg.end - seg.start;
      if (rawDur < 0.7) return seg;

      const sIdx = Math.max(0, Math.min(peaks.length - 1, Math.floor((seg.start / totalDuration) * peaks.length)));
      const eIdx = Math.max(sIdx, Math.min(peaks.length - 1, Math.ceil((seg.end / totalDuration) * peaks.length)));

      let firstActive = -1;
      let lastActive = -1;
      for (let i = sIdx; i <= eIdx; i++) {
        if (peaks[i] >= threshold) {
          if (firstActive === -1) firstActive = i;
          lastActive = i;
        }
      }
      if (firstActive === -1 || lastActive <= firstActive) return seg;

      const speechStartSec = firstActive * secPerBucket;
      const speechEndSec = (lastActive + 1) * secPerBucket;

      let newStart = seg.start;
      let newEnd = seg.end;

      const leadSilence = speechStartSec - seg.start;
      if (leadSilence > 0.14 && leadSilence <= 0.65) {
        newStart = Math.min(seg.end - minSafeDurationSec, Math.max(seg.start, speechStartSec - leadPadSec));
      }

      const tailSilence = seg.end - speechEndSec;
      if (tailSilence > 0.22) {
        newEnd = Math.max(newStart + minSafeDurationSec, Math.min(seg.end, speechEndSec + tailPadSec));
      }

      const startDelta = Math.round((newStart - seg.start) * 100) / 100;
      const endDelta = Math.round((newEnd - seg.end) * 100) / 100;
      if (Math.abs(startDelta) >= 0.08 || Math.abs(endDelta) >= 0.12) {
        snappedCount++;
        deltasById.set(seg.id, {
          ...(Math.abs(startDelta) >= 0.08 ? { snappedStartDelta: startDelta } : {}),
          ...(Math.abs(endDelta) >= 0.12 ? { snappedEndDelta: endDelta } : {})
        });
        return { ...seg, start: newStart, end: newEnd };
      }
      return seg;
    });

    return { segments: snapped, snappedCount, deltasById };
  }

  private buildWaveformAwareUtteranceGroups(
    segments: SynthesizeDubRequest['segments'],
    peaks: number[],
    totalDuration: number,
    threshold: number
  ): Array<{
    segmentIds: string[];
    start: number;
    end: number;
    speaker: string;
    voice: string;
    speakingStyle: string;
    forceInstructions?: boolean;
    explicitVolume?: number;
    text: string;
  }> {
    const groups: Array<{
      segmentIds: string[];
      start: number;
      end: number;
      speaker: string;
      speakerKey: string;
      voice: string;
      speakingStyle: string;
      forceInstructions?: boolean;
      explicitVolume?: number;
      text: string;
    }> = [];

    for (const seg of segments) {
      const text = seg.translatedText.trim();
      if (!text) continue;

      const speakerKey = (seg.speaker || '').trim().toLowerCase();
      const style = (seg.speakingStyle || '').trim();
      const prev = groups[groups.length - 1];

      let canMerge = false;
      if (prev) {
        const sameVoice = prev.voice === seg.voice;
        const isGenericSpeaker = !speakerKey || /^konuşmacı\s*1?$/i.test(speakerKey);
        const sameIdentifiedSpeaker = !isGenericSpeaker && prev.speakerKey === speakerKey;
        const startsWithDialogueDash = /^[-–—]\s*/.test(text);
        const gap = seg.start - prev.end;
        const combinedDuration = Math.max(prev.end, seg.end) - prev.start;
        const combinedLength = prev.text.length + 1 + text.length;
        const prevEndsSentence = /[.!?…]$/.test(prev.text);

        // STRICT speaker guard:
        // - Never merge different identified speakers
        // - Never merge across a dialogue dash ("- ...")
        // - If character analysis wasn't run (generic speaker), only merge clear mid-sentence continuations
        const speakerAllowsMerge = sameIdentifiedSpeaker || (isGenericSpeaker && !prevEndsSentence);

        const maxGap = prevEndsSentence ? 0.3 : 0.65;
        const prevVol = prev.explicitVolume ?? 1.0;
        const curVol = typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1.0;
        const sameVolume = Math.abs(prevVol - curVol) <= 0.08;
        if (
          sameVoice &&
          sameVolume &&
          speakerAllowsMerge &&
          !startsWithDialogueDash &&
          gap >= -0.05 &&
          gap <= maxGap &&
          combinedDuration <= 14 &&
          combinedLength <= 280
        ) {
          // Waveform check: never merge across a real speech silence gap (>= 300ms)
          const hasPauseInWave = this.hasSilenceGapInWaveform(
            peaks,
            totalDuration,
            Math.max(0, prev.end - 0.08),
            seg.start + 0.08,
            threshold,
            0.3
          );
          if (!hasPauseInWave) {
            canMerge = true;
          }
        }
      }

      if (canMerge && prev) {
        prev.segmentIds.push(seg.id);
        prev.end = Math.max(prev.end, seg.end);
        prev.text = `${prev.text} ${text}`.replace(/\s+/g, ' ').trim();
        if (!prev.speakingStyle && style) {
          prev.speakingStyle = style;
        }
        if (seg.forceInstructions) {
          prev.forceInstructions = true;
        }
      } else {
        groups.push({
          segmentIds: [seg.id],
          start: seg.start,
          end: Math.max(seg.start + 0.25, seg.end),
          speaker: (seg.speaker || '').trim(),
          speakerKey,
          voice: seg.voice,
          speakingStyle: style,
          forceInstructions: Boolean(seg.forceInstructions),
          explicitVolume:
            typeof seg.volume === 'number' && Number.isFinite(seg.volume)
              ? Math.min(1.5, Math.max(0.15, seg.volume))
              : undefined,
          text
        });
      }
    }

    return groups.map(({ speakerKey: _s, ...rest }) => rest);
  }

  private async probeAudioDuration(filePath: string): Promise<number> {
    try {
      const { stdout } = await execFilePromise(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          filePath
        ],
        { encoding: 'utf-8' }
      );
      const val = parseFloat(stdout.trim());
      return Number.isFinite(val) && val > 0 ? val : 0;
    } catch {
      return 0;
    }
  }

  private isLikelyBackgroundCue(speaker: string, style: string, text: string): boolean {
    const sp = (speaker || '').toLowerCase();
    const st = (style || '').toLowerCase();
    const tx = (text || '').trim();
    if (
      /\b(kalabalık|kalabalik|arka plan|arkaplan|radyo|spiker|anons|dış ses|dis ses|fısıltı|fisilti|köylü|koylu|kalabalık|crowd|background|radio|tv|announcer|whisper|chatter|murmur|distant|pa system|passerby)\b/i.test(
        sp
      )
    ) {
      return true;
    }
    if (/\b(whisper|quietly|softly|distant|background|mutter|murmur|faintly)\b/i.test(st)) {
      return true;
    }
    if (/^[\[(].*[\])]$/.test(tx)) {
      return true;
    }
    return false;
  }

  private scheduleClipsWithoutOverlap(
    groups: Array<{
      segmentIds: string[];
      start: number;
      end: number;
      speaker: string;
      speakingStyle: string;
      explicitVolume?: number;
      text: string;
      filePath: string;
      rawDurationSec: number;
    }>,
    peaks: number[],
    totalDuration: number,
    threshold: number
  ): Array<{
    segmentIds: string[];
    startMs: number;
    filePath: string;
    tempo: number;
    maxDurationSec?: number;
    effectiveDurSec: number;
    fadeInSec: number;
    fadeOutSec: number;
    volume: number;
    isBackground: boolean;
    fit: DubFitInfo;
  }> {
    // 1. Count speaker prominence across the project so main characters are prioritized over one-off background voices
    const speakerCounts = new Map<string, number>();
    for (const g of groups) {
      const key = g.speaker.trim().toLowerCase();
      if (key) {
        speakerCounts.set(key, (speakerCounts.get(key) || 0) + 1);
      }
    }

    // 2. Detect genuinely overlapping speech pairs and classify the secondary voice as background
    const isOverlappingBg = new Array<boolean>(groups.length).fill(false);
    const isCueBg = groups.map((g) => this.isLikelyBackgroundCue(g.speaker, g.speakingStyle, g.text));

    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i];
        const b = groups[j];
        if (b.start >= a.end - 0.1) break; // sorted by start

        const overlapSec = Math.min(a.end, b.end) - Math.max(a.start, b.start);
        const sameSpeaker =
          a.speaker.trim().toLowerCase() !== '' &&
          a.speaker.trim().toLowerCase() === b.speaker.trim().toLowerCase();

        if (overlapSec >= 0.35 && !sameSpeaker) {
          // Decide which of the two overlapping lines is the background speech
          if (isCueBg[i] && !isCueBg[j]) {
            isOverlappingBg[i] = true;
          } else if (isCueBg[j] && !isCueBg[i]) {
            isOverlappingBg[j] = true;
          } else {
            const countA = speakerCounts.get(a.speaker.trim().toLowerCase()) || 1;
            const countB = speakerCounts.get(b.speaker.trim().toLowerCase()) || 1;
            const durA = a.end - a.start;
            const durB = b.end - b.start;

            // Score foreground priority: speaker prominence + duration + started-earlier lead
            const scoreA = countA * 2 + durA + 0.5;
            const scoreB = countB * 2 + durB;
            if (scoreA >= scoreB) {
              isOverlappingBg[j] = true;
            } else {
              isOverlappingBg[i] = true;
            }
          }
        }
      }
    }

    const scheduled: Array<{
      segmentIds: string[];
      startMs: number;
      filePath: string;
      tempo: number;
      maxDurationSec?: number;
      effectiveDurSec: number;
      fadeInSec: number;
      fadeOutSec: number;
      volume: number;
      isBackground: boolean;
      fit: DubFitInfo;
    }> = [];

    const studio = ConfigService.getStudioSettings();
    const maxTtsSpeed = studio.dubbing.maxTtsSpeed;
    const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;
    const bgDefaultVol = studio.speaker.autoDuckOverlap ? 0.42 : 1.0;

    let prevForegroundEndSec = 0;

    for (let i = 0; i < groups.length; i++) {
      const grp = groups[i];
      const overlappingBackground = isOverlappingBg[i];
      const cueBackground = isCueBg[i];

      const effectiveTtsDur =
        grp.rawDurationSec > 0
          ? Math.max(0.2, grp.rawDurationSec - 0.06)
          : Math.max(0.3, grp.end - grp.start);

      if (overlappingBackground) {
        // Overlapping background speech: play at its true simultaneous timestamp with ducked volume (0.42)
        // and cinema background EQ so it never drowns out the foreground speaker or shifts main dialogue
        const slotDur = Math.max(0.35, grp.end - grp.start + 0.35);
        let tempo = 1;
        let maxDurationSec: number | undefined;
        if (effectiveTtsDur > slotDur * 1.05) {
          tempo = Math.min(Math.min(1.35, maxTtsSpeed), Math.max(1.02, effectiveTtsDur / slotDur));
          if (effectiveTtsDur / tempo > slotDur + 0.15) {
            maxDurationSec = slotDur + 0.1;
          }
        }
        const bgVol = grp.explicitVolume !== undefined ? grp.explicitVolume : bgDefaultVol;
        const bgFinalDur = maxDurationSec ?? effectiveTtsDur / tempo;
        const bgTrimmed = maxDurationSec
          ? Math.max(0, Math.round((effectiveTtsDur / tempo - maxDurationSec) * 100) / 100)
          : undefined;
        scheduled.push({
          segmentIds: grp.segmentIds,
          startMs: Math.max(0, Math.round(grp.start * 1000)),
          filePath: grp.filePath,
          tempo: Math.round(tempo * 1000) / 1000,
          maxDurationSec,
          effectiveDurSec: bgFinalDur,
          fadeInSec: 0.025,
          fadeOutSec: maxDurationSec ? adjacentFadeSec : 0.06,
          volume: bgVol,
          isBackground: true,
          fit: {
            status: maxDurationSec ? 'clipped' : tempo > 1.25 ? 'sped' : 'fit',
            tempo: Math.round(tempo * 100) / 100,
            trimmedSec: bgTrimmed
          }
        });
        continue;
      }

      // Find next foreground group so background murmurs don't artificially constrain the main speaker
      let nextFgGrp: (typeof groups)[number] | undefined;
      for (let k = i + 1; k < groups.length; k++) {
        if (!isOverlappingBg[k]) {
          nextFgGrp = groups[k];
          break;
        }
      }

      // Never start before the previous foreground dubbed clip has finished (+ 50ms breathing room)
      const startSec = Math.max(grp.start, prevForegroundEndSec > 0 ? prevForegroundEndSec + 0.05 : 0);

      // Hard ceiling before the next foreground group starts (leave 70ms clean separation)
      const hardCeilingSec = nextFgGrp
        ? Math.max(startSec + 0.3, nextFgGrp.start - 0.07)
        : Math.max(totalDuration + 2, startSec + effectiveTtsDur);

      // Check waveform for trailing silence after grp.end so we don't needlessly speed up or cut off
      const silenceEndSec = this.findSilenceAllowanceAfter(
        peaks,
        totalDuration,
        grp.end,
        Math.min(hardCeilingSec, grp.end + 1.4),
        threshold
      );
      const preferredEndSec = Math.max(grp.end, silenceEndSec);
      const preferredSlotDur = Math.max(0.3, preferredEndSec - startSec);
      const hardSlotDur = Math.max(0.3, hardCeilingSec - startSec);

      let tempo = 1;
      let maxDurationSec: number | undefined;
      let finalDur = effectiveTtsDur;
      const softMaxTempo = Math.min(1.38, maxTtsSpeed);
      const softSlotFactor = Math.min(1.35, maxTtsSpeed);

      if (effectiveTtsDur <= preferredSlotDur) {
        tempo = 1;
        finalDur = effectiveTtsDur;
      } else if (effectiveTtsDur <= hardSlotDur * softSlotFactor) {
        const targetDur = Math.min(hardSlotDur, Math.max(preferredSlotDur, effectiveTtsDur / 1.18));
        tempo = Math.min(softMaxTempo, Math.max(1.02, effectiveTtsDur / targetDur));
        finalDur = effectiveTtsDur / tempo;
      } else {
        tempo = maxTtsSpeed;
        finalDur = Math.min(hardSlotDur, effectiveTtsDur / tempo);
        if (effectiveTtsDur / tempo > hardSlotDur + 0.04) {
          maxDurationSec = hardSlotDur;
        }
      }

      const tightPrev = prevForegroundEndSec > 0 && startSec - prevForegroundEndSec < 0.15;
      const tightNext = Boolean(nextFgGrp && nextFgGrp.start - (startSec + finalDur) < 0.16);
      const fadeInSec = tightPrev ? 0.025 : 0.018;
      const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;
      const finalVol =
        grp.explicitVolume !== undefined ? grp.explicitVolume : cueBackground ? 0.68 : 1.0;
      const trimmedSec = maxDurationSec
        ? Math.max(0, Math.round((effectiveTtsDur / tempo - maxDurationSec) * 100) / 100)
        : undefined;
      const fitStatus: DubFitInfo['status'] = maxDurationSec
        ? 'clipped'
        : tempo > 1.25
          ? 'sped'
          : 'fit';

      scheduled.push({
        segmentIds: grp.segmentIds,
        startMs: Math.max(0, Math.round(startSec * 1000)),
        filePath: grp.filePath,
        tempo: Math.round(tempo * 1000) / 1000,
        maxDurationSec,
        effectiveDurSec: finalDur,
        fadeInSec,
        fadeOutSec,
        volume: finalVol,
        isBackground: cueBackground || finalVol <= 0.65,
        fit: {
          status: fitStatus,
          tempo: Math.round(tempo * 100) / 100,
          trimmedSec
        }
      });

      prevForegroundEndSec = startSec + finalDur;
    }

    return scheduled.sort((a, b) => a.startMs - b.startMs);
  }

  async exportSrtFile(req: ExportSrtRequest): Promise<string | null> {
    const baseDir = req.projectId
      ? this.getProjectSubDir(req.projectId, 'exports')
      : this.getVideosRoot();
    const safeName = (req.defaultFileName || 'subtitles').replace(/[^a-zA-Z0-9._-]/g, '_');
    const saveResult = await dialog.showSaveDialog({
      title: 'SRT Altyazı Dosyasını Kaydet',
      defaultPath: path.join(baseDir, `${safeName}.srt`),
      filters: [{ name: 'SubRip Altyazı (*.srt)', extensions: ['srt'] }]
    });

    if (saveResult.canceled || !saveResult.filePath) {
      return null;
    }

    fs.writeFileSync(saveResult.filePath, req.content, 'utf-8');
    return saveResult.filePath;
  }

  private async resolveUvrCommand(): Promise<{ cmd: string; prefixArgs: string[] } | null> {
    const check = (cmd: string, args: string[]) =>
      new Promise<boolean>((resolve) => {
        execFile(cmd, args, (err) => resolve(!err));
      });

    if (await check('audio-separator', ['--version'])) {
      return { cmd: 'audio-separator', prefixArgs: [] };
    }
    const pyEntry = 'from audio_separator.utils.cli import main; main()';
    if (await check('py', ['-c', pyEntry, '--version'])) {
      return { cmd: 'py', prefixArgs: ['-c', pyEntry] };
    }
    if (await check('python', ['-c', pyEntry, '--version'])) {
      return { cmd: 'python', prefixArgs: ['-c', pyEntry] };
    }
    return null;
  }

  private mergeSpeechZones(
    ranges: Array<{ start: number; end: number }>,
    totalDuration: number,
    padSec = 0.5,
    mergeGapSec = 1.6
  ): Array<{ start: number; end: number }> {
    const cleaned = ranges
      .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
      .map((r) => ({
        start: Math.max(0, r.start - padSec),
        end: Math.min(totalDuration, r.end + padSec)
      }))
      .sort((a, b) => a.start - b.start);

    if (cleaned.length === 0) return [];
    const merged: Array<{ start: number; end: number }> = [cleaned[0]];
    for (let i = 1; i < cleaned.length; i++) {
      const cur = cleaned[i];
      const prev = merged[merged.length - 1];
      if (cur.start <= prev.end + mergeGapSec) {
        prev.end = Math.max(prev.end, cur.end);
      } else {
        merged.push({ ...cur });
      }
    }
    return merged;
  }

  private async runPythonInline(
    code: string,
    payload: unknown,
    signal?: AbortSignal
  ): Promise<boolean> {
    const execPy = (pyCmd: string) =>
      new Promise<boolean>((resolve) => {
        const child = spawn(pyCmd, ['-c', code], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
        this.activeChildProcess = child;
        const onAbort = () => {
          if (!child.killed) child.kill('SIGTERM');
          resolve(false);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        child.on('error', () => {
          signal?.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          resolve(false);
        });
        child.on('close', (exitCode) => {
          signal?.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          resolve(exitCode === 0);
        });
        try {
          child.stdin.write(JSON.stringify(payload));
          child.stdin.end();
        } catch {
          resolve(false);
        }
      });

    return (await execPy('py')) || (await execPy('python'));
  }

  async separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('UVR için kaynak medya dosyası bulunamadı.');
    }

    const uvrModel = (ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx').trim();
    const uvrMode = ConfigService.getStudioSettings().uvr.mode;
    const effectiveSpeechRanges = uvrMode === 'full' ? undefined : req.speechRanges;
    const stat = fs.statSync(req.sourceFilePath);
    const rangesFingerprint =
      effectiveSpeechRanges && effectiveSpeechRanges.length > 0
        ? `sel:${crypto
            .createHash('md5')
            .update(
              effectiveSpeechRanges
                .map((r) => `${Math.round(r.start * 10)}-${Math.round(r.end * 10)}`)
                .join(',')
            )
            .digest('hex')
            .slice(0, 12)}`
        : 'full';
    const cacheKey = crypto
      .createHash('md5')
      .update(`${req.sourceFilePath}:${stat.size}:${stat.mtimeMs}:${uvrModel}:${rangesFingerprint}`)
      .digest('hex')
      .slice(0, 14);

    const workDir = this.getProjectSubDir(req.projectId, 'uvr');
    const finalInstPath = path.join(workDir, `uvr_${cacheKey}_instrumental.mp3`);
    const finalVocalPath = path.join(workDir, `uvr_${cacheKey}_vocals.mp3`);

    if (
      fs.existsSync(finalInstPath) &&
      fs.statSync(finalInstPath).size > 0 &&
      fs.existsSync(finalVocalPath) &&
      fs.statSync(finalVocalPath).size > 0
    ) {
      this.emitProgress('uvr', 'UVR arka plan ve vokal kanalları önbellekten yüklendi.', 100);
      return { instrumentalPath: finalInstPath, vocalPath: finalVocalPath };
    }

    const uvrCmd = await this.resolveUvrCommand();
    if (!uvrCmd) {
      throw new Error(
        'UVR CLI (audio-separator) kurulu değil. Ayarlar > Sistem Bağımlılıkları bölümünden "Kur" butonuna basarak kurabilirsiniz.'
      );
    }

    const controller = this.beginJob();
    const { signal } = controller;
    const tmpDir = path.join(workDir, `uvr_tmp_${cacheKey}`);
    const modelsDir = path.join(this.getBaseWorkRoot(), '_uvr_models');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });

    const extractedWav = path.join(tmpDir, 'source_audio.wav');

    try {
      this.emitProgress('uvr', 'UVR: Videodan ses çıkarılıyor...', 8);
      await this.runFfmpegSimple(
        ['-y', '-i', req.sourceFilePath, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', extractedWav],
        signal
      );

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      const totalDur = await this.probeAudioDuration(extractedWav);
      const zones =
        effectiveSpeechRanges && effectiveSpeechRanges.length > 0 && totalDur > 0
          ? this.mergeSpeechZones(effectiveSpeechRanges, totalDur, 0.5, 1.6)
          : [];
      const speechTotalSec = zones.reduce((acc, z) => acc + (z.end - z.start), 0);
      const coverageRatio = totalDur > 0 ? speechTotalSec / totalDur : 1;

      // Use selective speech-zone UVR when dialogue covers < 88% of the video
      let useSelective = zones.length > 0 && coverageRatio < 0.88;
      let uvrInputWav = extractedWav;
      const speechOnlyWav = path.join(tmpDir, 'speech_only.wav');
      const manifestPath = path.join(tmpDir, 'zones_manifest.json');
      const processedPct = Math.max(1, Math.min(100, Math.round(coverageRatio * 100)));

      if (useSelective) {
        this.emitProgress(
          'uvr',
          `UVR: Sadece konuşma bölgeleri seçiliyor (%${processedPct} • ${zones.length} bölge)...`,
          16
        );
        const packPy = `
import sys, json, numpy as np, soundfile as sf
req = json.loads(sys.stdin.read())
data, sr = sf.read(req['src'], dtype='float32', always_2d=True)
total = data.shape[0]
guard = int(0.15 * sr)
silence = np.zeros((guard, data.shape[1]), dtype=np.float32)
parts = []
manifest = []
cursor = 0
for z in req['zones']:
    s = max(0, min(total, int(round(z['start'] * sr))))
    e = max(s, min(total, int(round(z['end'] * sr))))
    if e - s < int(0.1 * sr):
        continue
    parts.append(data[s:e])
    manifest.append({'origStart': s, 'origEnd': e, 'packedStart': cursor, 'packedEnd': cursor + (e - s)})
    cursor += (e - s)
    parts.append(silence)
    cursor += guard
if not parts:
    sys.exit(2)
packed = np.concatenate(parts, axis=0)
sf.write(req['out'], packed, sr, subtype='PCM_16')
with open(req['manifest'], 'w', encoding='utf-8') as f:
    json.dump({'sr': sr, 'zones': manifest}, f)
`;
        const packedOk = await this.runPythonInline(
          packPy,
          { src: extractedWav, out: speechOnlyWav, manifest: manifestPath, zones },
          signal
        );
        if (packedOk && fs.existsSync(speechOnlyWav) && fs.existsSync(manifestPath)) {
          uvrInputWav = speechOnlyWav;
        } else {
          useSelective = false;
        }
      }

      const useGpu = Boolean(ConfigService.get('useGpu'));
      this.emitProgress(
        'uvr',
        useSelective
          ? `UVR: Konuşma bölgeleri ayrıştırılıyor (%${processedPct} • ${uvrModel}${useGpu ? ' • GPU' : ' • CPU'})...`
          : `UVR: Arka plan ayrıştırılıyor (${uvrModel}${useGpu ? ' • GPU' : ' • CPU'})...`,
        24
      );

      const uvrOutDir = path.join(tmpDir, 'uvr_out');
      fs.mkdirSync(uvrOutDir, { recursive: true });
      const uvrArgs = [
        ...uvrCmd.prefixArgs,
        uvrInputWav,
        '--output_dir',
        uvrOutDir,
        '--output_format',
        useSelective ? 'wav' : 'mp3',
        '--model_file_dir',
        modelsDir,
        '--model_filename',
        uvrModel,
        ...(useGpu ? ['--use_autocast'] : [])
      ];

      await new Promise<void>((resolve, reject) => {
        const child = spawn(uvrCmd.cmd, uvrArgs, { windowsHide: true });
        this.activeChildProcess = child;
        let outputTail = '';
        let fakePct = 24;

        const onAbort = () => {
          if (!child.killed) child.kill('SIGTERM');
        };
        signal.addEventListener('abort', onAbort, { once: true });

        const handleOutput = (chunk: Buffer) => {
          const text = chunk.toString('utf-8');
          outputTail = (outputTail + text).slice(-1500);
          const pctMatch = text.match(/(\d{1,3})%/);
          if (pctMatch) {
            const rawPct = Math.min(100, Number(pctMatch[1]));
            const mapped = 24 + Math.round(rawPct * 0.64);
            this.emitProgress('uvr', `UVR: Arka plan ayrıştırılıyor (${rawPct}%)...`, mapped);
          } else if (fakePct < 86) {
            fakePct = Math.min(86, fakePct + 1);
            this.emitProgress('uvr', `UVR: Model çalışıyor (${uvrModel})...`, fakePct);
          }
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', (err) => {
          signal.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          reject(err);
        });

        child.on('close', (code) => {
          signal.removeEventListener('abort', onAbort);
          if (this.activeChildProcess === child) this.activeChildProcess = null;
          if (code === 0) {
            resolve();
          } else if (signal.aborted || child.killed) {
            reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
          } else {
            reject(new Error(`UVR ayrıştırma başarısız (kod ${code}): ${outputTail.slice(-260)}`));
          }
        });
      });

      const targetExt = useSelective ? '.wav' : '.mp3';
      const generated = fs
        .readdirSync(uvrOutDir)
        .filter((f) => f.toLowerCase().endsWith(targetExt))
        .sort((a, b) => {
          const aInst = a.toLowerCase().includes('instrumental') ? 0 : 1;
          const bInst = b.toLowerCase().includes('instrumental') ? 0 : 1;
          return aInst - bInst;
        });

      if (generated.length === 0) {
        throw new Error('UVR çıktı dosyası üretilemedi.');
      }

      const instFile = generated.find((f) => /instrumental/i.test(f)) || generated[0];
      const vocalFile =
        generated.find((f) => /vocal/i.test(f) && f !== instFile) ||
        generated.find((f) => f !== instFile);
      const generatedPath = path.join(uvrOutDir, instFile);
      const generatedVocalPath = vocalFile ? path.join(uvrOutDir, vocalFile) : null;

      if (useSelective) {
        this.emitProgress(
          'uvr',
          'UVR: Konuşma bölgeleri orijinal ses efektleriyle yumuşak geçişle birleştiriliyor...',
          91
        );
        const splicedWav = path.join(tmpDir, 'spliced_inst.wav');
        const splicedVocalWav = path.join(tmpDir, 'spliced_vocal.wav');
        const splicePy = `
import sys, json, numpy as np, soundfile as sf
req = json.loads(sys.stdin.read())
orig, sr = sf.read(req['orig'], dtype='float32', always_2d=True)
sep, sr2 = sf.read(req['sep'], dtype='float32', always_2d=True)
sep_vocal = None
if req.get('sepVocal'):
    sep_vocal, _ = sf.read(req['sepVocal'], dtype='float32', always_2d=True)
with open(req['manifest'], 'r', encoding='utf-8') as f:
    manifest = json.load(f)['zones']
out = orig.copy()
out_vocal = np.zeros_like(orig) if sep_vocal is not None else None
fade_len = int(0.08 * sr)
for z in manifest:
    os_i, oe_i = z['origStart'], z['origEnd']
    ps_i, pe_i = z['packedStart'], z['packedEnd']
    length = min(oe_i - os_i, pe_i - ps_i, sep.shape[0] - ps_i, out.shape[0] - os_i)
    if length <= 0:
        continue
    seg_orig = orig[os_i:os_i + length]
    seg_sep = sep[ps_i:ps_i + length]
    w = np.ones((length, 1), dtype=np.float32)
    fl = min(fade_len, length // 3)
    if fl > 1:
        t = np.linspace(0.0, np.pi, fl, dtype=np.float32)[:, None]
        ramp = 0.5 - 0.5 * np.cos(t)
        w[:fl] = ramp
        w[-fl:] = ramp[::-1]
    out[os_i:os_i + length] = seg_orig * (1.0 - w) + seg_sep * w
    if out_vocal is not None and sep_vocal is not None:
        vlen = min(length, sep_vocal.shape[0] - ps_i)
        if vlen > 0:
            out_vocal[os_i:os_i + vlen] = sep_vocal[ps_i:ps_i + vlen] * w[:vlen]
sf.write(req['out'], out, sr, subtype='PCM_16')
if out_vocal is not None and req.get('outVocal'):
    sf.write(req['outVocal'], out_vocal, sr, subtype='PCM_16')
`;
        const splicedOk = await this.runPythonInline(
          splicePy,
          {
            orig: extractedWav,
            sep: generatedPath,
            sepVocal: generatedVocalPath,
            manifest: manifestPath,
            out: splicedWav,
            outVocal: generatedVocalPath ? splicedVocalWav : null
          },
          signal
        );
        if (!splicedOk || !fs.existsSync(splicedWav)) {
          throw new Error('UVR seçici ses birleştirme başarısız oldu.');
        }

        this.emitProgress('uvr', 'UVR arka plan ve vokal kanalları MP3 olarak kaydediliyor...', 96);
        await this.runFfmpegSimple(
          ['-y', '-i', splicedWav, '-c:a', 'libmp3lame', '-b:a', '192k', finalInstPath],
          signal
        );
        if (generatedVocalPath && fs.existsSync(splicedVocalWav)) {
          await this.runFfmpegSimple(
            ['-y', '-i', splicedVocalWav, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', finalVocalPath],
            signal
          );
        }
      } else {
        fs.copyFileSync(generatedPath, finalInstPath);
        if (generatedVocalPath && fs.existsSync(generatedVocalPath)) {
          try {
            await this.runFfmpegSimple(
              ['-y', '-i', generatedVocalPath, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', finalVocalPath],
              signal
            );
          } catch {
            fs.copyFileSync(generatedVocalPath, finalVocalPath);
          }
        }
      }

      const savedVocalPath =
        fs.existsSync(finalVocalPath) && fs.statSync(finalVocalPath).size > 0
          ? finalVocalPath
          : undefined;

      this.emitProgress(
        'uvr',
        savedVocalPath ? 'UVR arka plan ve vokal kanalları hazır.' : 'UVR arka plan kanalı hazır.',
        100
      );
      return {
        instrumentalPath: finalInstPath,
        ...(savedVocalPath ? { vocalPath: savedVocalPath } : {}),
        selectiveMode: useSelective,
        processedPct: useSelective ? processedPct : 100
      };
    } finally {
      this.endJob(controller);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  async exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('Kaynak video dosyası bulunamadı.');
    }
    if (req.mixMode === 'instrumental') {
      if (!req.instrumentalPath || !fs.existsSync(req.instrumentalPath)) {
        throw new Error('Arka plan müziği dışa aktarımı için önce UVR adımını çalıştırmalısınız.');
      }
    } else if (req.mixMode === 'vocal') {
      if (!req.vocalPath || !fs.existsSync(req.vocalPath)) {
        throw new Error('Vokal kanalı dışa aktarımı için önce UVR adımını çalıştırmalısınız.');
      }
    } else if (req.mixMode !== 'original' && (!req.dubTrackPath || !fs.existsSync(req.dubTrackPath))) {
      throw new Error('Dışa aktarmak için önce dublaj kanalını üretmelisiniz.');
    }

    const baseDir = this.getProjectSubDir(req.projectId, 'exports');
    const safeName = (req.defaultFileName || 'dubai_export').replace(/[^a-zA-Z0-9._-]/g, '_');
    const saveResult = await dialog.showSaveDialog({
      title: 'Dublajlı Videoyu Kaydet',
      defaultPath: path.join(baseDir, `${safeName}_dubbed.mp4`),
      filters: [{ name: 'MP4 Video', extensions: ['mp4'] }]
    });

    if (saveResult.canceled || !saveResult.filePath) {
      return null;
    }

    const probe = await this.inspectMedia(req.sourceFilePath);
    const outPath = saveResult.filePath;
    const useGpu = Boolean(ConfigService.get('useGpu'));
    const videoArgs =
      probe.videoCodec === 'h264'
        ? ['-c:v', 'copy']
        : useGpu
          ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '22', '-pix_fmt', 'yuv420p']
          : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p'];

    let args: string[];
    if (req.mixMode === 'original') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-map',
        '0:v:0',
        ...(probe.hasAudio ? ['-map', '0:a:0'] : []),
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'vocal') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.vocalPath!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'instrumental') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.instrumentalPath!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'dubbed' || !probe.hasAudio) {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.dubTrackPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        // Pad short dialogue with silence so -shortest stops at the video end.
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.instrumentalPath && fs.existsSync(req.instrumentalPath)) {
      // Studio-grade mix: UVR Instrumental (music + SFX, zero original vocals) + Dubbed track
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.instrumentalPath,
        '-i',
        req.dubTrackPath,
        '-filter_complex',
        '[1:a]volume=0.9[inst];[2:a]volume=1.0[dub];[inst][dub]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.dubTrackPath,
        '-filter_complex',
        '[0:a]volume=0.22[orig];[1:a]volume=1.0[dub];[orig][dub]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    }

    this.emitProgress('export', 'Dublajlı video dışa aktarılıyor...', 5);
    await this.runFfmpegWithProgress(args, probe.duration, 'export', 'Dublajlı video dışa aktarılıyor...');
    this.emitProgress('export', 'Video dışa aktarıldı.', 100);
    return outPath;
  }

  private async mixSegmentsIntoTrack(
    clips: Array<{
      startMs: number;
      filePath: string;
      tempo?: number;
      maxDurationSec?: number;
      effectiveDurSec?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
      volume?: number;
      isBackground?: boolean;
    }>,
    outputPath: string,
    workDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (clips.length === 0) {
      throw new Error('Mikslenecek ses klibi yok.');
    }

    const chunkSize = 35;
    if (clips.length <= chunkSize) {
      this.emitProgress('dub', 'Dublaj kanalı birleştiriliyor...', 90);
      await this.runAmixChunk(clips, outputPath, workDir, 'final', false, signal);
      return;
    }

    const totalChunks = Math.ceil(clips.length / chunkSize);
    const chunkFiles: Array<{
      startMs: number;
      filePath: string;
      tempo?: number;
      maxDurationSec?: number;
      effectiveDurSec?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
      volume?: number;
      isBackground?: boolean;
    }> = [];

    for (let i = 0; i < clips.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      const chunkIdx = Math.floor(i / chunkSize) + 1;
      const pct = 85 + Math.round((chunkIdx / (totalChunks + 1)) * 11);
      this.emitProgress('dub', `Dublaj miksleniyor (parça ${chunkIdx}/${totalChunks})...`, pct);

      const slice = clips.slice(i, i + chunkSize);
      const chunkBaseMs = slice[0].startMs;
      // Use relative offsets inside each chunk so FFmpeg doesn't encode minutes of leading silence
      const relativeSlice = slice.map((c) => ({
        startMs: Math.max(0, c.startMs - chunkBaseMs),
        filePath: c.filePath,
        tempo: c.tempo,
        maxDurationSec: c.maxDurationSec,
        effectiveDurSec: c.effectiveDurSec,
        fadeInSec: c.fadeInSec,
        fadeOutSec: c.fadeOutSec,
        volume: c.volume,
        isBackground: c.isBackground
      }));
      const chunkOut = path.join(workDir, `chunk_${i}.wav`);
      await this.runAmixChunk(relativeSlice, chunkOut, workDir, `chunk_${i}`, true, signal);
      chunkFiles.push({ startMs: chunkBaseMs, filePath: chunkOut });
    }

    this.emitProgress('dub', 'Final dublaj kanalı oluşturuluyor...', 96);
    await this.runAmixChunk(chunkFiles, outputPath, workDir, 'final_merge', false, signal);

    // Clean up temporary WAV chunks
    for (const c of chunkFiles) {
      try {
        if (fs.existsSync(c.filePath)) fs.unlinkSync(c.filePath);
      } catch {
        // ignore cleanup errors
      }
    }
  }

  private async runAmixChunk(
    clips: Array<{
      startMs: number;
      filePath: string;
      tempo?: number;
      maxDurationSec?: number;
      effectiveDurSec?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
      volume?: number;
      isBackground?: boolean;
    }>,
    outputPath: string,
    workDir: string,
    tag: string,
    asWav: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    const args: string[] = ['-y'];
    const filterLines: string[] = [];
    const labels: string[] = [];
    const isFinalMerge = tag === 'final_merge';

    clips.forEach((clip, idx) => {
      args.push('-i', clip.filePath);
      const chain: string[] = [];

      // Trim dead leading & trailing silence from individual TTS clips (not merged WAV chunks)
      if (!isFinalMerge) {
        chain.push(
          'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-42dB',
          'areverse',
          'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-46dB',
          'areverse'
        );
      }

      if (clip.tempo && clip.tempo > 1.01) {
        const clampedTempo = Math.min(2.0, Math.max(0.5, clip.tempo));
        chain.push(`atempo=${clampedTempo.toFixed(3)}`);
      }

      if (clip.maxDurationSec && clip.maxDurationSec > 0.15) {
        const dur = clip.maxDurationSec;
        chain.push(`atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS`);
      }

      if (!isFinalMerge) {
        const clipDur = clip.maxDurationSec ?? clip.effectiveDurSec ?? 0;
        const fadeIn = Math.min(clip.fadeInSec ?? 0.018, clipDur > 0 ? clipDur * 0.2 : 0.025);
        if (fadeIn >= 0.008) {
          chain.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}:curve=qsin`);
        }
        if (clipDur > 0.18) {
          const fadeOut = Math.min(clip.fadeOutSec ?? 0.045, clipDur * 0.25);
          const fadeStart = Math.max(0, clipDur - fadeOut);
          if (fadeOut >= 0.012) {
            chain.push(`afade=t=out:st=${fadeStart.toFixed(3)}:d=${fadeOut.toFixed(3)}:curve=qsin`);
          }
        }
      }

      if (clip.isBackground && !isFinalMerge) {
        // Subtle cinema background depth EQ so overlapping background voices sit behind the lead voice
        chain.push('highpass=f=180,lowpass=f=4800');
      }

      if (clip.volume !== undefined && Math.abs(clip.volume - 1) > 0.02) {
        chain.push(`volume=${clip.volume.toFixed(2)}`);
      }

      if (clip.startMs > 0) {
        chain.push(`adelay=${clip.startMs}|${clip.startMs}`);
      }

      if (chain.length > 0) {
        filterLines.push(`[${idx}:a]${chain.join(',')}[a${idx}]`);
        labels.push(`[a${idx}]`);
      } else {
        labels.push(`[${idx}:a]`);
      }
    });

    if (clips.length === 1) {
      if (filterLines.length > 0) {
        const scriptPath = path.join(workDir, `filter_${tag}.txt`);
        fs.writeFileSync(scriptPath, `${filterLines.join(';\n')}`, 'utf-8');
        args.push('-filter_complex_script', scriptPath, '-map', labels[0]);
      }
    } else {
      filterLines.push(
        `${labels.join('')}amix=inputs=${clips.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100[out]`
      );
      const scriptPath = path.join(workDir, `filter_${tag}.txt`);
      fs.writeFileSync(scriptPath, filterLines.join(';\n'), 'utf-8');
      args.push('-filter_complex_script', scriptPath, '-map', '[out]');
    }

    if (asWav) {
      args.push('-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', outputPath);
    } else {
      args.push('-c:a', 'libmp3lame', '-b:a', '192k', outputPath);
    }

    await this.runFfmpegSimple(args, signal);
  }

  private runFfmpegSimple(args: string[], signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        return;
      }

      const child = spawn('ffmpeg', args, { windowsHide: true });
      this.activeChildProcess = child;
      let stderrTail = '';

      const onAbort = () => {
        if (!child.killed) child.kill('SIGTERM');
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-1200);
      });

      child.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        if (this.activeChildProcess === child) this.activeChildProcess = null;
        reject(err);
      });

      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (this.activeChildProcess === child) this.activeChildProcess = null;
        if (code === 0) {
          resolve();
        } else if (signal?.aborted || child.killed) {
          reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        } else {
          reject(new Error(`FFmpeg miks hatası (kod ${code}): ${stderrTail.slice(-260)}`));
        }
      });
    });
  }

  private runFfmpegWithProgress(
    args: string[],
    totalDurationSec: number,
    stage: string,
    label: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('ffmpeg', args, { windowsHide: true });
      this.activeChildProcess = child;
      let stderrTail = '';

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        const match = text.match(/out_time_us=(\d+)/);
        if (match && totalDurationSec > 0) {
          const outSec = Number(match[1]) / 1_000_000;
          const pct = Math.min(98, Math.max(5, Math.round((outSec / totalDurationSec) * 100)));
          this.emitProgress(stage, label, pct);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-1200);
      });

      child.on('error', (err) => {
        if (this.activeChildProcess === child) this.activeChildProcess = null;
        reject(err);
      });
      child.on('close', (code) => {
        if (this.activeChildProcess === child) this.activeChildProcess = null;
        if (code === 0) {
          resolve();
        } else if (child.killed) {
          reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        } else {
          reject(new Error(`FFmpeg işlemi başarısız oldu (kod ${code}): ${stderrTail.slice(-260)}`));
        }
      });
    });
  }

  private cleanSubtitleText(raw: string): string {
    return (raw || '')
      .replace(/<[^>]+>/g, '')
      .replace(/\\\{\{\}[^}]*\}/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private parseSrt(raw: string): SubtitleSegmentDTO[] {
    const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const blocks = normalized.split(/\n{2,}/);
    const rawSegments: SubtitleSegmentDTO[] = [];

    for (const block of blocks) {
      const lines = block
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      if (lines.length < 2) continue;

      const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeLineIdx === -1) continue;

      const timeMatch = lines[timeLineIdx].match(
        /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/
      );
      if (!timeMatch) continue;

      const start = this.parseSrtTime(timeMatch[1]);
      const end = this.parseSrtTime(timeMatch[2]);
      const text = this.cleanSubtitleText(lines.slice(timeLineIdx + 1).join(' '));

      if (!text) continue;

      rawSegments.push({
        id: `seg-${rawSegments.length + 1}-${Date.now()}`,
        start: Math.round(start * 100) / 100,
        end: Math.round(Math.max(end, start + 0.4) * 100) / 100,
        speaker: 'Konuşmacı 1',
        originalText: text,
        translatedText: '',
        voice: 'nova',
        status: 'draft'
      });
    }

    // Filter out letter-by-letter ASS karaoke / title-card animation runs (>= 4 consecutive 1-char lines)
    const dropIndices = new Set<number>();
    let runStart = -1;
    for (let i = 0; i <= rawSegments.length; i++) {
      const isSingleChar = i < rawSegments.length && rawSegments[i].originalText.length <= 1;
      if (isSingleChar) {
        if (runStart === -1) runStart = i;
      } else {
        if (runStart !== -1 && i - runStart >= 4) {
          for (let j = runStart; j < i; j++) dropIndices.add(j);
        }
        runStart = -1;
      }
    }

    const segments = rawSegments.filter((_s, idx) => !dropIndices.has(idx));
    return segments.map((s, idx) => ({ ...s, id: `seg-${idx + 1}-${Date.now()}` }));
  }

  private parseSrtTime(ts: string): number {
    const [hms, msStr] = ts.replace('.', ',').split(',');
    const [h, m, s] = hms.split(':').map(Number);
    const ms = Number((msStr || '0').padEnd(3, '0').slice(0, 3));
    return h * 3600 + m * 60 + s + ms / 1000;
  }
}
