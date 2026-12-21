import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { app } from 'electron';
import { ConfigService } from '../../../services/config.service';
import type { McpTool, McpToolArguments, McpToolHandlerContext } from '../mcp.types';

export const frameCaptureTools: McpTool[] = [
  {
    name: 'capture_video_frames',
    description:
      'Capture scene screenshots from a local DubAI project video (or any local videoPath) using ffmpeg at specified timestampsSec or subtitle segmentIds.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional DubAI project ID (uses active project if omitted and videoPath is not given).' },
        videoPath: { type: 'string', description: 'Optional absolute path to a local video file.' },
        timestampsSec: {
          type: 'array',
          items: { type: 'number' },
          description: 'Timestamps in seconds to capture (max 10 frames).'
        },
        segmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subtitle segment IDs from the project; captures each segment midpoint.'
        },
        maxWidth: { type: 'number', description: 'Optional max image width in px (default 1280).' }
      }
    },
    handler: (context, args) => toolCaptureVideoFrames(context, args)
  },
  {
    name: 'capture_anicli_frames',
    description:
      'Resolve an anime episode stream via ani-cli and capture scene screenshots at specified timestampsSec using ffmpeg. Useful when a scene reference is not in the local visual catalog.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Anime title search query (e.g. "mushoku tensei").' },
        episode: { type: 'string', description: 'Episode number (e.g. "5" or "12").' },
        timestampsSec: {
          type: 'array',
          items: { type: 'number' },
          description: 'Timestamps in seconds to capture (1-8 frames, e.g. [180, 420, 720]).'
        },
        selectNth: { type: 'number', description: 'Which search result entry to select (-S flag, default 1).' },
        quality: { type: 'string', description: 'Preferred stream quality (default "720p", e.g. "1080p", "720p", "360p").' },
        dub: { type: 'boolean', description: 'Use dubbed stream (--dub, default false).' },
        maxWidth: { type: 'number', description: 'Optional max image width in px (default 1280).' }
      },
      required: ['query', 'episode', 'timestampsSec']
    },
    handler: (_context, args) => toolCaptureAnicliFrames(args)
  }
];

function getCapturesDir(): string {
  const base =
    (ConfigService.getVideosDirectory() || '').trim() ||
    path.join(app.getPath('videos'), 'DubAI');
  const dir = path.join(base, '.dubai-work', '_captures');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveGitBashPath(): string {
  const home = os.homedir();
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(home, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'bash';
}

function resolveAniCliScriptPath(): string | null {
  const home = os.homedir();
  const candidates = [
    path.join(home, 'scoop', 'apps', 'ani-cli', 'current', 'ani-cli'),
    '/usr/local/bin/ani-cli',
    '/usr/bin/ani-cli'
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function toPosixPath(winPath: string): string {
  const normalized = winPath.replace(/\\/g, '/');
  const driveMatch = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (driveMatch) {
    return `/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
  }
  return normalized;
}

function runProcess(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: opts.env || process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Komut zaman aşımına uğradı (${Math.round((opts.timeoutMs || 30000) / 1000)}s): ${cmd}`));
    }, opts.timeoutMs || 30000);

    child.stdout.on('data', (d) => (stdout += d.toString('utf-8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf-8')));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function extractFrameWithFfmpeg(
  inputUrlOrPath: string,
  timestampSec: number,
  outPath: string,
  maxWidth = 1280,
  referer?: string
): Promise<void> {
  const safeSec = Math.max(0, Number.isFinite(timestampSec) ? timestampSec : 0);
  const ffArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (/^https?:\/\//i.test(inputUrlOrPath)) {
    ffArgs.push(
      '-extension_picky',
      '0',
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '3'
    );
    if (referer) {
      ffArgs.push('-referer', referer);
    }
  }
  ffArgs.push(
    '-ss',
    safeSec.toFixed(3),
    '-i',
    inputUrlOrPath,
    '-frames:v',
    '1',
    '-vf',
    `scale='min(${Math.max(320, Math.min(1920, Math.round(maxWidth)))},iw)':-2`,
    '-q:v',
    '2',
    outPath
  );

  const res = await runProcess('ffmpeg', ffArgs, { timeoutMs: 40000 });
  if (res.code !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`ffmpeg kare yakalayamadı (${safeSec}s): ${res.stderr.trim().slice(0, 260) || 'çıktı oluşmadı'}`);
  }
}

async function toolCaptureVideoFrames(context: McpToolHandlerContext, args: McpToolArguments): Promise<unknown> {
  let videoPath = typeof args['videoPath'] === 'string' ? args['videoPath'].trim() : '';
  const maxWidth = Number(args['maxWidth']) || 1280;
  const rawTimestamps = Array.isArray(args['timestampsSec'])
    ? (args['timestampsSec'] as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
    : [];
  const segmentIds = Array.isArray(args['segmentIds'])
    ? (args['segmentIds'] as unknown[]).map((s) => String(s).trim()).filter(Boolean)
    : [];

  const targets: Array<{ timestampSec: number; segmentId?: string }> = rawTimestamps.map((t) => ({
    timestampSec: t
  }));

  let projectIdUsed: string | null = null;
  if (!videoPath || segmentIds.length > 0) {
    const ws = context.loadWorkspace();
    const proj = context.resolveProject(ws, typeof args['projectId'] === 'string' ? args['projectId'] : undefined);
    projectIdUsed = proj.id;
    if (!videoPath) {
      const asset =
        proj.mediaAssets.find((m) => m.id === proj.activeMediaId) || proj.mediaAssets[0];
      videoPath = asset?.filePath || '';
    }
    if (segmentIds.length > 0) {
      const idSet = new Set(segmentIds);
      for (const seg of proj.segments || []) {
        if (idSet.has(seg.id)) {
          const mid = Math.max(0, (Number(seg.start) + Number(seg.end)) / 2);
          targets.push({ timestampSec: Math.round(mid * 100) / 100, segmentId: seg.id });
        }
      }
    }
  }

  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`Video dosyası bulunamadı: ${videoPath || '(boş)'}`);
  }
  if (targets.length === 0) {
    throw new Error('En az bir timestampsSec veya segmentIds değeri vermelisiniz.');
  }

  const capped = targets.slice(0, 10);
  const outDir = getCapturesDir();
  const baseSlug = path
    .basename(videoPath, path.extname(videoPath))
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 32);

  const frames: Array<{ timestampSec: number; segmentId?: string; path: string }> = [];
  for (const t of capped) {
    const stamp = `${Math.round(t.timestampSec * 10)}ds`;
    const outPath = path.join(
      outDir,
      `vid_${baseSlug}_${stamp}_${crypto.randomBytes(3).toString('hex')}.jpg`
    );
    await extractFrameWithFfmpeg(videoPath, t.timestampSec, outPath, maxWidth);
    frames.push({
      timestampSec: t.timestampSec,
      ...(t.segmentId ? { segmentId: t.segmentId } : {}),
      path: outPath
    });
  }

  return {
    source: videoPath,
    projectId: projectIdUsed,
    count: frames.length,
    frames
  };
}

