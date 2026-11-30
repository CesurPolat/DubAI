import { app, dialog, ipcMain, WebContents } from 'electron';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from './config.service';
import { GptService } from './gpt.service';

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
  status: 'draft' | 'translated' | 'dubbed';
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
  }>;
  duration: number;
}

export interface SynthesizeDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
}

export interface ExportVideoRequest {
  projectId: string;
  sourceFilePath: string;
  dubTrackPath: string;
  mixMode: 'original' | 'mix' | 'dubbed';
  defaultFileName: string;
}

export interface PipelineProgressEvent {
  stage: string;
  label: string;
  progress: number;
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
    ipcMain.handle('translateSegments', (_e, req: TranslateRequest) => this.translateSegments(req));
    ipcMain.handle('synthesizeDub', (_e, req: SynthesizeDubRequest) => this.synthesizeDub(req));
    ipcMain.handle('exportDubbedVideo', (_e, req: ExportVideoRequest) => this.exportDubbedVideo(req));
  }

  private emitProgress(stage: string, label: string, progress: number): void {
    if (!this.webContents.isDestroyed()) {
      this.webContents.send('pipeline:progress', {
        stage,
        label,
        progress: Math.max(0, Math.min(100, Math.round(progress)))
      } satisfies PipelineProgressEvent);
    }
  }

  private getWorkDir(projectId: string): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(base, '.dubai-work', safeProject);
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

    const args: string[] = ['-y', '-i', filePath];
    if (probe.hasVideo) {
      args.push('-map', '0:v:0');
      if (probe.videoCodec === 'h264') {
        args.push('-c:v', 'copy');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p');
      }
    }
    if (probe.hasAudio) {
      args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
    }
    args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', previewPath);

    this.emitProgress('preview', 'MKV önizleme için hazırlanıyor...', 5);
    await this.runFfmpegWithProgress(args, probe.duration, 'preview', 'MKV önizleme hazırlanıyor...');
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

  async translateSegments(req: TranslateRequest): Promise<TranslatedSegmentDTO[]> {
    const validSegments = req.segments.filter((s) => s.originalText.trim().length > 0);
    if (validSegments.length === 0) {
      throw new Error('Çevrilecek altyazı segmenti bulunamadı.');
    }

    const batchSize = 35;
    const totalBatches = Math.ceil(validSegments.length / batchSize);
    const translated: TranslatedSegmentDTO[] = [];

    for (let i = 0; i < totalBatches; i++) {
      const slice = validSegments.slice(i * batchSize, (i + 1) * batchSize);
      const pct = Math.round((i / totalBatches) * 90) + 5;
      this.emitProgress(
        'translate',
        `Altyazılar çevriliyor (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, validSegments.length)} / ${validSegments.length})...`,
        pct
      );

      const map = await this.gptService.translateBatch(
        slice.map((s) => ({
          id: s.id,
          text: s.originalText,
          start: s.start,
          end: s.end
        })),
        req.sourceLang,
        req.targetLang
      );

      for (const seg of slice) {
        if (map[seg.id]) {
          translated.push({ id: seg.id, translatedText: map[seg.id] });
        }
      }
    }

    this.emitProgress('translate', 'Çeviri tamamlandı.', 100);
    return translated;
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    const targets = req.segments.filter((s) => s.translatedText.trim().length > 0);
    if (targets.length === 0) {
      throw new Error('Dublaj üretmek için önce çevrilmiş altyazı segmentleri gerekir.');
    }

    const workDir = this.getWorkDir(req.projectId);
    const segmentsDir = path.join(workDir, 'segments');
    fs.mkdirSync(segmentsDir, { recursive: true });

    const synthesized: Array<{ id: string; startMs: number; filePath: string }> = [];
    const concurrency = 3;
    let completed = 0;
    let cursor = 0;

    const worker = async () => {
      while (cursor < targets.length) {
        const index = cursor++;
        const seg = targets[index];
        const safeId = seg.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const outFile = path.join(segmentsDir, `${safeId}.mp3`);

        await this.gptService.synthesizeSpeech(seg.translatedText.trim(), seg.voice, outFile);
        synthesized.push({
          id: seg.id,
          startMs: Math.max(0, Math.round(seg.start * 1000)),
          filePath: outFile
        });

        completed++;
        const pct = 5 + Math.round((completed / targets.length) * 75);
        this.emitProgress(
          'dub',
          `Dublaj sesleri sentezleniyor (${completed}/${targets.length})...`,
          pct
        );
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

    synthesized.sort((a, b) => a.startMs - b.startMs);

    this.emitProgress('dub', 'Dublaj kanalı zaman kodlarına miksleniyor...', 86);
    const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}.mp3`);
    await this.mixSegmentsIntoTrack(synthesized, dubTrackPath, workDir);

    this.emitProgress('dub', 'Dublaj kanalı hazır.', 100);
    return {
      dubTrackPath,
      synthesizedIds: synthesized.map((s) => s.id)
    };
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
    const videoArgs =
      probe.videoCodec === 'h264'
        ? ['-c:v', 'copy']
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
    workDir: string
  ): Promise<void> {
    if (clips.length === 0) {
      throw new Error('Mikslenecek ses klibi yok.');
    }

    // Mix in chunks of 40 clips to avoid FFmpeg memory/file-descriptor limits on long MKV files
    const chunkSize = 40;
    if (clips.length <= chunkSize) {
      await this.runAmixChunk(clips, outputPath, workDir, 'final');
      return;
    }

    const chunkFiles: Array<{ startMs: number; filePath: string }> = [];
    for (let i = 0; i < clips.length; i += chunkSize) {
      const slice = clips.slice(i, i + chunkSize);
      const chunkOut = path.join(workDir, `chunk_${i}.mp3`);
      await this.runAmixChunk(slice, chunkOut, workDir, `chunk_${i}`);
      chunkFiles.push({ startMs: 0, filePath: chunkOut });
    }

    await this.runAmixChunk(chunkFiles, outputPath, workDir, 'final_merge');
  }

  private async runAmixChunk(
    clips: Array<{ startMs: number; filePath: string }>,
    outputPath: string,
    workDir: string,
    tag: string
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

    args.push('-c:a', 'libmp3lame', '-b:a', '192k', outputPath);
    await execFilePromise('ffmpeg', args, { maxBuffer: 25 * 1024 * 1024 });
  }

  private runFfmpegWithProgress(
    args: string[],
    totalDurationSec: number,
    stage: string,
    label: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('ffmpeg', args, { windowsHide: true });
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

      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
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
