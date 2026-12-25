import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { TtsReferenceEntry } from '../ai/ai.types';
import { ConfigService, type StudioSettings } from '../../services/config.service';
import type { DubbingContext } from './dubbing-context';
import type { SeparatedSegmentClip } from './overlap-separation.service';
import { execFilePromise, isKeepOriginalText, type SynthesizeDubRequest } from './dubbing.types';
import { isHighIntensityEmotion, resolveVoiceIdentityKey } from './scene-emotion.service';

const REF_LOUDNESS_FILTER = 'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11';
const MIN_PEAK_DB = -16;

export interface CleanDubReference {
  path: string;
  text: string;
  hash: string;
}

interface SegmentReferenceRequest {
  projectId: string;
  sourceFilePath?: string;
  separatedSegmentClips?: ReadonlyMap<string, SeparatedSegmentClip>;
  timeline: SynthesizeDubRequest['segments'];
  group: { segmentIds: string[]; start: number; end: number };
  speakerKey: string;
  isolateOwnLine?: boolean;
  fixedRefs: string[];
  previousDub?: CleanDubReference;
  maxRefs: number;
  settings: StudioSettings['dubbing'];
  forceInstructions?: boolean;
  speakingStyle?: string;
  text?: string;
}

export function shouldPinIdentityReference(
  speakingStyle: string | undefined,
  text: string | undefined,
  settings: Pick<StudioSettings['dubbing'], 'ttsRefMode'>
): boolean {
  return settings.ttsRefMode === 'per-line' && isHighIntensityEmotion(speakingStyle, text);
}

