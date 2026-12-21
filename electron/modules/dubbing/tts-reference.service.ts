import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../../services/config.service';
import type { DubbingContext } from './dubbing-context';
import { execFilePromise, isKeepOriginalText } from './dubbing.types';

export class TtsReferenceService {
  constructor(private readonly ctx: DubbingContext) {}

  public buildRefCacheSalt(speakerKey: string, refPaths: string[], forceInstructions = false): string {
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
    const MIN_CLEAN_MAX_DB = -16.0;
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
        if (!vol || vol.meanDb < MIN_CLEAN_MEAN_DB || vol.maxDb < MIN_CLEAN_MAX_DB) {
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
                  'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11',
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
