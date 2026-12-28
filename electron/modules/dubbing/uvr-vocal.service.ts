import { dialog } from 'electron';
import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService, type StudioUvrSettings, type UvrKaraokeModel, type UvrKaraokePassMode, type UvrTailRecoveryMode } from '../../services/config.service';
import type { DubbingContext } from './dubbing-context';
import { writeTextAtomically } from '../atomic-file';
import { SttService, type SttModelSize } from './stt.service';
import { requireSourceMedia } from './source-media';
import { watchModelDownload } from './model-download';
import {
  BROWSER_FRIENDLY_AUDIO,
  BROWSER_FRIENDLY_VIDEO,
  TEXT_SUBTITLE_CODECS,
  execFilePromise,
  getMinSafeSnapDuration,
  isKeepOriginalText,
  isNonVerbalVocalization,
  type EmbeddedSubtitleTrack,
  type ExportSrtRequest,
  type MediaProbeResult,
  type SegmentTimingUpdate,
  type SeparateVocalsRequest,
  type SeparateVocalsResult,
  type SnapSegmentsToVocalRequest,
  type SnapSegmentsToVocalResult,
  type SubtitleSegmentDTO,
  type SynthesizeDubRequest
} from './dubbing.types';

export interface UvrCacheKeyParams {
  sourceFilePath: string;
  size: number;
  mtimeMs: number;
  uvrModel: string;
  speechRanges?: Array<{ start: number; end: number }>;
  songRanges?: Array<{ start: number; end: number }>;
  karaokePass?: UvrKaraokePassMode;
  karaokeModel?: UvrKaraokeModel;
  tailRecoveryMode?: UvrTailRecoveryMode;
  uvrMode?: StudioUvrSettings['mode'];
  tailSegments?: SeparateVocalsRequest['segments'];
  sourceLang?: string;
  sttModel?: SttModelSize;
}

type TimeRange = { start: number; end: number };
type SpeechTail = SegmentTimingUpdate & { tailStart: number; tailEnd: number };

export function planSpeechTailTrimming(
  segments: ReadonlyArray<TimeRange & { id: string; originalText?: string; translatedText?: string }>,
  whisperWords: ReadonlyArray<{ end: number; start?: number }>,
  {
    windowPaddingSec = 0.15,
    speechPaddingSec = 0.12,
    minTailSec = 0.35,
    minSpeechSec = 0.45,
    maxTailRatio = 0.45,
    maxTailSec = 2.0,
    uvrSettings
  }: {
    windowPaddingSec?: number;
    speechPaddingSec?: number;
    minTailSec?: number;
    minSpeechSec?: number;
    maxTailRatio?: number;
    maxTailSec?: number;
    uvrSettings?: StudioUvrSettings;
  } = {}
): SpeechTail[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start || a.end - b.end);
  let previousEnd = -Infinity;
  return sorted.flatMap((segment, index) => {
    const earlierEnd = previousEnd;
    previousEnd = Math.max(previousEnd, segment.end);
    const nextStart = sorted[index + 1]?.start ?? Infinity;
    const rawDur = segment.end - segment.start;
    if (!(rawDur > 0)) return [];
    let lastWordEnd = -Infinity;
    for (const word of whisperWords) {
      if (word.end >= segment.start - windowPaddingSec && word.end <= segment.end + windowPaddingSec &&
          (word.start ?? word.end) < nextStart) {
        lastWordEnd = Math.max(lastWordEnd, word.end);
      }
    }
    if (!Number.isFinite(lastWordEnd)) return [];
    const end = Math.min(segment.end, lastWordEnd + speechPaddingSec);
    const tailEnd = Math.min(segment.end, nextStart);
    const trimmedTailSec = segment.end - end;
    const minSafeSpeechSec = uvrSettings
      ? Math.max(minSpeechSec, getMinSafeSnapDuration(segment, rawDur, uvrSettings))
      : minSpeechSec;
    if (
      trimmedTailSec < minTailSec - 1e-9 ||
      trimmedTailSec > maxTailSec + 1e-9 ||
      trimmedTailSec / rawDur > maxTailRatio + 1e-9 ||
      end - segment.start < minSafeSpeechSec - 1e-9 ||
      tailEnd <= end ||
      earlierEnd > end
    ) {
      return [];
    }
    return [{ id: segment.id, start: segment.start, end, tailStart: end, tailEnd }];
  });
}

function excludeSpeechTails(zones: TimeRange[], tails: SpeechTail[]): TimeRange[] {
  return tails.reduce((remaining, { tailStart, tailEnd }) => remaining.flatMap((zone) => {
    if (zone.end <= tailStart || zone.start >= tailEnd) return [zone];
    const parts: TimeRange[] = [];
    if (zone.start < tailStart) parts.push({ start: zone.start, end: tailStart });
    if (zone.end > tailEnd) parts.push({ start: tailEnd, end: zone.end });
    return parts;
  }), zones);
}

export function hasSongDialogueOverlap(
  speechRanges?: ReadonlyArray<{ start: number; end: number }>,
  songRanges?: ReadonlyArray<{ start: number; end: number }>
): boolean {
  if (!speechRanges?.length || !songRanges?.length) return false;
  for (const song of songRanges) {
    for (const speech of speechRanges) {
      const overlap = Math.min(song.end, speech.end) - Math.max(song.start, speech.start);
      if (overlap >= 0.25 - 1e-9) return true;
    }
  }
  return false;
}

