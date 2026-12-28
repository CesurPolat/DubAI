import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DubbingContext } from './dubbing-context';
import { isNonDialogueMetaLine, type NonDialogueMetaFields } from './non-dialogue-meta';
import { OVERLAP_SEPARATE_PY } from './overlap-separate-script';
import { watchModelDownload } from './model-download';

interface TimedSegment {
  id: string;
  start: number;
  end: number;
}

export interface OverlapWindowGroup {
  windowStart: number;
  windowEnd: number;
  segmentIds: string[];
  segments: TimedSegment[];
}

interface StemEnergy {
  segmentId: string;
  s1ExclusiveRms: number;
  s2ExclusiveRms: number;
  s1TotalRms: number;
  s2TotalRms: number;
}

export interface SeparatedSegmentClip {
  segmentId: string;
  clipPath: string;
  start: number;
  end: number;
}

export function findOverlappingSegmentGroups(
  segments: ReadonlyArray<TimedSegment & NonDialogueMetaFields>,
  { minOverlapSec = 0.25, padSec = 0.15, maxDurationSec }: {
    minOverlapSec?: number;
    padSec?: number;
    maxDurationSec?: number;
  } = {}
): OverlapWindowGroup[] {
  const sorted = segments
    .filter((segment) => !isNonDialogueMetaLine(segment))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a.start - b.start);
  const parents = sorted.map((_, i) => i);
  const paired = new Set<number>();
  const speakers = sorted.map((seg) => seg.speaker?.trim().toLowerCase());

  function root(i: number): number {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  }

  for (const [i, a] of sorted.entries()) {
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.start >= a.end || a.end - b.start + 1e-9 < minOverlapSec) break;
      if (Math.min(a.end, b.end) - b.start + 1e-9 < minOverlapSec) continue;
      if (speakers[i] && speakers[i] === speakers[j]) continue;
      parents[root(j)] = root(i);
      paired.add(i);
      paired.add(j);
    }
  }

  const components = new Map<number, TimedSegment[]>();
  for (const [i, { id, start, end }] of sorted.entries()) {
    if (!paired.has(i)) continue;
    const key = root(i);
    const members = components.get(key) ?? [];
    members.push({ id, start, end });
    components.set(key, members);
  }

  return [...components.values()].map((members) => ({
    windowStart: Math.max(0, members[0].start - padSec),
    windowEnd: Math.min(
      maxDurationSec ?? Infinity,
      members.reduce((end, seg) => Math.max(end, seg.end), -Infinity) + padSec
    ),
    segmentIds: members.map(({ id }) => id),
    segments: members
  })).filter(({ windowStart, windowEnd }) => windowEnd > windowStart);
}

export function assignSeparatedStemsToSegments(
  segments: ReadonlyArray<TimedSegment>,
  stemEnergies: ReadonlyArray<StemEnergy>
): Map<string, 0 | 1> {
  const byId = new Map(stemEnergies.map((energy) => [energy.segmentId, energy]));
  if (segments.length === 2) {
    const [a, b] = segments;
    const first = byId.get(a.id);
    const second = byId.get(b.id);
    const straightExclusive = (first?.s1ExclusiveRms ?? 0) + (second?.s2ExclusiveRms ?? 0);
    const swapExclusive = (first?.s2ExclusiveRms ?? 0) + (second?.s1ExclusiveRms ?? 0);
    const straightTotal = (first?.s1TotalRms ?? 0) + (second?.s2TotalRms ?? 0);
    const swapTotal = (first?.s2TotalRms ?? 0) + (second?.s1TotalRms ?? 0);
    const swap = (swapExclusive - straightExclusive || swapTotal - straightTotal) > 0;
    return new Map([[a.id, swap ? 1 : 0], [b.id, swap ? 0 : 1]]);
  }
  return new Map(segments.map(({ id }) => {
    const energy = byId.get(id);
    const useSecond = energy && (energy.s2ExclusiveRms - energy.s1ExclusiveRms ||
      energy.s2TotalRms - energy.s1TotalRms) > 0;
    return [id, useSecond ? 1 : 0];
  }));
}

