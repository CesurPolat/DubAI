import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_CAPTURE_FRAMES = 10;

export interface CapturedSceneFrame {
  timestampSec: number;
  path: string;
  buffer: Buffer;
  mimeType: 'image/jpeg';
}

export interface CaptureSceneFramesOptions {
  videoPath: string;
  timestampsSec: readonly number[];
  maxWidth?: number;
  outDir?: string;
  signal?: AbortSignal;
}

export function normalizeFrameTimestamps(timestamps: readonly unknown[], limit: number): number[] {
  const result = new Set<number>();
  for (const value of timestamps) {
    if (result.size >= limit) break;
    if (typeof value === 'number' && Number.isFinite(value)) {
      result.add(Number(Math.max(0, value).toFixed(3)));
    }
  }
  return [...result];
}

export async function extractVideoFrameWithFfmpeg(
  inputUrlOrPath: string,
  timestampSec: number,
  outPath: string,
  maxWidth = 1280,
  referer?: string,
  signal?: AbortSignal
): Promise<void> {
  const sec = Math.max(0, Number.isFinite(timestampSec) ? timestampSec : 0);
  const width = Number.isFinite(maxWidth) ? Math.max(320, Math.min(1920, Math.round(maxWidth))) : 1280;
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (/^https?:\/\//i.test(inputUrlOrPath)) {
    args.push('-extension_picky', '0', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3');
    if (referer) args.push('-referer', referer);
  }
  args.push('-ss', sec.toFixed(3), '-i', inputUrlOrPath, '-frames:v', '1',
    '-vf', `scale='min(${width},iw)':-2`, '-q:v', '2', outPath);

  try {
    await execFileAsync('ffmpeg', args, { timeout: 40_000, windowsHide: true, signal });
    if (!(await stat(outPath)).size) throw new Error('çıktı boş');
  } catch (error) {
    signal?.throwIfAborted();
    const detail = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`ffmpeg kare yakalayamadı (${sec}s): ${detail?.slice(0, 260) || 'çıktı oluşmadı'}`, { cause: error });
  }
}

export async function captureSceneFrames(options: CaptureSceneFramesOptions): Promise<CapturedSceneFrame[]> {
  const { videoPath, maxWidth, outDir = tmpdir(), signal } = options;
  const timestamps = normalizeFrameTimestamps(options.timestampsSec, MAX_CAPTURE_FRAMES);
  if (!videoPath || !timestamps.length) return [];
  signal?.throwIfAborted();
  const video = await stat(videoPath).catch(() => undefined);
  if (!video?.isFile()) return [];
  if (!await mkdir(outDir, { recursive: true }).then(() => true, () => false)) return [];

  const frames: CapturedSceneFrame[] = [];
  try {
    for (const timestampSec of timestamps) {
      signal?.throwIfAborted();
      const path = join(outDir, `dubai-frame-${randomUUID()}.jpg`);
      try {
        await extractVideoFrameWithFfmpeg(videoPath, timestampSec, path, maxWidth, undefined, signal);
        frames.push({ timestampSec, path, buffer: await readFile(path), mimeType: 'image/jpeg' });
      } catch {
        await unlink(path).catch(() => undefined);
        signal?.throwIfAborted();
      }
    }
    signal?.throwIfAborted();
    return frames;
  } catch (error) {
    await Promise.all(frames.map(({ path }) => unlink(path).catch(() => undefined)));
    throw error;
  }
}

// AI callers only need the JPEG buffer. MCP keeps the files for the caller to open.
export async function captureSceneFramesForAnalysis(options: CaptureSceneFramesOptions): Promise<CapturedSceneFrame[]> {
  const frames = await captureSceneFrames(options);
  await Promise.all(frames.map(({ path }) => unlink(path).catch(() => undefined)));
  return frames;
}