function extractOpeningToken(text?: string): string {
  if (!text) return '';
  const cleaned = text
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/^[\s"'“”‘’«»(\[—–\-.,!?…:;]+/, '')
    .trim();
  const first = cleaned.split(/[\s.,!?…:;—–\-"'“”‘’()\[\]]+/)[0] || '';
  return first
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Returns true when the translated line opens with the same word/proper noun as the original line
 * (e.g. "Lohman is... dead." -> "Lohman... öldü." or "Ruijerd began..." -> "Ruijerd bana...").
 * Feeding the segment's own original Japanese clip as a per-line reference in this case frequently
 * causes autoregressive voice-cloning models to echo the original Japanese continuation instead of Turkish.
 */
export function hasSharedOpeningToken(originalText?: string, translatedText?: string): boolean {
  const orig = extractOpeningToken(originalText);
  const tr = extractOpeningToken(translatedText);
  if (orig.length < 3 || tr.length < 3) return false;
  if (orig === tr) return true;
  const minPrefix = Math.min(orig.length, tr.length);
  return minPrefix >= 4 && (orig.startsWith(tr) || tr.startsWith(orig));
}

export function passesContinuityDriftGuard(
  fallbackUsed: boolean,
  clipped: boolean,
  tempo: number,
  effectiveDurationSec: number
): boolean {
  return !fallbackUsed && !clipped && tempo <= 1.15 && effectiveDurationSec >= 1.2;
}

export class TtsReferenceService {
  private readonly durationByPath = new Map<string, { stamp: string; duration: Promise<number | null> }>();
  constructor(private readonly ctx: Pick<DubbingContext, 'getProjectSubDir' | 'probeAudioDuration'>) {}

  public async resolveSegmentReferences(
    request: SegmentReferenceRequest
  ): Promise<{
    refs: TtsReferenceEntry[];
    refHash: string;
    shortestRefSec: number | null;
    fellBackFromPerLine: boolean;
    autoForceInstructions: boolean;
  }> {
    const { maxRefs, fixedRefs, settings, previousDub } = request;
    const identity = fixedRefs.slice(0, maxRefs);
    const selected: Array<string | CleanDubReference> = [];
    let usedOwnLineRef = false;
    const firstSegId = request.group.segmentIds[0];
    const firstSeg = firstSegId ? request.timeline.find((s) => s.id === firstSegId) : undefined;
    const pinIdentity = identity.length > 0 && shouldPinIdentityReference(
      request.speakingStyle ?? firstSeg?.speakingStyle,
      request.text ?? firstSeg?.translatedText,
      settings
    );
    const skipOwnLineForEcho = Boolean(
      firstSeg && hasSharedOpeningToken(firstSeg.originalText, firstSeg.translatedText)
    );
    if (maxRefs > 0) {
      if (request.isolateOwnLine) {
        const own = await this.prepareSegmentReference(request, 800_000);
        usedOwnLineRef = Boolean(own);
        if (own) selected.push(own);
      } else if (settings.ttsRefMode === 'fixed') {
        selected.push(...identity);
      } else if (settings.ttsRefMode === 'per-line' || maxRefs === 1) {
        if (pinIdentity) selected.push(identity[0]);
        const own = skipOwnLineForEcho || selected.length >= maxRefs
          ? undefined : await this.prepareSegmentReference(request, 2_000_000);
        usedOwnLineRef = Boolean(own);
        if (own) selected.push(own);
        else if (!pinIdentity) selected.push(...identity.slice(0, 1));
      } else {
        selected.push(...identity.slice(0, 1));
        if (previousDub && fs.existsSync(previousDub.path)) selected.push(previousDub);
        if (selected.length < maxRefs && !skipOwnLineForEcho) {
          const own = await this.prepareSegmentReference(request, 1_200_000);
          if (own) selected.push(own);
        }
      }
    }

    const refs = selected.map((ref) => typeof ref === 'string' ? ref : {
      path: ref.path,
      ...(settings.sendRefTranscriptText && ref.text ? { text: ref.text } : {})
    });
    const durations = await Promise.all(refs.map((ref) => this.getReferenceDuration(typeof ref === 'string' ? ref : ref.path)));
    const knownDurations = durations.filter((duration): duration is number => duration !== null);
    const shortestRefSec = knownDurations.length ? Math.min(...knownDurations) : null;
    const fellBackFromPerLine = (settings.ttsRefMode === 'per-line' || maxRefs === 1) &&
      !usedOwnLineRef && selected.length > 0;
    const autoForceInstructions =
      request.forceInstructions !== false &&
      ((pinIdentity && maxRefs === 1) || (settings.autoForceInstructionsShortRef &&
        ((shortestRefSec !== null && shortestRefSec < 2) || fellBackFromPerLine)));
    const signatures = selected.map((ref) => typeof ref === 'string'
      ? [path.basename(ref)]
      : [ref.hash, settings.sendRefTranscriptText ? ref.text : '']);
    const effectiveSendInstructions =
      request.forceInstructions === false
        ? Boolean(settings.sendInstructionsWithRef)
        : Boolean(settings.sendInstructionsWithRef || request.forceInstructions || autoForceInstructions);
    const refHash = crypto.createHash('sha256')
      .update(JSON.stringify([
        request.speakerKey, signatures, settings.ttsRefSource, settings.ttsRefClipCount,
        settings.normalizeRefLufs, settings.sendRefTranscriptText,
        effectiveSendInstructions,
        ...(request.isolateOwnLine ? ['isolated-per-line'] : [])
      ]))
      .digest('hex');
    return { refs, refHash, shortestRefSec, fellBackFromPerLine, autoForceInstructions };
  }

  private async getReferenceDuration(filePath: string): Promise<number | null> {
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) return null;
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const cached = this.durationByPath.get(filePath);
    if (cached?.stamp === stamp) return cached.duration;
    const duration = this.readPcmWavDuration(filePath, stat.size)
      .catch(() => null)
      .then(async (wavDuration) => {
        if (wavDuration !== null) return wavDuration;
        const probed = await this.ctx.probeAudioDuration(filePath).catch(() => 0);
        return Number.isFinite(probed) && probed > 0 ? probed : null;
      });
    this.durationByPath.set(filePath, { stamp, duration });
    if (await duration === null && this.durationByPath.get(filePath)?.duration === duration) {
      this.durationByPath.delete(filePath);
    }
    return duration;
  }

  private async readPcmWavDuration(filePath: string, size: number): Promise<number | null> {
    if (path.extname(filePath).toLowerCase() !== '.wav') return null;
    const file = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;

      let isExpectedPcm = false;
      // FFmpeg may put metadata chunks between the format and audio data headers.
      for (let offset = 12; offset + 8 <= bytesRead;) {
        const tag = buffer.toString('ascii', offset, offset + 4);
        const length = buffer.readUInt32LE(offset + 4);
        const data = offset + 8;
        if (tag === 'fmt ' && length >= 16 && data + 16 <= bytesRead) {
          isExpectedPcm = buffer.readUInt16LE(data) === 1 && buffer.readUInt16LE(data + 2) === 1 &&
            buffer.readUInt32LE(data + 4) === 24000 && buffer.readUInt16LE(data + 14) === 16;
        }
        if (tag === 'data') {
          return isExpectedPcm && length > 0 && data + length <= size ? length / 48000 : null;
        }
        offset = data + length + (length % 2);
      }
      return null;
    } finally {
      await file.close();
    }
  }

  private async prepareSegmentReference(
    { projectId, sourceFilePath, timeline, group, settings, separatedSegmentClips }: SegmentReferenceRequest,
    minDurationUs: number
  ): Promise<CleanDubReference | undefined> {
    const separated = group.segmentIds.length === 1 ? separatedSegmentClips?.get(group.segmentIds[0]) : undefined;
    const clip = separated && fs.existsSync(separated.clipPath) ? separated : undefined;
    const inputPath = clip?.clipPath ?? sourceFilePath;
    if (!inputPath || !fs.existsSync(inputPath)) return undefined;

    const memberIds = new Set(group.segmentIds);
    const members = timeline.filter((seg) => memberIds.has(seg.id)).sort((a, b) => a.start - b.start);
    if (members.length === 0) return undefined;
    const identities = new Set(members.map((seg) => resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg)));
    if (identities.size > 1) return undefined;

    // Stay within the original subtitle bounds even if alignment extended the group.
    const firstStart = members[0].start;
    const lastEnd = Math.max(...members.map((seg) => seg.end));
    let start = Math.max(0, group.start, firstStart);
    let end = Math.min(group.end, lastEnd);
    if (!clip) {
      for (const seg of timeline) {
        if (memberIds.has(seg.id) || !Number.isFinite(seg.start) ||
            !Number.isFinite(seg.end) || seg.end <= seg.start) continue;
        if (seg.start <= firstStart) start = Math.max(start, seg.end);
        else end = Math.min(end, seg.start);
      }
    }
    const startUs = clip ? Math.round(Math.max(0, clip.start) * 1_000_000) : Math.ceil(start * 1_000_000);
    const endUs = clip ? Math.round(clip.end * 1_000_000) : Math.floor(end * 1_000_000);
    const durationUs = endUs - startUs;
    if (!Number.isFinite(durationUs) || durationUs < minDurationUs) return undefined;

    const originalTexts = members.map((seg) => seg.originalText?.trim());
    const text = settings.sendRefTranscriptText && (clip || (start === firstStart && end === lastEnd)) &&
      originalTexts.every(Boolean) ? originalTexts.join(' ').replace(/\s+/g, ' ') : '';
    const minMeanDb = Math.max(-31, settings.refMinVolumeDb);
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const tempId = crypto.randomUUID();
    const raw = path.join(refsDir, `tmp_seg_raw_${tempId}.wav`);
    const normalized = path.join(refsDir, `tmp_seg_norm_${tempId}.wav`);
    try {
      const sourceStat = fs.statSync(inputPath);
      const hash = crypto.createHash('sha256').update(JSON.stringify([
        'segment-v1', inputPath, sourceStat.size, sourceStat.mtimeMs, startUs, durationUs,
        minDurationUs, minMeanDb, settings.normalizeRefLufs
      ])).digest('hex').slice(0, 24);
      const clipPath = path.join(refsDir, `seg_${hash}.wav`);
      if (fs.existsSync(clipPath)) return { path: clipPath, text, hash };

      const pcmArgs = ['-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le'];
      await execFilePromise('ffmpeg', [
        '-y', '-ss', (startUs / 1_000_000).toFixed(6), '-i', inputPath,
        '-t', (durationUs / 1_000_000).toFixed(6), '-map', '0:a:0', '-vn', ...pcmArgs, raw
      ]);
      const actualDuration = await this.ctx.probeAudioDuration(raw);
      if (!(actualDuration >= minDurationUs / 1_000_000)) return undefined;
      const vol = await this.probeAudioVolumeDb(raw);
      if (!vol || vol.meanDb < minMeanDb || vol.maxDb < MIN_PEAK_DB) return undefined;

      if (settings.normalizeRefLufs) {
        await execFilePromise('ffmpeg', ['-y', '-i', raw, '-af', REF_LOUDNESS_FILTER, ...pcmArgs, normalized]);
      }
      fs.renameSync(settings.normalizeRefLufs ? normalized : raw, clipPath);
      return { path: clipPath, text, hash };
    } catch {
      return undefined;
    } finally {
      for (const temporaryPath of [raw, normalized]) {
        try { fs.rmSync(temporaryPath, { force: true }); } catch {}
      }
    }
  }

  public async prepareSpeakerReferenceClips(
    projectId: string,
    sourceFilePath: string | undefined,
    segments: ReadonlyArray<Omit<SynthesizeDubRequest['segments'][number], 'id' | 'voice'> & { id?: string }>,
    maxRefsPerSpeaker: number,
    separatedSegmentClips?: ReadonlyMap<string, SeparatedSegmentClip>
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    const originalPath = sourceFilePath && fs.existsSync(sourceFilePath) ? sourceFilePath : undefined;
    if (maxRefsPerSpeaker <= 0 || (!originalPath && !separatedSegmentClips?.size)) {
      return result;
    }

    const MIN_REF_US = 1_200_000;
    const MIN_SHORT_REF_US = 800_000;
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const bySpeaker = new Map<string, Array<{
      inputPath: string; startUs: number; durationUs: number; timelineStartUs: number; score: number; highEmotion: boolean;
    }>>();
    const timeline = segments
      .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let previousEnd = 0;
    for (const [index, seg] of timeline.entries()) {
      let startUs = Math.ceil(Math.max(0, seg.start, previousEnd) * 1_000_000);
      const endUs = Math.floor(Math.min(seg.end, timeline[index + 1]?.start ?? seg.end) * 1_000_000);
      previousEnd = Math.max(previousEnd, seg.end);
      let durationUs = Math.min(9_000_000, endUs - startUs);
      let inputPath = originalPath;
      let timelineStartUs = startUs;
      if (durationUs < MIN_REF_US || !inputPath) {
        const clip = seg.id ? separatedSegmentClips?.get(seg.id) : undefined;
        if (clip && fs.existsSync(clip.clipPath)) {
          const separatedStartUs = Math.round(Math.max(0, clip.start) * 1_000_000);
          const separatedDurationUs = Math.min(9_000_000, Math.round(clip.end * 1_000_000) - separatedStartUs);
          if (separatedDurationUs >= MIN_SHORT_REF_US) {
            inputPath = clip.clipPath;
            startUs = separatedStartUs;
            durationUs = separatedDurationUs;
            timelineStartUs = Math.round(seg.start * 1_000_000);
          }
        }
      }
      if (!inputPath || durationUs < MIN_SHORT_REF_US || isKeepOriginalText(seg.translatedText)) continue;

      const key = resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg);
      const arr = bySpeaker.get(key) || [];
      const idealDist = Math.abs(durationUs / 1_000_000 - 5.5);
      const textLen = (seg.originalText || seg.translatedText || '').trim().length;
      const highEmotion = isHighIntensityEmotion(seg.speakingStyle, seg.translatedText);
      arr.push({ inputPath, startUs, durationUs, timelineStartUs, score: 10 - idealDist + Math.min(textLen / 40, 2), highEmotion });
      bySpeaker.set(key, arr);
    }

    const dubSettings = ConfigService.getStudioSettings().dubbing;
    const MIN_CLEAN_MEAN_DB = dubSettings.refMinVolumeDb;
    const normalizeRefLufs = dubSettings.normalizeRefLufs;
    const sourceSignatures = new Map<string, string>();

    for (const [speakerKey, segs] of bySpeaker.entries()) {
      const preferred = segs.filter((s) => s.durationUs >= MIN_REF_US)
        .sort((a, b) => Number(a.highEmotion) - Number(b.highEmotion) || b.score - a.score);
      const shorter = segs.filter((s) => s.durationUs < MIN_REF_US)
        .sort((a, b) => Number(a.highEmotion) - Number(b.highEmotion) || b.durationUs - a.durationUs);

      const speakerHash = crypto.createHash('md5').update(speakerKey).digest('hex').slice(0, 10);
      const clipPaths: string[] = [];
      const chosenStarts: number[] = [];

      const preferredAttempts = Math.max(maxRefsPerSpeaker * 4, 8);
      for (const [attempt, { inputPath, startUs, durationUs, timelineStartUs }] of [...preferred, ...shorter].entries()) {
        if (clipPaths.length >= maxRefsPerSpeaker) break;
        if (clipPaths.length > 0 && (attempt >= preferredAttempts || durationUs < MIN_REF_US)) break;
        if (chosenStarts.some((start) => Math.abs(start - timelineStartUs) < 5_000_000)) continue;

        let sourceSignature = sourceSignatures.get(inputPath);
        if (!sourceSignature) {
          try {
            const stat = fs.statSync(inputPath);
            sourceSignature = JSON.stringify(['v3', inputPath, stat.size, stat.mtimeMs, normalizeRefLufs, MIN_CLEAN_MEAN_DB]);
            sourceSignatures.set(inputPath, sourceSignature);
          } catch {
            continue;
          }
        }

        // 24 kHz, 16-bit mono PCM, plus the minimum WAV header.
        const minWavBytes = (durationUs >= MIN_REF_US ? MIN_REF_US : MIN_SHORT_REF_US) * 48_000 / 1_000_000 + 44;
        const clipHash = crypto
          .createHash('md5')
          .update(JSON.stringify([sourceSignature, startUs, durationUs]))
          .digest('hex')
          .slice(0, 8);
        const outWav = path.join(refsDir, `ref_${speakerHash}_${clipPaths.length}_${clipHash}.wav`);

        if (fs.existsSync(outWav) && fs.statSync(outWav).size >= minWavBytes) {
          clipPaths.push(outWav);
          chosenStarts.push(timelineStartUs);
          continue;
        }

        const tempId = crypto.randomUUID();
        const rawTmpWav = path.join(refsDir, `tmp_raw_${tempId}.wav`);
        try {
          await execFilePromise(
            'ffmpeg',
            [
              '-y',
              '-ss',
              (startUs / 1_000_000).toFixed(6),
              '-i',
              inputPath,
              '-t',
              (durationUs / 1_000_000).toFixed(6),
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

        if (!fs.existsSync(rawTmpWav) || fs.statSync(rawTmpWav).size < minWavBytes) {
          try { if (fs.existsSync(rawTmpWav)) fs.unlinkSync(rawTmpWav); } catch {}
          continue;
        }

        const vol = await this.probeAudioVolumeDb(rawTmpWav);
        if (!vol || vol.meanDb < MIN_CLEAN_MEAN_DB || vol.maxDb < MIN_PEAK_DB) {
          try { fs.unlinkSync(rawTmpWav); } catch {}
          continue;
        }

        const normalizedTmpWav = path.join(refsDir, `tmp_norm_${tempId}.wav`);
        try {
          let readyWav = rawTmpWav;
          if (normalizeRefLufs) {
            try {
              await execFilePromise(
                'ffmpeg',
                [
                  '-y',
                  '-i',
                  rawTmpWav,
                  '-af',
                  REF_LOUDNESS_FILTER,
                  '-ar',
                  '24000',
                  '-ac',
                  '1',
                  '-c:a',
                  'pcm_s16le',
                  normalizedTmpWav
                ],
                { maxBuffer: 10 * 1024 * 1024 }
              );
              if (fs.statSync(normalizedTmpWav).size >= minWavBytes) readyWav = normalizedTmpWav;
            } catch {
              // The clean raw clip is still usable if normalization fails.
            }
          }
          fs.renameSync(readyWav, outWav);
        } catch {
          continue;
        } finally {
          try { fs.rmSync(rawTmpWav, { force: true }); } catch {}
          try { fs.rmSync(normalizedTmpWav, { force: true }); } catch {}
        }

        clipPaths.push(outWav);
        chosenStarts.push(timelineStartUs);
      }

      if (clipPaths.length > 0) {
        result.set(speakerKey, clipPaths);
      }
    }

    return result;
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
}
