import { app, dialog, ipcMain, WebContents } from 'electron';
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
  RateLimitError
} from './gpt.service';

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
  status: 'draft' | 'translated' | 'dubbed';
}

export interface AnalyzeCharactersRequest {
  segments: Array<{ id: string; text: string; start: number; end: number }>;
}

export interface TranslateRequest {
  segments: Array<{ id: string; originalText: string; start: number; end: number }>;
  sourceLang: string;
  targetLang: string;
}

export interface TranslatedSegmentDTO {
  id: string;
  translatedText: string;
}

export interface SynthesizeDubRequest {
  projectId: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    translatedText: string;
    voice: string;
    speakingStyle?: string;
  }>;
  duration: number;
}

export interface SynthesizeDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
}

export interface SeparateVocalsRequest {
  projectId: string;
  sourceFilePath: string;
}

export interface SeparateVocalsResult {
  instrumentalPath: string;
}

export interface ExportVideoRequest {
  projectId: string;
  sourceFilePath: string;
  dubTrackPath: string;
  instrumentalPath?: string;
  mixMode: 'original' | 'mix' | 'dubbed';
  defaultFileName: string;
}

export interface ExportSrtRequest {
  content: string;
  defaultFileName: string;
}

export interface PipelineProgressEvent {
  stage: string;
  label: string;
  progress: number;
  paused?: boolean;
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
  private readonly webContents: WebContents;
  private activeAbortController: AbortController | null = null;
  private activeChildProcess: ChildProcess | null = null;
  private isPaused = false;
  private pauseResumeResolvers: Array<() => void> = [];
  private lastProgress: PipelineProgressEvent = { stage: '', label: '', progress: 0 };

  constructor(webContents: WebContents) {
    this.webContents = webContents;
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
    ipcMain.handle('separateVocals', (_e, req: SeparateVocalsRequest) => this.separateVocals(req));
    ipcMain.handle('exportDubbedVideo', (_e, req: ExportVideoRequest) => this.exportDubbedVideo(req));
    ipcMain.handle('exportSrtFile', (_e, req: ExportSrtRequest) => this.exportSrtFile(req));
    ipcMain.handle('cancelPipeline', () => this.cancelPipeline());
    ipcMain.handle('pausePipeline', () => this.pausePipeline());
    ipcMain.handle('resumePipeline', () => this.resumePipeline());
    ipcMain.handle('saveWorkspaceState', (_e, json: string) => this.saveWorkspaceState(json));
    ipcMain.handle('loadWorkspaceState', () => this.loadWorkspaceState());
  }

