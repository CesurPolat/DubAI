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
    type RefCandidateSeg = { start: number; end: number; speaker?: string; originalText?: string; translatedText: string };
    const result = new Map<string, string[]>();
    if (!sourceFilePath || !fs.existsSync(sourceFilePath) || maxRefsPerSpeaker <= 0) {
      return result;
    }

    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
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