const SAMPLE_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const STEM_FILES = ['s1.wav', 's2.wav'] as const;

function segmentSamples(segments: TimedSegment[], windowStart: number) {
  return segments.map(({ id, start, end }) => ({
    id,
    samples: [Math.round((start - windowStart) * SAMPLE_RATE), Math.round((end - windowStart) * SAMPLE_RATE)]
  }));
}

interface CachedWindow {
  windowStart: number;
  segmentSignature: string;
  energies: StemEnergy[];
}

function readCachedWindow(directory: string): CachedWindow | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(directory, 'meta.json'), 'utf8')) as CachedWindow;
    if (Number.isFinite(meta.windowStart) && typeof meta.segmentSignature === 'string' &&
        Array.isArray(meta.energies) && meta.energies.every((energy) => energy &&
          typeof energy.segmentId === 'string' &&
          [energy.s1ExclusiveRms, energy.s2ExclusiveRms, energy.s1TotalRms, energy.s2TotalRms].every(Number.isFinite)
        ) && STEM_FILES.every((name) =>
          fs.statSync(path.join(directory, name)).size > WAV_HEADER_BYTES)) {
      return meta;
    }
  } catch {
    // An incomplete window is a cache miss.
  }
  return undefined;
}

// The audio window key survives subtitle edits. Re-measure the saved PCM for updated ranges.
function measureCachedStems(directory: string, segments: ReturnType<typeof segmentSamples>): StemEnergy[] {
  const stems = STEM_FILES.map((name) => fs.readFileSync(path.join(directory, name)));
  const sampleCount = Math.floor((Math.min(...stems.map((stem) => stem.length)) - WAV_HEADER_BYTES) / 2);
  return segments.map(({ id, samples: [start, end] }, index) => {
    const exclusive = [0, 0];
    const total = [0, 0];
    let exclusiveCount = 0;
    let totalCount = 0;
    for (let sample = Math.max(0, start); sample < Math.min(sampleCount, end); sample++) {
      const offset = WAV_HEADER_BYTES + sample * 2;
      const isolated = !segments.some(({ samples: [lo, hi] }, i) => i !== index && sample >= lo && sample < hi);
      stems.forEach((stem, i) => {
        const value = stem.readInt16LE(offset) / 32768;
        total[i] += value * value;
        if (isolated) exclusive[i] += value * value;
      });
      totalCount++;
      if (isolated) exclusiveCount++;
    }
    return {
      segmentId: id,
      s1ExclusiveRms: Math.sqrt(exclusive[0] / (exclusiveCount || 1)),
      s2ExclusiveRms: Math.sqrt(exclusive[1] / (exclusiveCount || 1)),
      s1TotalRms: Math.sqrt(total[0] / (totalCount || 1)),
      s2TotalRms: Math.sqrt(total[1] / (totalCount || 1))
    };
  });
}

interface SeparationRequest {
  projectId: string;
  audioPath: string;
  segments: Array<TimedSegment & NonDialogueMetaFields>;
  signal?: AbortSignal;
  onProgress?: (label: string) => void;
}

interface WorkerResult {
  available: boolean;
  reason?: string;
  failed?: number;
}