  saveWorkspaceState(json: string): boolean {
    try {
      const statePath = path.join(this.getBaseWorkRoot(), 'workspace_state.json');
      fs.writeFileSync(statePath, json, 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  loadWorkspaceState(): string | null {
    try {
      const statePath = path.join(this.getBaseWorkRoot(), 'workspace_state.json');
      if (!fs.existsSync(statePath)) return null;
      return fs.readFileSync(statePath, 'utf-8');
    } catch {
      return null;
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

  private isTransientNetworkError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    return (
      msg.includes('in_flight_budget_exhausted') ||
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
          let remainingSec = Math.min(15, 3 * (attempt + 1));
          while (remainingSec > 0) {
            this.emitProgress(
              stage,
              `Bağlantı koptu (ECONNRESET) — ${remainingSec} sn sonra yeniden deneniyor (${attempt + 1}/${maxRetries})...`,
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
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    const root = path.join(base, '.dubai-work');
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  private getWorkDir(projectId: string): string {
    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(this.getBaseWorkRoot(), safeProject);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getSharedTtsCacheDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_tts_cache');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async inspectMedia(filePath: string): Promise<MediaProbeResult> {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Medya dosyası diskte bulunamadı.');
    }

    const stat = fs.statSync(filePath);
    const { stdout } = await execFilePromise(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { encoding: 'utf-8', maxBuffer: 15 * 1024 * 1024 }
    );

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

    const workDir = this.getWorkDir(projectId);
    const previewPath = path.join(workDir, `preview_${hash}.mp4`);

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

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    const valid = req.segments.filter((s) => s.text.trim().length > 0);
    if (valid.length === 0) {
      throw new Error('Analiz edilecek altyazı segmenti bulunamadı.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    const batchSize = 30;
    const totalBatches = Math.ceil(valid.length / batchSize);
    const knownCharacters: CharacterProfile[] = [];
    const allResults: AnalyzedLineResult[] = [];

    try {
      for (let i = 0; i < totalBatches; i++) {
        await this.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const slice = valid.slice(i * batchSize, (i + 1) * batchSize);
        const pct = Math.round((i / totalBatches) * 90) + 5;
        this.emitProgress(
          'analyze',
          `Karakterler & konuşma tonları analiz ediliyor (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, valid.length)} / ${valid.length})...`,
          pct
        );

        const res = await this.runWithRateLimitRetry(
          () => this.gptService.analyzeCharactersBatch(slice, knownCharacters, signal),
          'analyze',
          pct,
          signal
        );

        for (const c of res.characters) {
          if (!knownCharacters.some((k) => k.name.toLowerCase() === c.name.toLowerCase())) {
            knownCharacters.push(c);
          }
        }
        allResults.push(...res.lines);
        this.emitAnalysisBatch(res.lines);
      }

      this.emitProgress(
        'analyze',
        `${knownCharacters.length} karakter ve ${allResults.length} satır tonu belirlendi.`,
        100
      );
      return allResults;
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
    const batchSize = 20;
    const totalBatches = Math.ceil(validSegments.length / batchSize);
    const translated: TranslatedSegmentDTO[] = [];

    try {
      for (let i = 0; i < totalBatches; i++) {
        await this.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const slice = validSegments.slice(i * batchSize, (i + 1) * batchSize);
        const pct = Math.round((i / totalBatches) * 90) + 5;
        this.emitProgress(
          'translate',
          `Altyazılar çevriliyor (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, validSegments.length)} / ${validSegments.length})...`,
          pct
        );

        const map = await this.runWithRateLimitRetry(
          () =>
            this.gptService.translateBatch(
              slice.map((s) => ({
                id: s.id,
                text: s.originalText,
                start: s.start,
                end: s.end
              })),
              req.sourceLang,
              req.targetLang,
              signal
            ),
          'translate',
          pct,
          signal
        );

        const batchResult: TranslatedSegmentDTO[] = [];
        for (const seg of slice) {
          if (map[seg.id]) {
            const dto = { id: seg.id, translatedText: map[seg.id] };
            translated.push(dto);
            batchResult.push(dto);
          }
        }
        this.emitTranslationBatch(batchResult);
      }

      this.emitProgress('translate', 'Çeviri tamamlandı.', 100);
      return translated;
    } finally {
      this.endJob(controller);
    }
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    const targets = req.segments.filter((s) => s.translatedText.trim().length > 0);
    if (targets.length === 0) {
      throw new Error('Dublaj üretmek için önce çevrilmiş altyazı segmentleri gerekir.');
    }

    const controller = this.beginJob();
    const { signal } = controller;
    const workDir = this.getWorkDir(req.projectId);
    const cacheDir = this.getSharedTtsCacheDir();

    const { isFreeModel, cacheSalt } = this.gptService.getActiveTtsSignature();
    const concurrency = isFreeModel ? 1 : 2;
    const paceDelayMs = isFreeModel ? 3200 : 0;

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

    const synthesized: Array<{ id: string; startMs: number; filePath: string }> = [];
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
          if (index >= targets.length) break;
          const seg = targets[index];
          if (!seg) break;
          const text = seg.translatedText.trim();
          const style = (seg.speakingStyle || '').trim();

          const exactHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}|${seg.voice}|${style}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const legacyHash = crypto
            .createHash('md5')
            .update(`${cacheSalt}|${seg.voice}|${text}`)
            .digest('hex')
            .slice(0, 16);
          const textKey = crypto
            .createHash('md5')
            .update(`${seg.voice}|${text}`)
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

          const pctBefore = 5 + Math.round((completed / targets.length) * 75);

          if (!isCached) {
            let synthesizedOk = false;
            try {
              await this.runWithRateLimitRetry(
                () => this.gptService.synthesizeSpeech(text, seg.voice, outFile, signal, style),
                'dub',
                pctBefore,
                signal
              );
              synthesizedOk = true;
            } catch (err) {
              if (this.isModerationError(err)) {
                // Retry once without speakingStyle (e.g. "Speak angry" can trigger safety filter)
                if (style) {
                  try {
                    await this.runWithRateLimitRetry(
                      () => this.gptService.synthesizeSpeech(text, seg.voice, outFile, signal, ''),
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
                  console.warn(`[DubAI] İçerik filtresi nedeniyle atlandı (${seg.id}): ${text}`);
                  completed++;
                  const pctSkip = 5 + Math.round((completed / targets.length) * 75);
                  this.emitProgress(
                    'dub',
                    `Dublaj (${completed}/${targets.length}) — 1 satır filtre nedeniyle atlandı`,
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
            if (paceDelayMs > 0 && cursor < targets.length) {
              await this.sleepCancellable(paceDelayMs, signal);
            }
          } else if (!textIndex[textKey]) {
            textIndex[textKey] = path.basename(outFile);
            saveTextIndex();
          }

          synthesized.push({
            id: seg.id,
            startMs: Math.max(0, Math.round(seg.start * 1000)),
            filePath: outFile
          });

          completed++;
          const pct = 5 + Math.round((completed / targets.length) * 75);
          this.emitProgress(
            'dub',
            `Dublaj sesleri sentezleniyor (${completed}/${targets.length}${isCached ? ' • önbellek' : ''})...`,
            pct
          );
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      synthesized.sort((a, b) => a.startMs - b.startMs);

      this.emitProgress('dub', 'Dublaj kanalı zaman kodlarına miksleniyor...', 84);
      const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}.mp3`);
      await this.mixSegmentsIntoTrack(synthesized, dubTrackPath, workDir, signal);

      this.emitProgress('dub', 'Dublaj kanalı hazır.', 100);
      return {
        dubTrackPath,
        synthesizedIds: synthesized.map((s) => s.id)
      };
    } finally {
      this.endJob(controller);
    }
  }

  async exportSrtFile(req: ExportSrtRequest): Promise<string | null> {
    const baseDir = ConfigService.getVideosDirectory() || app.getPath('videos');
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

  async separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('UVR için kaynak medya dosyası bulunamadı.');
    }

    const uvrModel = (ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx').trim();
    const stat = fs.statSync(req.sourceFilePath);
    const cacheKey = crypto
      .createHash('md5')
      .update(`${req.sourceFilePath}:${stat.size}:${stat.mtimeMs}:${uvrModel}`)
      .digest('hex')
      .slice(0, 14);

    const workDir = this.getWorkDir(req.projectId);
    const finalInstPath = path.join(workDir, `uvr_${cacheKey}_instrumental.mp3`);

    if (fs.existsSync(finalInstPath) && fs.statSync(finalInstPath).size > 0) {
      this.emitProgress('uvr', 'UVR arka plan kanalı önbellekten yüklendi.', 100);
      return { instrumentalPath: finalInstPath };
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
      this.emitProgress('uvr', 'UVR: Videodan ses çıkarılıyor...', 10);
      await this.runFfmpegSimple(
        ['-y', '-i', req.sourceFilePath, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', extractedWav],
        signal
      );

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      const useGpu = Boolean(ConfigService.get('useGpu'));
      this.emitProgress(
        'uvr',
        `UVR: Arka plan ayrıştırılıyor (${uvrModel}${useGpu ? ' • GPU' : ' • CPU'})...`,
        28
      );

      const uvrArgs = [
        ...uvrCmd.prefixArgs,
        extractedWav,
        '--output_dir',
        tmpDir,
        '--output_format',
        'mp3',
        '--model_file_dir',
        modelsDir,
        '--model_filename',
        uvrModel,
        '--single_stem',
        'Instrumental',
        ...(useGpu ? ['--use_autocast'] : [])
      ];

      await new Promise<void>((resolve, reject) => {
        const child = spawn(uvrCmd.cmd, uvrArgs, { windowsHide: true });
        this.activeChildProcess = child;
        let outputTail = '';
        let fakePct = 28;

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
            const mapped = 28 + Math.round(rawPct * 0.68);
            this.emitProgress('uvr', `UVR: Arka plan ayrıştırılıyor (${rawPct}%)...`, mapped);
          } else if (fakePct < 88) {
            fakePct = Math.min(88, fakePct + 1);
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

      // Find generated Instrumental mp3 in tmpDir
      const generated = fs
        .readdirSync(tmpDir)
        .filter((f) => f.toLowerCase().endsWith('.mp3'))
        .sort((a, b) => {
          const aInst = a.toLowerCase().includes('instrumental') ? 0 : 1;
          const bInst = b.toLowerCase().includes('instrumental') ? 0 : 1;
          return aInst - bInst;
        });

      if (generated.length === 0) {
        throw new Error('UVR çıktı dosyası üretilemedi.');
      }

      fs.copyFileSync(path.join(tmpDir, generated[0]), finalInstPath);
      this.emitProgress('uvr', 'UVR arka plan kanalı hazır.', 100);
      return { instrumentalPath: finalInstPath };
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
    if (req.mixMode !== 'original' && (!req.dubTrackPath || !fs.existsSync(req.dubTrackPath))) {
      throw new Error('Dışa aktarmak için önce dublaj kanalını üretmelisiniz.');
    }

    const baseDir = ConfigService.getVideosDirectory() || app.getPath('videos');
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
    clips: Array<{ startMs: number; filePath: string }>,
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
    const chunkFiles: Array<{ startMs: number; filePath: string }> = [];

    for (let i = 0; i < clips.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      const chunkIdx = Math.floor(i / chunkSize) + 1;
      const pct = 84 + Math.round((chunkIdx / (totalChunks + 1)) * 12);
      this.emitProgress('dub', `Dublaj miksleniyor (parça ${chunkIdx}/${totalChunks})...`, pct);

      const slice = clips.slice(i, i + chunkSize);
      const chunkBaseMs = slice[0].startMs;
      // Use relative offsets inside each chunk so FFmpeg doesn't encode minutes of leading silence
      const relativeSlice = slice.map((c) => ({
        startMs: Math.max(0, c.startMs - chunkBaseMs),
        filePath: c.filePath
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
    clips: Array<{ startMs: number; filePath: string }>,
    outputPath: string,
    workDir: string,
    tag: string,
    asWav: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    const args: string[] = ['-y'];
    const filterLines: string[] = [];
    const labels: string[] = [];

    clips.forEach((clip, idx) => {
      args.push('-i', clip.filePath);
      if (clip.startMs > 0) {
        filterLines.push(`[${idx}:a]adelay=${clip.startMs}|${clip.startMs}[a${idx}]`);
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

  private parseSrt(raw: string): SubtitleSegmentDTO[] {
    const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const blocks = normalized.split(/\n{2,}/);
    const segments: SubtitleSegmentDTO[] = [];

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
      const text = lines
        .slice(timeLineIdx + 1)
        .join(' ')
        .replace(/<[^>]+>/g, '')
        .replace(/\{\\[^}]+\}/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!text) continue;

      segments.push({
        id: `seg-${segments.length + 1}-${Date.now()}`,
        start: Math.round(start * 100) / 100,
        end: Math.round(Math.max(end, start + 0.4) * 100) / 100,
        speaker: 'Konuşmacı 1',
        originalText: text,
        translatedText: '',
        voice: 'nova',
        status: 'draft'
      });
    }

    return segments;
  }

  private parseSrtTime(ts: string): number {
    const [hms, msStr] = ts.replace('.', ',').split(',');
    const [h, m, s] = hms.split(':').map(Number);
    const ms = Number((msStr || '0').padEnd(3, '0').slice(0, 3));
    return h * 3600 + m * 60 + s + ms / 1000;
  }
}
