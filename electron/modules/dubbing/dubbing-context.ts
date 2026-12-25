import { app, shell, type WebContents } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { isAbortLikeError } from '../../../shared/error-format';
import { ConfigService, type VoiceprintScope } from '../../services/config.service';
import { GptService, RateLimitError, type AnalyzedLineResult } from '../../services/gpt.service';
import { llmTraceService } from '../../services/llm-trace.service';
import type { SeriesBrainService } from '../../services/series-brain.service';
import { VoiceCalibrationService } from '../../services/voice-calibration.service';
import { writeTextAtomically } from '../atomic-file';
import {
  execFilePromise,
  type PipelineProgressEvent,
  type SubtitleSegmentDTO,
  type TranslatedSegmentDTO
} from './dubbing.types';

export function resolveVoiceprintsPath(
  videosRoot: string,
  seriesId?: string,
  projectId?: string,
  scope: VoiceprintScope = 'project'
): string | null {
  if (scope === 'off') return null;
  const project = projectId?.trim();
  const series = seriesId?.trim();
  if (series && (scope === 'series' || !project)) {
    const safeSeries = series.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(videosRoot, '.dubai-work', '_series_brain', safeSeries, 'voiceprints.json');
  }
  if (project) {
    const safeProj = project.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(videosRoot, '.dubai-work', 'projects', safeProj, 'voiceprints.json');
  }
  return path.join(videosRoot, 'voiceprints.json');
}

