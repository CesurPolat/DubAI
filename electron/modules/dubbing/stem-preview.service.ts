import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DubbingContext } from './dubbing-context';
import type { NonDialogueMetaFields } from './non-dialogue-meta';
import { findOverlappingSegmentGroups } from './overlap-separation.service';

export interface StemPreviewRequest {
  projectId: string;
  sourceFilePath?: string;
  vocalPath?: string;
  instrumentalPath?: string;
  backingVocalPath?: string;
  cleanBackgroundPath?: string;
  dubTrackPath?: string;
  segments: Array<{ id: string; start: number; end: number } & NonDialogueMetaFields>;
}

export interface StemPreviewSources {
  vocal?: string;
  backing?: string;
  background?: string;
  dub?: string;
}

function fileInfo(file?: string) {
  if (!file) return;
  try {
    const stat = statSync(file);
    if (stat.isFile() && stat.size) return { file, size: stat.size, mtime: stat.mtimeMs };
  } catch { /* Source has been removed or is still being generated. */ }
  return;
}

function cachedPairs(req: StemPreviewRequest, root: string) {
  const sources = [fileInfo(req.vocalPath), fileInfo(req.sourceFilePath)];
  const pairs = [];
  for (const { windowStart, windowEnd, segments } of findOverlappingSegmentGroups(req.segments)) {
    for (const src of sources) {
      if (!src) continue;
      // Same cache identity as OverlapSeparationService. Never run separation on a playback request.
      const key = createHash('sha1').update(JSON.stringify([
        'mossformer2-v1', src.file, src.size, src.mtime,
        Math.round(windowStart * 1000), Math.round(windowEnd * 1000)
      ])).digest('hex');
      const directory = join(root, key);
      const first = fileInfo(join(directory, 's1.wav'));
      const second = fileInfo(join(directory, 's2.wav'));
      if (!first || !second || !fileInfo(join(directory, 'meta.json'))) continue;
      // Strip separator padding. Adjacent padded windows can intersect.
      const start = Math.max(0, Math.round(segments[0].start * 100) / 100);
      const end = Math.round(Math.max(...segments.map(s => s.end)) * 100) / 100;
      const offset = 44 + Math.round((start - windowStart) * 16000) * 2;
      const length = Math.round((end - start) * 16000) * 2;
      if (offset < 44 || length <= 0 || Math.min(first.size, second.size) < offset + length) continue;
      pairs.push({ first, second, start, end, offset, length });
      break;
    }
  }
  return pairs;
}

type Pairs = ReturnType<typeof cachedPairs>;

// MossFormer2 writes mono PCM16, 16 kHz WAV. Position the two tracks with sparse writes
// so large projects need only two FFmpeg inputs regardless of overlap count.
async function placeWindows(pairs: Pairs, lane: 'first' | 'second', file: string) {
  const out = await open(file, 'wx');
  try {
    for (const pair of pairs) {
      const pcm = await readFile(pair[lane].file);
      if (pcm.toString('ascii', 36, 40) !== 'data' || pcm.readUInt32LE(24) !== 16000 ||
          pcm.readUInt16LE(22) !== 1 || pcm.readUInt16LE(34) !== 16) throw new Error('Invalid separated stem');
      await out.write(pcm, pair.offset, pair.length, Math.round(pair.start * 16000) * 2);
    }
  } finally {
    await out.close();
  }
}

export class StemPreviewService {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly ctx: Pick<DubbingContext, 'getProjectSubDir'>) {}

  async resolve(req: StemPreviewRequest): Promise<StemPreviewSources> {
    const instrumental = fileInfo(req.instrumentalPath)?.file;
    const prefix = instrumental?.match(/^(.*[\\/]uvr_[^\\/]+)_instrumental\.mp3$/i)?.[1];
    const backing = fileInfo(req.backingVocalPath ?? (prefix && prefix + '_backing.mp3'));
    const background = fileInfo(req.cleanBackgroundPath ?? (prefix && prefix + '_background.mp3'));
    const base: StemPreviewSources = {
      vocal: fileInfo(req.vocalPath)?.file,
      // The standard instrumental already contains karaoke backing. Only swap as a pair.
      background: backing && background ? background.file : instrumental,
      backing: backing && background ? backing.file : undefined,
      dub: fileInfo(req.dubTrackPath)?.file
    };
    if (!req.segments?.length || !req.projectId) return base;
    const pairs = cachedPairs(req, join(this.ctx.getProjectSubDir(req.projectId, 'refs'), 'overlap_ss'));
    if (!pairs.length) return base;
    const key = createHash('sha256').update(JSON.stringify([
      'preview-v1', fileInfo(base.vocal), fileInfo(base.backing), pairs
    ])).digest('hex').slice(0, 20);
    const dir = this.ctx.getProjectSubDir(req.projectId, 'preview');
    const vocal = join(dir, key + '_vocal.mp3');
    const second = join(dir, key + '_backing.mp3');
    if (!fileInfo(vocal) || !fileInfo(second)) {
      let task = this.pending.get(vocal);
      if (!task) {
        task = this.render(dir, base, pairs, vocal, second).finally(() => this.pending.delete(vocal));
        this.pending.set(vocal, task);
      }
      try {
        await task;
      } catch (error) {
        console.warn('[Stem preview] Using existing UVR tracks', error);
        return base;
      }
    }
    return { ...base, vocal, backing: second };
  }

  private async render(dir: string, base: StemPreviewSources, pairs: Pairs, vocal: string, backing: string) {
    const tmp = await mkdtemp(join(dir, '.stems-'));
    try {
      const args = ['-v', 'error', '-nostdin'];
      for (const lane of ['first', 'second'] as const) {
        const file = join(tmp, lane + '.pcm');
        await placeWindows(pairs, lane, file);
        args.push('-f', 's16le', '-ar', '16000', '-ac', '1', '-i', file);
      }
      const filters: string[] = [];
      if (base.vocal) {
        args.push('-i', base.vocal);
        const windows = pairs.map(({ start, end }) => `gte(t,${start})*lt(t,${end})`).join('+');
        // Use 10 ms frames to match the placement grid. The unseparated voice is silent
        // inside each replaced window, even when the user mutes the second speaker.
        filters.push('[2:a]aresample=48000,asetnsamples=n=480:p=0,asplit[dry][clock]',
          `[dry]volume=0:enable='${windows}'[outside]`,
          '[outside][0:a]amix=inputs=2:duration=first:normalize=0[primary]',
          '[clock]volume=0[silent]');
      }
      if (base.backing) args.push('-i', base.backing);
      const accompaniment = base.backing ? (base.vocal ? '[3:a]' : '[2:a]') : base.vocal ? '[silent]' : '';
      if (base.vocal && base.backing) filters.push('[silent]anullsink');
      if (accompaniment) filters.push(accompaniment + '[1:a]amix=inputs=2:duration=first:normalize=0[secondary]');
      if (filters.length) args.push('-filter_complex', filters.join(';'));
      const a = join(tmp, 'primary.mp3');
      const b = join(tmp, 'secondary.mp3');
      args.push('-map', base.vocal ? '[primary]' : '0:a', '-b:a', '160k', a,
        '-map', accompaniment ? '[secondary]' : '1:a', '-b:a', '160k', b);
      // A preview must not replace DubbingContext.activeChildProcess while a job is running.
      await promisify(execFile)('ffmpeg', args, { windowsHide: true });
      await rename(a, vocal);
      await rename(b, backing);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