export function shouldRunKaraokePass(
  uvrSettings: Pick<StudioUvrSettings, 'karaokePass' | 'karaokeModel'>,
  primaryModel: string,
  hasVocalFile: boolean,
  hasSongOverlap = false
): boolean {
  if (!hasVocalFile) return false;
  if (uvrSettings.karaokePass === 'off') return false;
  if (uvrSettings.karaokePass === 'auto' && !hasSongOverlap) return false;
  if (!uvrSettings.karaokeModel) return false;
  return primaryModel.trim().toLowerCase() !== uvrSettings.karaokeModel.trim().toLowerCase();
}

export function buildUvrCacheKey(params: UvrCacheKeyParams): string {
  const rangesFingerprint =
    params.speechRanges && params.speechRanges.length > 0
      ? `sel:${crypto
          .createHash('md5')
          .update(
            params.speechRanges
              .map((r) => `${Math.round(r.start * 10)}-${Math.round(r.end * 10)}`)
              .join(',')
          )
          .digest('hex')
          .slice(0, 12)}`
      : 'full';
  const songOverlap = hasSongDialogueOverlap(params.speechRanges, params.songRanges);
  const karaokeActive =
    (params.karaokePass === 'on' || (params.karaokePass === 'auto' && songOverlap)) &&
    Boolean(params.karaokeModel) &&
    params.uvrModel.trim().toLowerCase() !== String(params.karaokeModel).trim().toLowerCase();
  const karaokeFingerprint = karaokeActive ? `:kara:${params.karaokeModel}` : '';
  const tailFingerprint = params.tailRecoveryMode && params.tailRecoveryMode !== 'off'
    ? ':tail:v3:' + params.tailRecoveryMode + ':' + JSON.stringify([
        params.uvrMode, params.sttModel, params.tailSegments, params.speechRanges, params.songRanges
      ])
    : '';
  return crypto
    .createHash('md5')
    .update(
      `${params.sourceFilePath}:${params.size}:${params.mtimeMs}:${params.uvrModel}:${rangesFingerprint}${karaokeFingerprint}${tailFingerprint}`
    )
    .digest('hex')
    .slice(0, 14);
}

export function pickSeparatedStemFiles(
  files: string[],
  targetExt: string
): { instFile: string | null; vocalFile: string | null } {
  const extLower = targetExt.toLowerCase();
  const generated = files
    .filter((f) => f.toLowerCase().endsWith(extLower))
    .sort((a, b) => {
      const aInst = a.toLowerCase().includes('instrumental') ? 0 : 1;
      const bInst = b.toLowerCase().includes('instrumental') ? 0 : 1;
      return aInst - bInst;
    });
  if (generated.length === 0) {
    return { instFile: null, vocalFile: null };
  }
  const instFile = generated.find((f) => /instrumental/i.test(f)) || generated[0];
  const vocalFile =
    generated.find((f) => /vocal/i.test(f) && f !== instFile) ||
    generated.find((f) => f !== instFile) ||
    null;
  return { instFile, vocalFile };
}

export class UvrVocalService {
  constructor(private readonly ctx: DubbingContext, private readonly stt = new SttService()) {}

