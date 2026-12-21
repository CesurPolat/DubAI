import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { TtsReferenceEntry } from '../ai/ai.types';
import { ConfigService, type StudioSettings } from '../../services/config.service';
import type { DubbingContext } from './dubbing-context';
import { execFilePromise, isKeepOriginalText, type SynthesizeDubRequest } from './dubbing.types';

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
  timeline: SynthesizeDubRequest['segments'];
  group: { segmentIds: string[]; start: number; end: number };
  speakerKey: string;
  fixedRefs: string[];
  previousDub?: CleanDubReference;
  maxRefs: number;
  settings: StudioSettings['dubbing'];
  forceInstructions: boolean;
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
  constructor(private readonly ctx: DubbingContext) {}

  public async resolveSegmentReferences(
    request: SegmentReferenceRequest
  ): Promise<{ refs: TtsReferenceEntry[]; refHash: string }> {
    const { maxRefs, fixedRefs, settings, previousDub } = request;
    const identity = fixedRefs.slice(0, maxRefs);
    const selected: Array<string | CleanDubReference> = [];
    if (maxRefs > 0) {
      if (settings.ttsRefMode === 'fixed') {
        selected.push(...identity);
      } else if (settings.ttsRefMode === 'per-line' || maxRefs === 1) {
        const own = await this.prepareSegmentReference(request, 2_000_000);
        if (own) selected.push(own);
        else selected.push(...identity.slice(0, 1));
      } else {
        selected.push(...identity.slice(0, 1));
        if (previousDub && fs.existsSync(previousDub.path)) selected.push(previousDub);
        if (selected.length < maxRefs) {
          const own = await this.prepareSegmentReference(request, 1_200_000);
          if (own) selected.push(own);
        }
      }
    }

    const refs = selected.map((ref) => typeof ref === 'string' ? ref : {
      path: ref.path,
      ...(settings.sendRefTranscriptText && ref.text ? { text: ref.text } : {})
    });
    const signatures = selected.map((ref) => typeof ref === 'string'
      ? [path.basename(ref)]
      : [ref.hash, settings.sendRefTranscriptText ? ref.text : '']);
    const refHash = crypto.createHash('sha256')
      .update(JSON.stringify([
        request.speakerKey, signatures, settings.ttsRefSource, settings.ttsRefClipCount,
        settings.normalizeRefLufs, settings.sendRefTranscriptText,
        settings.sendInstructionsWithRef || request.forceInstructions
      ]))
      .digest('hex');
    return { refs, refHash };
  }

  private async prepareSegmentReference(
    { projectId, sourceFilePath, timeline, group, settings }: SegmentReferenceRequest,
    minDurationUs: number
  ): Promise<CleanDubReference | undefined> {
    if (!sourceFilePath || !fs.existsSync(sourceFilePath)) return undefined;

    const memberIds = new Set(group.segmentIds);
    const members = timeline.filter((seg) => memberIds.has(seg.id)).sort((a, b) => a.start - b.start);
    if (members.length === 0) return undefined;

    // Stay within the original subtitle bounds even if alignment extended the group.
    const firstStart = members[0].start;
    const lastEnd = Math.max(...members.map((seg) => seg.end));
    let start = Math.max(0, group.start, firstStart);
    let end = Math.min(group.end, lastEnd);
    for (const seg of timeline) {
      if (memberIds.has(seg.id) || !Number.isFinite(seg.start) ||
          !Number.isFinite(seg.end) || seg.end <= seg.start) continue;
      if (seg.start <= firstStart) start = Math.max(start, seg.end);
      else end = Math.min(end, seg.start);
    }
    const startUs = Math.ceil(start * 1_000_000);
    const durationUs = Math.floor(end * 1_000_000) - startUs;
    if (!Number.isFinite(durationUs) || durationUs < minDurationUs) return undefined;

    const originalTexts = members.map((seg) => seg.originalText?.trim());
    const text = settings.sendRefTranscriptText && start === firstStart && end === lastEnd &&
      originalTexts.every(Boolean) ? originalTexts.join(' ').replace(/\s+/g, ' ') : '';
    const minMeanDb = Math.max(-31, settings.refMinVolumeDb);
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const tempId = crypto.randomUUID();
    const raw = path.join(refsDir, `tmp_seg_raw_${tempId}.wav`);
    const normalized = path.join(refsDir, `tmp_seg_norm_${tempId}.wav`);
    try {
      const sourceStat = fs.statSync(sourceFilePath);
      const hash = crypto.createHash('sha256').update(JSON.stringify([
        'segment-v1', sourceFilePath, sourceStat.size, sourceStat.mtimeMs, startUs, durationUs,
        minDurationUs, minMeanDb, settings.normalizeRefLufs
      ])).digest('hex').slice(0, 24);
      const clipPath = path.join(refsDir, `seg_${hash}.wav`);
      if (fs.existsSync(clipPath)) return { path: clipPath, text, hash };

      const pcmArgs = ['-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le'];
      await execFilePromise('ffmpeg', [
        '-y', '-ss', (startUs / 1_000_000).toFixed(6), '-i', sourceFilePath,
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
    segments: Array<{ start: number; end: number; speaker?: string; originalText?: string; translatedText: string }>,
    maxRefsPerSpeaker: number
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (!sourceFilePath || !fs.existsSync(sourceFilePath) || maxRefsPerSpeaker <= 0) {
      return result;
    }

    const MIN_REF_US = 1_200_000;
    const MIN_SHORT_REF_US = 800_000;
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const bySpeaker = new Map<string, Array<{ startUs: number; durationUs: number; score: number }>>();
    const timeline = segments
      .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let previousEnd = 0;
    for (const [index, seg] of timeline.entries()) {
      const startUs = Math.ceil(Math.max(0, seg.start, previousEnd) * 1_000_000);
      const endUs = Math.floor(Math.min(seg.end, timeline[index + 1]?.start ?? seg.end) * 1_000_000);
      previousEnd = Math.max(previousEnd, seg.end);
      const durationUs = Math.min(9_000_000, endUs - startUs);
      if (durationUs < MIN_SHORT_REF_US || isKeepOriginalText(seg.translatedText)) continue;

      const key = (seg.speaker || 'konuşmacı 1').trim().toLowerCase();
      const arr = bySpeaker.get(key) || [];
      const idealDist = Math.abs(durationUs / 1_000_000 - 5.5);
      const textLen = (seg.originalText || seg.translatedText || '').trim().length;
      arr.push({ startUs, durationUs, score: 10 - idealDist + Math.min(textLen / 40, 2) });
      bySpeaker.set(key, arr);
    }

    const dubSettings = ConfigService.getStudioSettings().dubbing;
    const MIN_CLEAN_MEAN_DB = dubSettings.refMinVolumeDb;
    const normalizeRefLufs = dubSettings.normalizeRefLufs;
    const sourceStat = fs.statSync(sourceFilePath);
    const sourceSignature = JSON.stringify([
      'v3', sourceFilePath, sourceStat.size, sourceStat.mtimeMs, normalizeRefLufs, MIN_CLEAN_MEAN_DB
    ]);

    for (const [speakerKey, segs] of bySpeaker.entries()) {
      const preferred = segs.filter((s) => s.durationUs >= MIN_REF_US).sort((a, b) => b.score - a.score);
      const shorter = segs.filter((s) => s.durationUs < MIN_REF_US).sort((a, b) => b.durationUs - a.durationUs);

      const speakerHash = crypto.createHash('md5').update(speakerKey).digest('hex').slice(0, 10);
      const clipPaths: string[] = [];
      const chosenStarts: number[] = [];

      const preferredAttempts = Math.max(maxRefsPerSpeaker * 4, 8);
      for (const [attempt, { startUs, durationUs }] of [...preferred, ...shorter].entries()) {
        if (clipPaths.length >= maxRefsPerSpeaker) break;
        if (clipPaths.length > 0 && (attempt >= preferredAttempts || durationUs < MIN_REF_US)) break;
        if (chosenStarts.some((start) => Math.abs(start - startUs) < 5_000_000)) continue;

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
          chosenStarts.push(startUs);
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
              sourceFilePath,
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
        chosenStarts.push(startUs);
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