async function toolCaptureAnicliFrames(args: McpToolArguments): Promise<unknown> {
  const query = String(args['query'] || '').trim();
  const episode = String(args['episode'] ?? '').trim();
  const rawTimestamps = Array.isArray(args['timestampsSec'])
    ? (args['timestampsSec'] as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
    : [];
  const selectNth = Math.max(1, Math.round(Number(args['selectNth']) || 1));
  const quality = (typeof args['quality'] === 'string' ? args['quality'].trim() : '') || '720p';
  const dub = Boolean(args['dub']);
  const maxWidth = Number(args['maxWidth']) || 1280;

  if (!query) throw new Error('query (anime adı) zorunludur.');
  if (!episode) throw new Error('episode (bölüm numarası) zorunludur.');
  if (rawTimestamps.length === 0) {
    throw new Error('En az bir timestampsSec değeri vermelisiniz.');
  }

  const bashExe = resolveGitBashPath();
  const scriptPath = resolveAniCliScriptPath();
  const aniCliCmd = scriptPath ? `'${toPosixPath(scriptPath)}'` : 'ani-cli';
  const safeQuery = query.replace(/'/g, `'\\''`);
  const safeEp = episode.replace(/[^0-9.\-]/g, '');
  const safeQuality = quality.replace(/[^a-zA-Z0-9]/g, '') || '720p';
  const dubFlag = dub ? '--dub ' : '';

  // Write a tiny probe script named *mpv* so ani-cli prints --referrer, --sub-file, and stream URL without launching a player
  const probeWin = path.join(os.tmpdir(), 'dubai_mpv_probe.sh');
  fs.writeFileSync(
    probeWin,
    '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n',
    'utf-8'
  );
  const probePosix = toPosixPath(probeWin);

  const shellLine = `chmod +x '${probePosix}' && ${aniCliCmd} --no-detach --exit-after-play ${dubFlag}-S ${selectNth} -e '${safeEp}' -q '${safeQuality}' '${safeQuery}'`;
  const res = await runProcess(bashExe, ['-lc', shellLine], {
    env: { ...process.env, ANI_CLI_PLAYER: probePosix },
    timeoutMs: 35000
  });

  const lines = `${res.stdout}\n${res.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const refererLine = lines.find((l) => l.startsWith('--referrer='));
  const referer = refererLine ? refererLine.slice('--referrer='.length).trim() : undefined;
  const subLine = lines.find((l) => l.startsWith('--sub-file='));
  const subtitleUrl = subLine ? subLine.slice('--sub-file='.length).trim() : undefined;
  const titleLine = lines.find((l) => l.startsWith('--force-media-title='));
  const mediaTitle = titleLine ? titleLine.slice('--force-media-title='.length).trim() : undefined;
  const streamUrl = lines.find((l) => /^https?:\/\//i.test(l));

  if (!streamUrl) {
    throw new Error(
      `ani-cli akış linki çözümlenemedi (exit ${res.code}): ${lines.slice(-6).join(' | ').slice(0, 320)}`
    );
  }

  const outDir = getCapturesDir();
  const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'anime';
  const capped = rawTimestamps.slice(0, 8);
  const frames: Array<{ timestampSec: number; path: string }> = [];

  for (const sec of capped) {
    const stamp = `${Math.round(sec)}s`;
    const outPath = path.join(
      outDir,
      `anicli_${slug}_ep${safeEp}_${stamp}_${crypto.randomBytes(3).toString('hex')}.jpg`
    );
    await extractFrameWithFfmpeg(streamUrl, sec, outPath, maxWidth, referer);
    frames.push({ timestampSec: sec, path: outPath });
  }

  return {
    query,
    episode: safeEp,
    selectNth,
    quality: safeQuality,
    dub,
    ...(mediaTitle ? { mediaTitle } : {}),
    streamResolved: true,
    ...(subtitleUrl ? { subtitleUrl } : {}),
    count: frames.length,
    frames
  };
}