function runWorker(command: string, script: string, payload: string, signal?: AbortSignal): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [script], {
      cwd: path.dirname(script), signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', TQDM_POSITION: '-1' }
    });
    let stdout = '';
    let stderr = '';
    const finishDownload = watchModelDownload(child.stderr, 'clearvoice', 'MossFormer2_SS_16K');
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-500);
    });
    let spawnError: Error | undefined;
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (code) => {
      finishDownload(code === 0 && !spawnError);
      if (spawnError) {
        reject(spawnError);
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim().split(/\r?\n/).at(-1) || `Python exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as WorkerResult);
      } catch {
        reject(new Error('Python returned an invalid separation summary'));
      }
    });
    child.stdin.on('error', () => {
      // A failed launcher can close stdin before it reads the request.
    });
    child.stdin.end(payload, 'utf8');
  });
}

export class OverlapSeparationService {
  constructor(private readonly ctx: Pick<DubbingContext, 'getProjectSubDir' | 'getSpeakerModelsDir'>) {}

  async separateOverlappingSegments(req: SeparationRequest): Promise<Map<string, SeparatedSegmentClip>> {
    const clips = new Map<string, SeparatedSegmentClip>();
    const groups = findOverlappingSegmentGroups(req.segments);
    if (!groups.length || !fs.existsSync(req.audioPath)) return clips;

    let stagingDir: string | undefined;
    try {
      const root = path.join(this.ctx.getProjectSubDir(req.projectId, 'refs'), 'overlap_ss');
      fs.mkdirSync(root, { recursive: true });
      const stat = fs.statSync(req.audioPath);
      const pending: Array<{ group: OverlapWindowGroup; key: string }> = [];
      const collect = (group: OverlapWindowGroup, directory: string, meta: CachedWindow) => {
        const samples = segmentSamples(group.segments, meta.windowStart);
        const energies = meta.segmentSignature === JSON.stringify(samples)
          ? meta.energies
          : measureCachedStems(directory, samples);
        const assigned = assignSeparatedStemsToSegments(group.segments, energies);
        for (const seg of group.segments) {
          const stem = assigned.get(seg.id);
          if (stem === undefined) continue;
          clips.set(seg.id, {
            segmentId: seg.id,
            clipPath: path.join(directory, STEM_FILES[stem]),
            start: seg.start - meta.windowStart,
            end: seg.end - meta.windowStart
          });
        }
      };

      for (const group of groups) {
        const key = createHash('sha1').update(JSON.stringify([
          'mossformer2-v1', req.audioPath, stat.size, stat.mtimeMs,
          Math.round(group.windowStart * 1000), Math.round(group.windowEnd * 1000)
        ])).digest('hex');
        const directory = path.join(root, key);
        const meta = readCachedWindow(directory);
        if (meta) collect(group, directory, meta);
        else pending.push({ group, key });
      }
      if (!pending.length || req.signal?.aborted) return clips;

      req.onProgress?.(`MossFormer2 ile ${pending.length} çakışan konuşma penceresi ayrıştırılıyor...`);
      const script = path.join(this.ctx.getSpeakerModelsDir(), 'overlap_separate.py');
      fs.writeFileSync(script, OVERLAP_SEPARATE_PY, 'utf8');
      const batchDir = fs.mkdtempSync(path.join(root, '.batch-'));
      stagingDir = batchDir;
      const payload = JSON.stringify({
        audioPath: path.resolve(req.audioPath),
        windows: pending.map(({ group, key }) => {
          const segments = segmentSamples(group.segments, group.windowStart);
          return {
            windowStart: group.windowStart,
            windowEnd: group.windowEnd,
            directory: path.join(batchDir, key),
            segments,
            segmentSignature: JSON.stringify(segments)
          };
        })
      });
      let summary: WorkerResult | undefined;
      try {
        if (process.platform === 'win32') {
          try {
            summary = await runWorker('py', script, payload, req.signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        summary ??= await runWorker('python', script, payload, req.signal);
        if (!summary.available || summary.failed) {
          console.warn('[DubAI MossFormer2]', summary.reason ?? `${summary.failed} window(s) failed`);
        }
      } catch (error) {
        if (!req.signal?.aborted) console.warn('[DubAI MossFormer2]', (error as Error).message);
      }

      if (req.signal?.aborted) return clips;
      for (const { group, key } of pending) {
        const directory = path.join(root, key);
        const staged = path.join(batchDir, key);
        let meta = readCachedWindow(directory);
        if (!meta) {
          meta = readCachedWindow(staged);
          if (!meta) continue;
          // Publish both stems and their metadata together.
          if (fs.existsSync(directory)) fs.renameSync(directory, path.join(batchDir, `invalid-${key}`));
          fs.renameSync(staged, directory);
        }
        collect(group, directory, meta);
      }
    } catch (error) {
      if (!req.signal?.aborted) console.warn('[DubAI MossFormer2]', (error as Error).message);
    } finally {
      if (stagingDir) {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      }
    }
    return clips;
  }
}