export class DubbingContext {
  readonly gptService = new GptService();
  readonly voiceCalibrationService: VoiceCalibrationService;
  readonly seriesBrainService?: SeriesBrainService;
  readonly webContents: WebContents;
  private activeAbortController: AbortController | null = null;
  activeChildProcess: ChildProcess | null = null;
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
  }

  getVideosRoot(): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  getProjectsRoot(): string {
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
      const index = JSON.parse(fs.readFileSync(idxPath, 'utf-8'));
      if (!index || typeof index !== 'object' || Array.isArray(index)) return {};
      const folders = index.projectFolders;
      return {
        activeProjectId: typeof index.activeProjectId === 'string' ? index.activeProjectId : undefined,
        projectOrder: Array.isArray(index.projectOrder) ? index.projectOrder.filter((id: unknown) => typeof id === 'string') : [],
        projectFolders: Object.assign(Object.create(null), Object.fromEntries(
          Object.entries(folders && typeof folders === 'object' && !Array.isArray(folders) ? folders : {})
            .filter(([, folder]) => typeof folder === 'string' && /^[a-zA-Z0-9_-]+$/.test(folder))
        ))
      };
    } catch (error) {
      console.warn('[Dubbing] Could not read workspace index. Recovering from project files.', error);
      return {};
    }
  }

  sanitizeProjectSlug(name: string): string {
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

  resolveProjectFolderName(projectId: string, projectName?: string): string {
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

  ensureProjectStructure(projectId: string, projectName?: string): string {
    const folderName = this.resolveProjectFolderName(projectId, projectName);
    const projectDir = path.join(this.getProjectsRoot(), folderName);
    fs.mkdirSync(projectDir, { recursive: true });
    for (const sub of ['preview', 'dubs', 'uvr', 'exports']) {
      fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
    }
    return projectDir;
  }

  getProjectSubDir(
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
      if (!Array.isArray(parsed?.projects)) return false;
      const projects = parsed.projects;
      const prevIdx = this.readWorkspaceIndex();
      const projectFolders: Record<string, string> = Object.assign(Object.create(null), prevIdx.projectFolders);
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
        writeTextAtomically(
          path.join(projectDir, 'project.json'),
          JSON.stringify(proj, null, 2)
        );
      }

      // Prune stale folder mappings for deleted projects
      const activeIds = new Set(projectOrder);
      for (const key of Object.keys(projectFolders)) {
        if (!activeIds.has(key)) {
          delete projectFolders[key];
        }
      }

      writeTextAtomically(
        this.getWorkspaceIndexPath(),
        JSON.stringify(
          {
            activeProjectId: parsed.activeProjectId || projectOrder[0] || null,
            projectOrder,
            projectFolders
          },
          null,
          2
        )
      );
      return true;
    } catch (error) {
      console.error('[Dubbing] Could not save workspace', error);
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
          if (typeof proj?.id === 'string' && typeof proj['name'] === 'string' &&
              Array.isArray(proj['mediaAssets']) && Array.isArray(proj['segments']) &&
              [...proj['mediaAssets'], ...proj['segments']].every((item) => item && typeof item.id === 'string')) {
            loadedById.set(proj.id, proj as { id: string; [key: string]: unknown });
          }
        } catch (error) {
          console.warn('[Dubbing] Could not read project', pjPath, error);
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
          activeProjectId: ordered.some(({ id }) => id === idx.activeProjectId) ? idx.activeProjectId : ordered[0]?.id,
          projects: ordered
        });
      }

      // Backward-compatible migration from legacy .dubai-work/workspace_state.json
      const legacyPath = path.join(this.getBaseWorkRoot(), 'workspace_state.json');
      if (fs.existsSync(legacyPath)) {
        const raw = fs.readFileSync(legacyPath, 'utf-8');
        return this.saveWorkspaceState(raw) ? raw : null;
      }

      return null;
    } catch (error) {
      console.error('[Dubbing] Could not load workspace', error);
      throw error;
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

  waitIfPaused(signal: AbortSignal): Promise<void> {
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

  hasActiveJob(): boolean {
    return this.activeAbortController !== null;
  }

  beginJob(): AbortController {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.isPaused = false;
    this.pauseResumeResolvers = [];
    const controller = new AbortController();
    this.activeAbortController = controller;
    return controller;
  }

  endJob(controller: AbortController): void {
    this.isPaused = false;
    const resolvers = this.pauseResumeResolvers.splice(0);
    resolvers.forEach((r) => r());
    if (this.activeAbortController === controller) {
      this.activeAbortController = null;
    }
  }

  isAbortError(err: unknown): boolean {
    return isAbortLikeError(err);
  }

  sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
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

  isModerationError(err: unknown): boolean {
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

  isTransientNetworkError(err: unknown): boolean {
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

  async runWithRateLimitRetry<T>(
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

  emitProgress(stage: string, label: string, progress: number, paused?: boolean): void {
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

  emitTranslationBatch(batch: TranslatedSegmentDTO[]): void {
    if (batch.length > 0 && !this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:translationBatch', batch);
    }
  }

  emitAnalysisBatch(batch: AnalyzedLineResult[]): void {
    if (batch.length > 0 && !this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:analysisBatch', batch);
    }
  }

  getBaseWorkRoot(): string {
    const root = path.join(this.getVideosRoot(), '.dubai-work');
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  getWorkDir(projectId: string): string {
    return this.ensureProjectStructure(projectId);
  }

  getSharedTtsCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_tts_cache');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getWaveformCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_waveforms');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getSpeakerModelsDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_speaker_models');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getVoiceprintsPath(
    seriesId?: string,
    projectId?: string,
    scope: VoiceprintScope = 'project'
  ): string | null {
    if (scope === 'off') return null;
    const vpPath = resolveVoiceprintsPath(this.getVideosRoot(), seriesId, projectId, scope);
    if (!vpPath) return null;
    const dir = path.dirname(vpPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return vpPath;
  }

  getVoiceVectorsCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_vectors');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async probeAudioDuration(filePath: string): Promise<number> {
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

  runFfmpegSimple(args: string[], signal?: AbortSignal): Promise<void> {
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

  runFfmpegWithProgress(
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

  cleanSubtitleText(raw: string): string {
    return (raw || '')
      .replace(/<[^>]+>/g, '')
      .replace(/\\\{\{\}[^}]*\}/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  parseSrt(raw: string): SubtitleSegmentDTO[] {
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

  parseSrtTime(ts: string): number {
    const [hms, msStr] = ts.replace('.', ',').split(',');
    const [h, m, s] = hms.split(':').map(Number);
    const ms = Number((msStr || '0').padEnd(3, '0').slice(0, 3));
    return h * 3600 + m * 60 + s + ms / 1000;
  }

  formatSrtTime(seconds: number): string {
    const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const hrs = Math.floor(safe / 3600);
    const mins = Math.floor((safe % 3600) / 60);
    const secs = Math.floor(safe % 60);
    const ms = Math.floor((safe % 1) * 1000);
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }
}