  public async extractWaveform(filePath: string, maxSamples = 120000, timelineSec = 0): Promise<number[]> {
    if (!filePath || !fs.existsSync(filePath)) {
      return [];
    }

    const stat = fs.statSync(filePath);
    const clampedMax = Math.max(400, Math.min(180000, Math.round(maxSamples)));
    const cacheKey = crypto
      .createHash('sha1')
      .update(`v4|${timelineSec}|${filePath}|${stat.size}|${Math.floor(stat.mtimeMs)}|${clampedMax}`)
      .digest('hex');
    const cachePath = path.join(this.ctx.getWaveformCacheDir(), `${cacheKey}.json`);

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

  public async inspectMedia(filePath: string): Promise<MediaProbeResult> {
    requireSourceMedia(filePath);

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

  public async preparePreview(filePath: string, projectId: string): Promise<string> {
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

    const previewDir = this.ctx.getProjectSubDir(projectId, 'preview');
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

    this.ctx.emitProgress('preview', 'MKV önizleme için hazırlanıyor...', 5);
    try {
      await this.ctx.runFfmpegWithProgress(
        buildPreviewArgs(useGpu && probe.videoCodec !== 'h264'),
        probe.duration,
        'preview',
        useGpu && probe.videoCodec !== 'h264'
          ? 'MKV önizleme hazırlanıyor (GPU NVENC)...'
          : 'MKV önizleme hazırlanıyor...'
      );
    } catch (err) {
      if (useGpu && probe.videoCodec !== 'h264') {
        await this.ctx.runFfmpegWithProgress(
          buildPreviewArgs(false),
          probe.duration,
          'preview',
          'MKV önizleme hazırlanıyor (CPU fallback)...'
        );
      } else {
        throw err;
      }
    }
    this.ctx.emitProgress('preview', 'Önizleme hazır.', 100);
    return previewPath;
  }

  public async extractSubtitleTrack(filePath: string, streamIndex: number): Promise<SubtitleSegmentDTO[]> {
    requireSourceMedia(filePath);
    this.ctx.emitProgress('subtitle', 'MKV gömülü altyazı çıkarılıyor...', 35);
    const { stdout } = await execFilePromise(
      'ffmpeg',
      ['-v', 'error', '-i', filePath, '-map', `0:${streamIndex}`, '-f', 'srt', 'pipe:1'],
      { encoding: 'utf-8', maxBuffer: 25 * 1024 * 1024 }
    );
    const segments = this.ctx.parseSrt(stdout);
    this.ctx.emitProgress('subtitle', `${segments.length} altyazı segmenti çıkarıldı.`, 100);
    return segments;
  }

  public async importSrtFile(filePath?: string): Promise<SubtitleSegmentDTO[] | null> {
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
    return this.ctx.parseSrt(raw);
  }

  public async exportSrtFile(req: ExportSrtRequest): Promise<string | null> {
    const baseDir = req.projectId
      ? this.ctx.getProjectSubDir(req.projectId, 'exports')
      : this.ctx.getVideosRoot();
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

  public async separateVocals(req: SeparateVocalsRequest): Promise<SeparateVocalsResult> {
    requireSourceMedia(req.sourceFilePath);

    const uvrModel = (ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx').trim();
    const { uvr: uvrSettings, dubbing: { sttModel } } = ConfigService.getStudioSettings();
    const { tailRecoveryMode } = uvrSettings;
    const uvrMode = uvrSettings.mode;
    const songOverlap = hasSongDialogueOverlap(req.speechRanges, req.songRanges);
    const karaokeEnabled = shouldRunKaraokePass(uvrSettings, uvrModel, true, songOverlap);
    const effectiveSpeechRanges = uvrMode === 'full' ? undefined : req.speechRanges;
    const stat = fs.statSync(req.sourceFilePath);
    const cacheKey = buildUvrCacheKey({
      sourceFilePath: req.sourceFilePath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      uvrModel,
      speechRanges: effectiveSpeechRanges,
      songRanges: req.songRanges,
      // In full mode the cache key omits speech ranges, so pass the resolved auto decision.
      karaokePass: karaokeEnabled ? 'on' : 'off',
      karaokeModel: uvrSettings.karaokeModel,
      tailRecoveryMode,
      uvrMode,
      tailSegments: req.segments,
      sourceLang: req.sourceLang,
      sttModel
    });

    const workDir = this.ctx.getProjectSubDir(req.projectId, 'uvr');
    const instrumentalPath = path.join(workDir, `uvr_${cacheKey}_instrumental.mp3`);
    const vocalPath = path.join(workDir, `uvr_${cacheKey}_vocals.mp3`);
    const mixerPaths = {
      backingVocalPath: path.join(workDir, `uvr_${cacheKey}_backing.mp3`),
      cleanBackgroundPath: path.join(workDir, `uvr_${cacheKey}_background.mp3`)
    };
    const tailMetadataPath = path.join(workDir, `uvr_${cacheKey}_tail.json`);
    const recoverTails = tailRecoveryMode !== 'off' && Boolean(req.segments?.length) &&
      (tailRecoveryMode === 'post_uvr' || uvrMode === 'selective');
    let cachedTail: Pick<SeparateVocalsResult, 'segmentTimingUpdates' | 'tailRecoveryApplied'> | undefined;
    if (recoverTails) {
      try {
        cachedTail = JSON.parse(fs.readFileSync(tailMetadataPath, 'utf8'));
      } catch {
        // Retry recovery when a previous attempt failed or was interrupted.
      }
    }

    if (
      (!karaokeEnabled || Object.values(mixerPaths).every((file) => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0)) &&
      (!recoverTails || cachedTail) &&
      fs.existsSync(instrumentalPath) &&
      fs.statSync(instrumentalPath).size > 0 &&
      fs.existsSync(vocalPath) &&
      fs.statSync(vocalPath).size > 0
    ) {
      this.ctx.emitProgress('uvr', 'UVR arka plan ve vokal kanalları önbellekten yüklendi.', 100);
      return { instrumentalPath, vocalPath, cached: true, ...cachedTail, ...(karaokeEnabled && mixerPaths) };
    }

    const uvrCmd = await this.resolveUvrCommand();
    if (!uvrCmd) {
      throw new Error(
        'UVR CLI (audio-separator) kurulu değil. Ayarlar > Sistem Bağımlılıkları bölümünden "Kur" butonuna basarak kurabilirsiniz.'
      );
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    const tmpDir = fs.mkdtempSync(path.join(workDir, `uvr_tmp_${cacheKey}_`));
    const modelsDir = path.join(this.ctx.getBaseWorkRoot(), '_uvr_models');
    fs.mkdirSync(modelsDir, { recursive: true });

    const extractedWav = path.join(tmpDir, 'source_audio.wav');
    const finalInstPath = path.join(tmpDir, 'instrumental.mp3');
    const finalVocalPath = path.join(tmpDir, 'vocals.mp3');
    let tailPlan: SpeechTail[] = [];
    let recoveryCompleted = false;

    const planTails = async (audioPath: string): Promise<SpeechTail[]> => {
      // Auto-detect spoken audio language (project sourceLang is the subtitle language, e.g. 'en' on Japanese anime).
      const words = await this.stt.transcribeLocalWords(audioPath, sttModel, undefined, signal);
      return planSpeechTailTrimming(req.segments ?? [], words, { uvrSettings }).filter((tail) =>
        req.speechRanges
          ? req.speechRanges.some((range) => range.start === tail.start && range.end >= tail.tailEnd)
          : !req.songRanges?.some((range) => range.start < tail.tailEnd && range.end > tail.start)
      );
    };

    try {
      this.ctx.emitProgress('uvr', 'UVR: Videodan ses çıkarılıyor...', 8);
      await this.ctx.runFfmpegSimple(
        ['-y', '-i', req.sourceFilePath, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', extractedWav],
        signal
      );

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      if (recoverTails && tailRecoveryMode === 'pre_uvr') {
        try {
          this.ctx.emitProgress('uvr', 'UVR: Konuşma bitişleri belirleniyor...', 12);
          tailPlan = await planTails(req.sourceFilePath);
          recoveryCompleted = true;
        } catch (err) {
          signal.throwIfAborted();
          console.warn('[UVR] Konuşma kuyrukları belirlenemedi, standart ayrıştırma kullanılacak:', err);
        }
      }
      const tailById = new Map(tailPlan.map((tail) => [tail.id, tail]));
      const eligibleEnds = new Map(
        req.segments?.flatMap((segment) => {
          const tail = tailById.get(segment.id);
          return tail ? [[JSON.stringify([segment.start, segment.end]), tail.end] as const] : [];
        })
      );
      const trimmedSpeechRanges = (effectiveSpeechRanges ?? (tailPlan.length ? req.segments : undefined))
        ?.map(({ start, end }) => ({ start, end: eligibleEnds.get(JSON.stringify([start, end])) ?? end }));
      const totalDur = await this.ctx.probeAudioDuration(extractedWav);
      const paddedZones =
        trimmedSpeechRanges?.length && totalDur > 0
          ? this.mergeSpeechZones(trimmedSpeechRanges, totalDur, 0.5, 1.6)
          : [];
      const zones = excludeSpeechTails(paddedZones, tailPlan);
      const speechTotalSec = zones.reduce((acc, z) => acc + (z.end - z.start), 0);
      const coverageRatio = totalDur > 0 ? speechTotalSec / totalDur : 1;

      // Use selective speech-zone UVR when dialogue covers < 88% of the video
      let useSelective = zones.length > 0 && (coverageRatio < 0.88 || tailPlan.length > 0);
      let uvrInputWav = extractedWav;
      const speechOnlyWav = path.join(tmpDir, 'speech_only.wav');
      const manifestPath = path.join(tmpDir, 'zones_manifest.json');
      const processedPct = Math.max(1, Math.min(100, Math.round(coverageRatio * 100)));

      if (useSelective) {
        this.ctx.emitProgress(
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

      if (!useSelective && tailPlan.length) {
        tailPlan = [];
        recoveryCompleted = false;
      }

      const useGpu = Boolean(ConfigService.get('useGpu'));
      const firstPassSpan = karaokeEnabled ? 42 : 64;
      this.ctx.emitProgress(
        'uvr',
        useSelective
          ? `UVR: Konuşma bölgeleri ayrıştırılıyor (%${processedPct} • ${uvrModel}${useGpu ? ' • GPU' : ' • CPU'})...`
          : `UVR: Arka plan ayrıştırılıyor (${uvrModel}${useGpu ? ' • GPU' : ' • CPU'})...`,
        24
      );

      const uvrOutDir = path.join(tmpDir, 'uvr_out');
      fs.mkdirSync(uvrOutDir, { recursive: true });
      const firstPassFormat = useSelective || karaokeEnabled ? 'wav' : 'mp3';
      await this.runAudioSeparator({
        uvrCmd,
        inputWav: uvrInputWav,
        outDir: uvrOutDir,
        outputFormat: firstPassFormat,
        modelsDir,
        modelName: uvrModel,
        useGpu,
        signal,
        progressStart: 24,
        progressSpan: firstPassSpan,
        labelPrefix: 'UVR: Arka plan ayrıştırılıyor'
      });

      const targetExt = `.${firstPassFormat}`;
      const { instFile, vocalFile } = pickSeparatedStemFiles(fs.readdirSync(uvrOutDir), targetExt);

      if (!instFile) {
        throw new Error('UVR çıktı dosyası üretilemedi.');
      }

      const generatedPath = path.join(uvrOutDir, instFile);
      let generatedVocalPath = vocalFile ? path.join(uvrOutDir, vocalFile) : null;
      let karaokeBackingPath: string | null = null;

      if (shouldRunKaraokePass(uvrSettings, uvrModel, Boolean(generatedVocalPath && fs.existsSync(generatedVocalPath)), songOverlap)) {
        const karaokeModel = uvrSettings.karaokeModel;
        const karaOutDir = path.join(tmpDir, 'kara_out');
        fs.mkdirSync(karaOutDir, { recursive: true });
        this.ctx.emitProgress(
          'uvr',
          `UVR 2. Pas (Karaoke): Arka vokal/kahkahalar kurtarılıyor (${karaokeModel})...`,
          68
        );
        try {
          await this.runAudioSeparator({
            uvrCmd,
            inputWav: generatedVocalPath!,
            outDir: karaOutDir,
            outputFormat: 'wav',
            modelsDir,
            modelName: karaokeModel,
            useGpu,
            signal,
            progressStart: 68,
            progressSpan: 20,
            labelPrefix: 'UVR 2. Pas (Karaoke)'
          });
          const karaStems = pickSeparatedStemFiles(fs.readdirSync(karaOutDir), '.wav');
          if (karaStems.instFile && karaStems.vocalFile) {
            karaokeBackingPath = path.join(karaOutDir, karaStems.instFile);
            generatedVocalPath = path.join(karaOutDir, karaStems.vocalFile);
          }
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          console.warn('[UVR] 2. pas karaoke ayrıştırma başarısız, 1. pas sonuçları kullanılacak:', err);
          this.ctx.emitProgress('uvr', 'UVR 2. pas atlandı, 1. pas sonuçları kullanılıyor...', 89);
        }
      }

      const splicedBacking = path.join(tmpDir, 'spliced_backing.wav');
      const splicedBackground = path.join(tmpDir, 'spliced_background.wav');
      if (useSelective) {
        this.ctx.emitProgress(
          'uvr',
          karaokeBackingPath
            ? 'UVR: Kurtarılan arka vokaller ve konuşma bölgeleri yumuşak geçişle birleştiriliyor...'
            : 'UVR: Konuşma bölgeleri orijinal ses efektleriyle yumuşak geçişle birleştiriliyor...',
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
sep_backing = None
if req.get('sepBacking'):
    sep_backing, _ = sf.read(req['sepBacking'], dtype='float32', always_2d=True)
with open(req['manifest'], 'r', encoding='utf-8') as f:
    manifest = json.load(f)['zones']
out = orig.copy()
out_vocal = np.zeros_like(orig) if sep_vocal is not None else None
# Write the sparse backing lane directly to disk instead of allocating another episode-sized array.
backing = sf.SoundFile(req['outBacking'], 'w', sr, orig.shape[1], subtype='PCM_16') if sep_backing is not None else None
fade_len = int(0.08 * sr)
for z in manifest:
    os_i, oe_i = z['origStart'], z['origEnd']
    ps_i, pe_i = z['packedStart'], z['packedEnd']
    length = min(oe_i - os_i, pe_i - ps_i, sep.shape[0] - ps_i, out.shape[0] - os_i)
    if length <= 0:
        continue
    seg_orig = orig[os_i:os_i + length]
    seg_sep = sep[ps_i:ps_i + length]
    if sep_backing is not None:
        blen = min(length, sep_backing.shape[0] - ps_i)
        if blen > 0:
            seg_sep = seg_sep.copy()
            b_slice = sep_backing[ps_i:ps_i + blen]
            if b_slice.shape[1] != seg_sep.shape[1]:
                b_slice = np.repeat(b_slice[:, :1], seg_sep.shape[1], axis=1)
            seg_sep[:blen] = np.clip(seg_sep[:blen] + b_slice, -0.99, 0.99)
    w = np.ones((length, 1), dtype=np.float32)
    fl = min(fade_len, length // 3)
    if fl > 1:
        t = np.linspace(0.0, np.pi, fl, dtype=np.float32)[:, None]
        ramp = 0.5 - 0.5 * np.cos(t)
        w[:fl] = ramp
        w[-fl:] = ramp[::-1]
    out[os_i:os_i + length] = seg_orig * (1.0 - w) + seg_sep * w
    if backing is not None:
        # Reuse the original buffer as the clean background, retaining unprocessed gaps.
        orig[os_i:os_i + length] = seg_orig * (1.0 - w) + sep[ps_i:ps_i + length] * w
        if blen > 0:
            backing.seek(os_i)
            backing.write(np.broadcast_to(b_slice, (blen, orig.shape[1])) * w[:blen])
    if out_vocal is not None and sep_vocal is not None:
        vlen = min(length, sep_vocal.shape[0] - ps_i)
        if vlen > 0:
            out_vocal[os_i:os_i + vlen] = sep_vocal[ps_i:ps_i + vlen] * w[:vlen]
sf.write(req['out'], out, sr, subtype='PCM_16')
if backing is not None:
    if backing.tell() < orig.shape[0]:
        backing.seek(orig.shape[0] - 1)
        backing.write(np.zeros((1, orig.shape[1]), dtype=np.float32))
    backing.close()
    sf.write(req['outBackground'], orig, sr, subtype='PCM_16')
if out_vocal is not None and req.get('outVocal'):
    sf.write(req['outVocal'], out_vocal, sr, subtype='PCM_16')
`;
        const splicedOk = await this.runPythonInline(
          splicePy,
          {
            orig: extractedWav,
            sep: generatedPath,
            sepVocal: generatedVocalPath,
            sepBacking: karaokeBackingPath,
            outBacking: splicedBacking,
            outBackground: splicedBackground,
            manifest: manifestPath,
            out: splicedWav,
            outVocal: generatedVocalPath ? splicedVocalWav : null
          },
          signal
        );
        if (!splicedOk || !fs.existsSync(splicedWav)) {
          throw new Error('UVR seçici ses birleştirme başarısız oldu.');
        }

        this.ctx.emitProgress('uvr', 'UVR arka plan ve vokal kanalları MP3 olarak kaydediliyor...', 96);
        await this.ctx.runFfmpegSimple(
          ['-y', '-i', splicedWav, '-c:a', 'libmp3lame', '-b:a', '192k', finalInstPath],
          signal
        );
        if (generatedVocalPath && fs.existsSync(splicedVocalWav)) {
          await this.ctx.runFfmpegSimple(
            ['-y', '-i', splicedVocalWav, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', finalVocalPath],
            signal
          );
        }
      } else {
        if (karaokeBackingPath && fs.existsSync(karaokeBackingPath)) {
          this.ctx.emitProgress('uvr', 'UVR: Arka plan ve kurtarılan arka vokaller birleştiriliyor...', 94);
          await this.ctx.runFfmpegSimple(
            [
              '-y',
              '-i',
              generatedPath,
              '-i',
              karaokeBackingPath,
              '-filter_complex',
              '[0:a][1:a]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.98[out]',
              '-map',
              '[out]',
              '-c:a',
              'libmp3lame',
              '-b:a',
              '192k',
              finalInstPath
            ],
            signal
          );
        } else if (firstPassFormat === 'wav') {
          await this.ctx.runFfmpegSimple(
            ['-y', '-i', generatedPath, '-c:a', 'libmp3lame', '-b:a', '192k', finalInstPath],
            signal
          );
        } else {
          fs.copyFileSync(generatedPath, finalInstPath);
        }
        if (generatedVocalPath && fs.existsSync(generatedVocalPath)) {
          try {
            await this.ctx.runFfmpegSimple(
              ['-y', '-i', generatedVocalPath, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', finalVocalPath],
              signal
            );
          } catch {
            signal.throwIfAborted();
            fs.copyFileSync(generatedVocalPath, finalVocalPath);
          }
        }
      }

      signal.throwIfAborted();
      // Keep the existing combined instrumental for export and the regular mix modes.
      // Mixer lanes come from the unclipped first pass and the isolated karaoke pass.
      const stagedBacking = path.join(tmpDir, 'backing.mp3');
      const stagedBackground = path.join(tmpDir, 'background.mp3');
      if (karaokeBackingPath) {
        const encode = (index: number, target: string) => [
          '-map', `${index}:a:0`, '-ac', '2', '-ar', '44100',
          ...(totalDur > 0 ? ['-af', `apad,atrim=duration=${totalDur}`] : []),
          '-c:a', 'libmp3lame', '-b:a', '192k', target
        ];
        await this.ctx.runFfmpegSimple([
          '-y', '-i', useSelective ? splicedBacking : karaokeBackingPath,
          '-i', useSelective ? splicedBackground : generatedPath,
          ...encode(0, stagedBacking), ...encode(1, stagedBackground)
        ], signal);
      }
      const savedVocalPath =
        fs.existsSync(finalVocalPath) && fs.statSync(finalVocalPath).size > 0
          ? finalVocalPath
          : undefined;

      if (recoverTails && tailRecoveryMode === 'post_uvr' && savedVocalPath) {
        try {
          this.ctx.emitProgress('uvr', 'UVR: Konuşma kuyrukları kurtarılıyor...', 97);
          const candidates = await planTails(savedVocalPath);
          tailPlan = candidates.length
            ? await this.mixRecoveredTails(finalInstPath, savedVocalPath, tmpDir, candidates, signal)
            : [];
          recoveryCompleted = true;
        } catch (err) {
          signal.throwIfAborted();
          console.warn('[UVR] Konuşma kuyrukları kurtarılamadı, standart ayrıştırma kullanılacak:', err);
        }
      }

      signal.throwIfAborted();
      const segmentTimingUpdates = tailPlan.map(({ id, start, end, tailStart, tailEnd }) => ({
        id, start, end, recoveredTailSec: tailEnd - tailStart
      }));
      const recovery = { segmentTimingUpdates, tailRecoveryApplied: segmentTimingUpdates.length };
      fs.renameSync(finalInstPath, instrumentalPath);
      if (savedVocalPath) fs.renameSync(savedVocalPath, vocalPath);
      if (karaokeBackingPath) {
        fs.renameSync(stagedBacking, mixerPaths.backingVocalPath);
        fs.renameSync(stagedBackground, mixerPaths.cleanBackgroundPath);
      }
      if (recoveryCompleted && savedVocalPath) {
        try {
          writeTextAtomically(tailMetadataPath, JSON.stringify(recovery));
        } catch (err) {
          console.warn('[UVR] Kuyruk zamanlaması önbelleğe yazılamadı:', err);
        }
      }

      this.ctx.emitProgress(
        'uvr',
        savedVocalPath ? 'UVR arka plan ve vokal kanalları hazır.' : 'UVR arka plan kanalı hazır.',
        100
      );
      return {
        instrumentalPath,
        ...(savedVocalPath ? { vocalPath } : {}),
        ...(karaokeBackingPath && mixerPaths),
        ...(recoveryCompleted ? recovery : {}),
        selectiveMode: useSelective,
        processedPct: useSelective ? processedPct : 100
      };
    } finally {
      this.ctx.endJob(controller);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  public findCachedUvrVocalPath(projectId: string): string | null {
    try {
      const uvrDir = this.ctx.getProjectSubDir(projectId, 'uvr');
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

  public computeSpeechThreshold(peaks: number[]): number {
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

  public async snapSegmentsToVocal(req: SnapSegmentsToVocalRequest): Promise<SnapSegmentsToVocalResult> {
    const segments = Array.isArray(req.segments) ? req.segments : [];
    if (segments.length === 0) {
      return { snappedCount: 0, savedSilenceSec: 0, usedVocalTrack: false, updates: [] };
    }

    const cachedVocal = req.projectId ? this.findCachedUvrVocalPath(req.projectId) : null;
    const vocalCandidate =
      (req.vocalPath && fs.existsSync(req.vocalPath) ? req.vocalPath : null) ||
      (cachedVocal && fs.existsSync(cachedVocal) ? cachedVocal : null);
    const audioPath = vocalCandidate || req.sourceFilePath;
    requireSourceMedia(audioPath);

    let totalDuration = segments.reduce((acc, s) => Math.max(acc, s.end), 0);
    const probedDur = await this.ctx.probeAudioDuration(audioPath).catch(() => 0);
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

    const threshold = this.computeSpeechThreshold(peaks);
    const secPerBucket = totalDuration / peaks.length;
    const updates: SnapSegmentsToVocalResult['updates'] = [];
    let savedSilenceSec = 0;
    const sortedSegments = segments.slice().sort((a, b) => a.start - b.start || a.end - b.end);

    for (let index = 0; index < sortedSegments.length; index++) {
      const seg = sortedSegments[index];
      const rawDur = seg.end - seg.start;
      if (rawDur < Math.max(0.7, minSafeDurationSec)) continue;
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

      const minSafeDur = getMinSafeSnapDuration(seg, rawDur, uvrSettings);
      const startBound = Math.max(seg.start, sortedSegments[index - 1]?.end ?? seg.start);
      const endBound = Math.min(seg.end, sortedSegments[index + 1]?.start ?? seg.end);
      if (endBound - startBound < minSafeDur) continue;

      let newStart = startBound;
      let newEnd = endBound;

      const leadSilence = speechStartSec - seg.start;
      if (leadSilence > 0.14 && leadSilence <= 0.85) {
        newStart = Math.min(endBound - minSafeDur, Math.max(startBound, speechStartSec - leadPadSec));
      }

      const tailSilence = seg.end - speechEndSec;
      if (tailSilence > 0.2) {
        newEnd = Math.min(endBound, speechEndSec + tailPadSec);
      }

      newStart = Math.max(startBound, Math.min(endBound - minSafeDur, Math.round(newStart * 100) / 100));
      newEnd = Math.min(endBound, Math.max(newStart + minSafeDur, Math.round(newEnd * 100) / 100));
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

  public snapSegmentsToSpeechEnvelope(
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
      if (rawDur < Math.max(0.7, minSafeDurationSec)) return seg;
      const minSafeDur = getMinSafeSnapDuration(seg, rawDur, uvrSettings);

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
        newStart = Math.min(seg.end - minSafeDur, Math.max(seg.start, speechStartSec - leadPadSec));
      }

      const tailSilence = seg.end - speechEndSec;
      if (tailSilence > 0.22) {
        newEnd = Math.min(seg.end, Math.max(newStart + minSafeDur, speechEndSec + tailPadSec));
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

  private async mixRecoveredTails(
    instrumentalPath: string,
    vocalPath: string,
    workDir: string,
    candidates: SpeechTail[],
    signal: AbortSignal
  ): Promise<SpeechTail[]> {
    const instWav = path.join(workDir, 'tail_inst.wav');
    const vocalWav = path.join(workDir, 'tail_vocal.wav');
    const mixedWav = path.join(workDir, 'tail_mixed.wav');
    const appliedPath = path.join(workDir, 'tail_applied.json');
    for (const [input, output] of [[instrumentalPath, instWav], [vocalPath, vocalWav]]) {
      await this.ctx.runFfmpegSimple(['-y', '-i', input, '-ar', '44100', '-c:a', 'pcm_f32le', output], signal);
    }
    const mixPy = `
import json, sys, numpy as np, soundfile as sf
req = json.loads(sys.stdin.read())
applied = []
# -35 dBFS RMS^2 threshold to avoid slicing mid-syllable through sustained speech (#317).
DIP_POWER = 10 ** (-35.0 / 10.0)
AUDIBLE_POWER = 0.0001
MIN_TAIL_SEC = 0.35
with sf.SoundFile(req['inst']) as inst, sf.SoundFile(req['vocal']) as vocal:
    sr = inst.samplerate
    window = round(sr * 0.020)
    pre_pad = round(sr * 0.060)
    min_tail_frames = round(sr * MIN_TAIL_SEC)
    if sr != vocal.samplerate or vocal.channels != 1:
        raise ValueError('Unexpected tail stem format')
    with sf.SoundFile(req['out'], 'w', sr, inst.channels, subtype='FLOAT') as out:
        for index, tail in enumerate(req['tails']):
            start = round(tail['tailStart'] * sr)
            end = min(round(tail['tailEnd'] * sr), inst.frames, vocal.frames)
            if start < inst.tell() or end - start < min_tail_frames:
                continue
            probe_start = max(inst.tell(), start - pre_pad)
            vocal.seek(probe_start)
            probe = vocal.read(end - probe_start, dtype='float32')
            n_blocks = len(probe) // window
            if n_blocks < 3:
                continue
            powers = np.mean(probe[:n_blocks * window].reshape(n_blocks, window) ** 2, axis=1)
            start_block = max(0, (start - probe_start) // window)
            # Require a vocal energy dip near tailStart; if speech is still sustained, slide to the first dip.
            boundary_slice = powers[max(0, start_block - 3):min(n_blocks, start_block + 2)]
            if len(boundary_slice) == 0 or np.min(boundary_slice) >= DIP_POWER:
                forward_dips = np.flatnonzero(powers[start_block:] < DIP_POWER)
                if len(forward_dips) == 0:
                    continue
                start = probe_start + (start_block + int(forward_dips[0])) * window
                if start < inst.tell() or end - start < min_tail_frames:
                    continue
            vocal.seek(start)
            reaction = vocal.read(end - start, dtype='float32')
            # Require at least 60 ms of audible signal in 20 ms windows (-40 dBFS RMS).
            blocks = reaction[:(len(reaction) // window) * window].reshape(-1, window)
            if np.count_nonzero(np.mean(blocks ** 2, axis=1) >= AUDIBLE_POWER) < 3:
                continue
            while inst.tell() < start:
                out.write(inst.read(min(start - inst.tell(), sr), dtype='float32'))
            fade = min(round(sr * 0.030), len(reaction) // 2)
            ramp = np.linspace(0, 1, fade, dtype='float32')
            reaction[:fade] *= ramp
            reaction[-fade:] *= ramp[::-1]
            bed = inst.read(len(reaction), dtype='float32', always_2d=True)
            out.write(np.clip(bed + reaction[:, None], -1, 1))
            applied.append({'index': index, 'tailStart': start / sr, 'tailEnd': end / sr})
        for block in inst.blocks(blocksize=sr, dtype='float32'):
            out.write(block)
with open(req['applied'], 'w', encoding='utf-8') as result:
    json.dump(applied, result)
`;
    if (!await this.runPythonInline(mixPy, {
      inst: instWav, vocal: vocalWav, out: mixedWav, applied: appliedPath, tails: candidates
    }, signal)) {
      throw new Error('UVR tail mix failed');
    }
    const applied = JSON.parse(fs.readFileSync(appliedPath, 'utf8')) as Array<{ index: number; tailStart: number; tailEnd: number }>;
    if (!applied.length) return [];
    const mixedMp3 = path.join(workDir, 'tail_mixed.mp3');
    await this.ctx.runFfmpegSimple(['-y', '-i', mixedWav, '-c:a', 'libmp3lame', '-b:a', '192k', mixedMp3], signal);
    signal.throwIfAborted();
    fs.renameSync(mixedMp3, instrumentalPath);
    return applied.map(({ index, tailStart, tailEnd }) => {
      const candidate = candidates[index];
      const safeStart = Math.max(candidate.tailStart, Math.min(tailStart, tailEnd));
      return {
        ...candidate,
        end: safeStart,
        tailStart: safeStart,
        tailEnd: Math.min(tailEnd, candidate.tailEnd)
      };
    });
  }

  private async runAudioSeparator(opts: {
    uvrCmd: { cmd: string; prefixArgs: string[] };
    inputWav: string;
    outDir: string;
    outputFormat: 'wav' | 'mp3';
    modelsDir: string;
    modelName: string;
    useGpu: boolean;
    signal: AbortSignal;
    progressStart: number;
    progressSpan: number;
    labelPrefix: string;
  }): Promise<void> {
    const uvrArgs = [
      ...opts.uvrCmd.prefixArgs,
      opts.inputWav,
      '--output_dir',
      opts.outDir,
      '--output_format',
      opts.outputFormat,
      '--model_file_dir',
      opts.modelsDir,
      '--model_filename',
      opts.modelName,
      ...(opts.useGpu ? ['--use_autocast'] : [])
    ];

    await new Promise<void>((resolve, reject) => {
      const child = spawn(opts.uvrCmd.cmd, uvrArgs, { windowsHide: true });
      const finishDownload = watchModelDownload(child.stderr, 'uvr', path.basename(opts.modelName));
      this.ctx.activeChildProcess = child;
      let outputTail = '';
      let fakePct = opts.progressStart;
      const maxFakePct = Math.min(90, opts.progressStart + Math.max(2, opts.progressSpan - 2));

      const onAbort = () => {
        if (!child.killed) child.kill('SIGTERM');
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      const handleOutput = (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        outputTail = (outputTail + text).slice(-1500);
        const pctMatch = text.match(/(\d{1,3})%/);
        if (pctMatch) {
          const rawPct = Math.min(100, Number(pctMatch[1]));
          const mapped = opts.progressStart + Math.round((rawPct / 100) * opts.progressSpan);
          this.ctx.emitProgress('uvr', `${opts.labelPrefix} (${rawPct}%)...`, mapped);
        } else if (fakePct < maxFakePct) {
          fakePct = Math.min(maxFakePct, fakePct + 1);
          this.ctx.emitProgress('uvr', `${opts.labelPrefix} (${opts.modelName})...`, fakePct);
        }
      };

      child.stdout.on('data', handleOutput);
      child.stderr.on('data', handleOutput);

      child.on('error', (err) => {
        finishDownload(false);
        opts.signal.removeEventListener('abort', onAbort);
        if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
        reject(err);
      });

      child.on('close', (code) => {
        finishDownload(code === 0 && !opts.signal.aborted);
        opts.signal.removeEventListener('abort', onAbort);
        if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
        if (code === 0) {
          resolve();
        } else if (opts.signal.aborted || child.killed) {
          reject(new Error('İşlem kullanıcı tarafından iptal edildi.'));
        } else {
          reject(new Error(`UVR ayrıştırma başarısız (kod ${code}): ${outputTail.slice(-260)}`));
        }
      });
    });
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
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        const child = spawn(pyCmd, ['-c', code], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
        this.ctx.activeChildProcess = child;
        const onAbort = () => {
          if (!child.killed) child.kill('SIGTERM');
          resolve(false);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        child.on('error', () => {
          signal?.removeEventListener('abort', onAbort);
          if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
          resolve(false);
        });
        child.on('close', (exitCode) => {
          signal?.removeEventListener('abort', onAbort);
          if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
          resolve(exitCode === 0);
        });
        child.stdin.on('error', () => resolve(false));
        try {
          child.stdin.write(JSON.stringify(payload));
          child.stdin.end();
        } catch {
          resolve(false);
        }
      });

    return (await execPy('py')) || (await execPy('python'));
  }
}
