import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openAsBlob, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import { requireSourceMedia } from './source-media';
import { ASR_VERIFICATION_MODES, DEFAULT_STT_SETTINGS, STT_ENGINES, STT_MODELS } from '../../../shared/studio-presets';
import { ConfigService } from '../../services/config.service';
import { usageLedger } from '../../services/usage-ledger.service';
import { getOpenAiApiKey, validateAsciiKey } from '../ai/llm-client.service';
import { execFilePromise } from './dubbing.types';
import { STT_WORKER_PY } from './stt-worker-script';
import { watchModelDownload } from './model-download';

export type SttEngine = typeof STT_ENGINES[number];
export type SttModelSize = typeof STT_MODELS[number];
export type AsrVerificationMode = typeof ASR_VERIFICATION_MODES[number];
export type AsrAnomalyReason = 'foreign-language-leak' | 'asr-low-coverage' | 'asr-tail-missing' | 'asr-repetition';

interface SttSegment {
  start: number;
  end: number;
  text: string;
}

interface AsrVerdict {
  ok: boolean;
  reason?: AsrAnomalyReason;
  coverage: number;
  detectedLanguage?: string;
  asrText: string;
}

export function formatSrtTimestamp(sec: number): string {
  const ms = Number.isFinite(sec) ? Math.max(0, Math.round(sec * 1000)) : 0;
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  const time = [hours, minutes, seconds].map((v) => String(v).padStart(2, '0')).join(':');
  return `${time},${String(ms % 1000).padStart(3, '0')}`;
}

export function segmentsToSrt(segments: ReadonlyArray<SttSegment>): string {
  const cues = segments.filter((segment) => segment.text.trim());
  return cues.map(({ start, end, text }, index) =>
    `${index + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${text.trim()}\n`
  ).join('\n');
}

const EAST_ASIAN_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LANGUAGE_ALIASES = new Map([
  ['english', 'en'], ['eng', 'en'], ['turkish', 'tr'], ['tur', 'tr'], ['japanese', 'ja'], ['jpn', 'ja'],
  ['german', 'de'], ['deu', 'de'], ['spanish', 'es'], ['spa', 'es'], ['french', 'fr'], ['fra', 'fr']
]);

function baseLanguage(language?: string): string | undefined {
  const base = language?.trim().toLowerCase().split(/[-_]/)[0];
  return base ? LANGUAGE_ALIASES.get(base) ?? base : undefined;
}

function latinWords(text: string): string[] {
  return text.toLocaleLowerCase('tr-TR').normalize('NFC').match(/[\p{Script=Latin}\p{N}]+/gu) ?? [];
}

function sharesPrefix(a: string, b: string): boolean {
  return a.length >= 3 && b.length >= 3 && a.slice(0, 3) === b.slice(0, 3);
}

export function evaluateAsrDubbingClip({ expectedText, asrText, detectedLanguage, languageProbability, targetLang }: {
  expectedText: string;
  asrText: string;
  detectedLanguage?: string;
  languageProbability?: number;
  targetLang: string;
}): AsrVerdict {
  const cleanText = stripInlineAudioTags(expectedText);
  const expectedWords = latinWords(cleanText);
  const asrWords = latinWords(asrText);
  const unmatched = [...asrWords];
  // Count each recognized word at most once, reserving exact matches before fuzzy ones.
  const missing = expectedWords.filter((word) => {
    const index = unmatched.indexOf(word);
    if (index < 0) return true;
    unmatched.splice(index, 1);
    return false;
  });
  let matched = expectedWords.length - missing.length;
  for (const word of missing) {
    const index = unmatched.findIndex((asrWord) => sharesPrefix(word, asrWord));
    if (index < 0) continue;
    unmatched.splice(index, 1);
    matched++;
  }
  const coverage = expectedWords.length ? matched / expectedWords.length : 1;
  const language = baseLanguage(detectedLanguage);
  const result = { coverage, detectedLanguage: language, asrText };
  if (
    (EAST_ASIAN_SCRIPT.test(asrText) && !EAST_ASIAN_SCRIPT.test(cleanText)) ||
    (language && language !== baseLanguage(targetLang) && (languageProbability ?? 0) >= 0.70 && coverage < 0.50)
  ) return { ...result, ok: false, reason: 'foreign-language-leak' };

  if (asrWords.length > expectedWords.length * 1.8 + 2) {
    return { ...result, ok: false, reason: 'asr-repetition' };
  }
  if (expectedWords.length >= 4 ? coverage < 0.60 : expectedWords.length > 0 && matched === 0) {
    return { ...result, ok: false, reason: 'asr-low-coverage' };
  }
  const tail = expectedWords.at(-1);
  if (expectedWords.length >= 3 && tail && tail.length >= 3 &&
      !asrWords.slice(-2).some((word) => word === tail || sharesPrefix(word, tail))) {
    return { ...result, ok: false, reason: 'asr-tail-missing' };
  }
  return { ...result, ok: true };
}

export function shouldRunAsrCheckForClip({ cleanText, hasWordTimings, tempo, mode }: {
  cleanText: string;
  hasWordTimings: boolean;
  tempo?: number;
  mode: AsrVerificationMode;
}): boolean {
  return mode === 'all' || (mode === 'smart' && (
    latinWords(cleanText).length < 4 || !hasWordTimings || (tempo ?? 1) >= 1.15
  ));
}

export interface SttWord {
  start: number;
  end: number;
  word: string;
}

interface SttTranscript {
  words?: SttWord[];
  language?: string;
  languageProbability?: number;
  segments?: SttSegment[];
  text?: string;
}

interface OpenRouterSttTranscript extends SttTranscript {
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number; cost?: number };
}

interface WorkerMessage extends SttTranscript {
  ok?: boolean;
  ready?: boolean;
  error?: string;
}

interface WorkerProcess {
  child: ChildProcessWithoutNullStreams;
  lines: Interface;
  closed: Promise<void>;
}

class SttUnavailableError extends Error {}

export class PersistentSttWorker {
  private process?: WorkerProcess;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private failure?: SttUnavailableError;

  constructor(private readonly model: SttModelSize, private readonly workDir: string) {}

  transcribe(cmd: 'transcribe_file' | 'transcribe_clip', audioPath: string, language?: string, signal?: AbortSignal, includeWords = false): Promise<SttTranscript> {
    const result = this.queue.then(async () => {
      signal?.throwIfAborted();
      if (this.disposed) throw new SttUnavailableError('STT_WORKER_CLOSED');
      if (this.failure) throw this.failure;
      const process = this.process ?? await this.start(signal);
      let message: WorkerMessage;
      try {
        message = await this.receive(process, cmd === 'transcribe_clip' ? 60_000 : 3_600_000, signal, {
          cmd, audioPath, language: language ?? (cmd === 'transcribe_file' ? 'auto' : null), includeWords
        });
      } catch (error) {
        process.child.kill();
        if (error instanceof SttUnavailableError) this.failure = error;
        throw error;
      }
      if (!message.ok) throw new Error(message.error || 'STT_TRANSCRIPTION_FAILED');
      return message;
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async start(signal?: AbortSignal): Promise<WorkerProcess> {
    let errorCode = 'PYTHON_NOT_AVAILABLE';
    const commands = process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
    for (const command of commands) {
      signal?.throwIfAborted();
      if (this.disposed) throw new SttUnavailableError('STT_WORKER_CLOSED');
      const child = spawn(command, ['-u', '-c', STT_WORKER_PY, this.model], { cwd: this.workDir, windowsHide: true });
      const finishDownload = watchModelDownload(child.stderr, 'faster-whisper', this.model);
      // Process/pipe failures can also arrive between protocol exchanges.
      child.on('error', () => undefined);
      child.stdin.on('error', () => undefined);
      const lines = createInterface({ input: child.stdout });
      const closed = new Promise<void>((resolve) => child.once('close', () => {
        lines.close();
        resolve();
      }));
      const process = { child, lines, closed };
      this.process = process;
      let response: WorkerMessage | undefined;
      try {
        // A first run may download the model before returning readiness.
        response = await this.receive(process, 900_000, signal);
        if (response.ready) return process;
      } catch (error) {
        if (!(error instanceof SttUnavailableError)) throw error;
        if (error.message !== 'STT_WORKER_EXITED' && error.message !== 'ENOENT') {
          errorCode = error.message;
          break;
        }
      } finally {
        finishDownload(Boolean(response?.ready));
        if (!response?.ready) {
          child.kill();
          await closed;
          if (this.process === process) this.process = undefined;
        }
      }
      if (response?.error) {
        errorCode = response.error;
        if (errorCode !== 'FASTER_WHISPER_NOT_INSTALLED') break;
      }
    }
    this.failure = new SttUnavailableError(errorCode);
    throw this.failure;
  }

  private receive(process: WorkerProcess, timeoutMs: number, signal?: AbortSignal, request?: object): Promise<WorkerMessage> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const { child, lines } = process;
      if (child.exitCode !== null || child.killed || !child.stdin.writable) {
        reject(new SttUnavailableError('STT_WORKER_EXITED'));
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        lines.off('line', onLine);
        child.off('close', onClose);
        child.off('error', onError);
        child.stdin.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const onLine = (line: string) => {
        try {
          const message: WorkerMessage = JSON.parse(line);
          cleanup();
          resolve(message);
        } catch {
          fail(new SttUnavailableError('STT_WORKER_INVALID_RESPONSE'));
        }
      };
      const onClose = () => fail(new SttUnavailableError('STT_WORKER_EXITED'));
      const onError = (error: NodeJS.ErrnoException) => fail(new SttUnavailableError(error.code || error.message));
      const onAbort = () => fail(signal?.reason);
      const timer = setTimeout(() => fail(new SttUnavailableError('STT_WORKER_TIMEOUT')), timeoutMs);
      lines.once('line', onLine);
      child.once('close', onClose);
      child.once('error', onError);
      child.stdin.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (request) child.stdin.write(JSON.stringify(request) + '\n');
    });
  }

  async close(): Promise<void> {
    this.disposed = true;
    const process = this.process;
    if (!process) return;
    const { child, closed } = process;
    const timer = setTimeout(() => child.kill(), 500);
    if (child.stdin.writable && !child.killed) child.stdin.end('{"cmd":"quit"}\n');
    await closed;
    clearTimeout(timer);
    this.process = undefined;
  }
}

export interface TranscribeMediaRequest {
  mediaPath: string;
  vocalPath?: string;
  sourceLang?: string;
  engine?: SttEngine;
  model?: SttModelSize;
}

export interface TranscribeMediaResult {
  segments: Array<{ id: string; start: number; end: number; originalText: string }>;
  srtContent: string;
  detectedLanguage?: string;
}

export interface AsrClipVerifier {
  verify(filePath: string, expectedText: string): Promise<AsrVerdict | undefined>;
  close(): Promise<void>;
}

async function transcribeWithOpenAi(filePath: string, timeoutMs: number, language?: string, signal?: AbortSignal, includeWords = false): Promise<SttTranscript> {
  let apiKey: string;
  try {
    apiKey = getOpenAiApiKey();
  } catch {
    throw new SttUnavailableError('STT_OPENAI_KEY_REQUIRED');
  }
  const body = new FormData();
  body.set('file', await openAsBlob(filePath), path.basename(filePath));
  body.set('model', 'whisper-1');
  body.set('response_format', 'verbose_json');
  if (language) body.set('language', language);
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new SttUnavailableError(`STT_OPENAI_HTTP_${response.status}`);
  return await response.json() as SttTranscript;
}

function getOpenRouterSttKey(): string {
  try {
    return validateAsciiKey(ConfigService.get('openRouterToken'), 'OpenRouter API key', 'sk-or-...');
  } catch {
    throw new SttUnavailableError('STT_OPENROUTER_KEY_REQUIRED');
  }
}

function isTimedCue({ start, end, text }: SttSegment): boolean {
  return Number.isFinite(start) && Number.isFinite(end) && end > start && Boolean(text?.trim());
}

async function transcribeWithOpenRouter(
  filePath: string, apiKey: string, model: string, timeoutMs: number, language?: string, signal?: AbortSignal
): Promise<SttTranscript> {
  const filename = path.basename(filePath);
  const type = filename.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
  // The bounded WAV chunks and clips can be reused for the retry without holding a file handle open.
  const audio = new Blob([await fs.readFile(filePath, { signal })], { type });
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const request = (format: 'verbose_json' | 'json') => {
    const body = new FormData();
    body.set('file', audio, filename);
    body.set('model', model);
    if (language) body.set('language', language);
    body.set('response_format', format);
    return fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
      method: 'POST', body, signal: requestSignal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://github.com/CesurPolat/DubAI',
        'X-Title': 'DubAI'
      }
    });
  };

  let response = await request('verbose_json');
  if (response.status === 400) {
    await response.body?.cancel();
    response = await request('json');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new SttUnavailableError(`STT_OPENROUTER_HTTP_${response.status}`);
  }

  const result = await response.json() as OpenRouterSttTranscript;
  const usage = result.usage;
  if (usage && Object.values(usage).some(Number.isFinite)) {
    usageLedger.record({
      area: 'dubbing', op: 'stt', provider: 'openrouter', model,
      promptTokens: usage.input_tokens, completionTokens: usage.output_tokens,
      totalTokens: usage.total_tokens, costUsd: usage.cost
    });
  }

  let segments = result.segments?.filter(isTimedCue) ?? [];
  if (!segments.length && result.words?.length) {
    segments = result.words.map(({ start, end, word }) => ({ start, end, text: word })).filter(isTimedCue);
  }
  return {
    segments, language: result.language, languageProbability: result.languageProbability,
    text: result.text ?? segments.map(({ text }) => text.trim()).join(' ')
  };
}

function buildSttAudioArgs(inputPath: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', inputPath, '-map', '0:a:0',
    '-af', 'aresample=16000:async=1:first_pts=0', '-ac', '1', '-c:a', 'pcm_s16le'
  ];
}

export class SttService {
  async transcribeLocalWords(
    mediaPath: string,
    model: SttModelSize,
    sourceLang?: string,
    signal?: AbortSignal
  ): Promise<SttWord[]> {
    signal?.throwIfAborted();
    requireSourceMedia(mediaPath);
    const workDir = await fs.mkdtemp(path.join(tmpdir(), 'dubai-stt-'));
    const worker = new PersistentSttWorker(model, workDir);
    try {
      const audioPath = path.join(workDir, 'source.wav');
      await execFilePromise('ffmpeg', [...buildSttAudioArgs(path.resolve(mediaPath)), audioPath], { signal, windowsHide: true });
      const result = await worker.transcribe('transcribe_file', audioPath, baseLanguage(sourceLang), signal, true);
      return result.words ?? [];
    } finally {
      await worker.close();
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  async transcribeMediaToSubtitles({
    mediaPath, vocalPath, sourceLang, engine = DEFAULT_STT_SETTINGS.sttEngine,
    model = DEFAULT_STT_SETTINGS.sttModel, openrouterSttModel = DEFAULT_STT_SETTINGS.openrouterSttModel, signal, onProgress
  }: TranscribeMediaRequest & {
    openrouterSttModel?: string;
    signal?: AbortSignal;
    onProgress?: (progress: number) => void;
  }): Promise<TranscribeMediaResult> {
    signal?.throwIfAborted();
    requireSourceMedia(mediaPath);
    const openRouterKey = engine === 'openrouter' ? getOpenRouterSttKey() : undefined;
    const workDir = await fs.mkdtemp(path.join(tmpdir(), 'dubai-stt-'));
    const worker = engine === 'faster-whisper' ? new PersistentSttWorker(model, workDir) : undefined;
    try {
      const inputPath = path.resolve(vocalPath && (await fs.stat(vocalPath).catch(() => null))?.isFile()
        ? vocalPath : mediaPath);
      const audioArgs = buildSttAudioArgs(inputPath);
      const language = sourceLang === 'auto' ? undefined : baseLanguage(sourceLang);
      let detectedLanguage: string | undefined;
      let cues: SttSegment[] = [];
      onProgress?.(5);
      if (worker) {
        const audioPath = path.join(workDir, 'source.wav');
        await execFilePromise('ffmpeg', [...audioArgs, audioPath], { signal, windowsHide: true });
        onProgress?.(25);
        const result = await worker.transcribe('transcribe_file', audioPath, language, signal);
        cues = result.segments ?? [];
        detectedLanguage = baseLanguage(result.language);
      } else {
        // Ten minutes of 16 kHz mono PCM stays under the API's 25 MB upload cap.
        await execFilePromise('ffmpeg', [...audioArgs, '-f', 'segment', '-segment_time', '600',
          '-segment_list', 'chunks.csv', '-reset_timestamps', '1', 'source-%04d.wav'
        ], { cwd: workDir, signal, windowsHide: true });
        const chunks = (await fs.readFile(path.join(workDir, 'chunks.csv'), 'utf-8')).trim().split(/\r?\n/).filter(Boolean);
        for (const [index, chunk] of chunks.entries()) {
          onProgress?.(25 + Math.round(70 * index / chunks.length));
          const [file, start, end] = chunk.split(',');
          const audioPath = path.join(workDir, file);
          const result = openRouterKey
            ? await transcribeWithOpenRouter(audioPath, openRouterKey, openrouterSttModel, 60_000, language, signal)
            : await transcribeWithOpenAi(audioPath, 600_000, language, signal);
          const offset = Number(start);
          let segments = result.segments ?? [];
          if (openRouterKey && !segments.length && result.text?.trim()) {
            segments = [{ start: 0, end: Number(end) - offset, text: result.text }];
          }
          for (const segment of segments) {
            cues.push({ ...segment, start: segment.start + offset, end: segment.end + offset });
          }
          if (segments.some(isTimedCue)) {
            detectedLanguage ??= baseLanguage(result.language);
          }
        }
      }
      signal?.throwIfAborted();
      const timedCues = cues.filter(isTimedCue);
      const batchId = randomUUID();
      onProgress?.(100);
      return {
        segments: timedCues.map(({ start, end, text }, index) => ({
          id: `stt-${batchId}-${index + 1}`, start, end, originalText: text.trim()
        })),
        srtContent: segmentsToSrt(timedCues),
        detectedLanguage
      };
    } finally {
      await worker?.close();
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  createClipVerifier({
    engine, model, openrouterSttModel = DEFAULT_STT_SETTINGS.openrouterSttModel, targetLang, workDir, signal
  }: {
    engine: SttEngine;
    model: SttModelSize;
    openrouterSttModel?: string;
    targetLang: string;
    workDir: string;
    signal?: AbortSignal;
  }): AsrClipVerifier {
    const worker = engine === 'faster-whisper' ? new PersistentSttWorker(model, workDir) : undefined;
    let warned = false;
    let disabled = false;
    return {
      async verify(filePath, expectedText) {
        if (disabled) return undefined;
        signal?.throwIfAborted();
        try {
          // Detect the language of each clip independently of the dubbing target.
          const transcript = worker
            ? await worker.transcribe('transcribe_clip', filePath, undefined, signal)
            : engine === 'openrouter'
              ? await transcribeWithOpenRouter(filePath, getOpenRouterSttKey(), openrouterSttModel, 60_000, undefined, signal)
              : await transcribeWithOpenAi(filePath, 60_000, undefined, signal);
          return evaluateAsrDubbingClip({
            expectedText, targetLang, asrText: transcript.text ?? '',
            detectedLanguage: transcript.language, languageProbability: transcript.languageProbability
          });
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof SttUnavailableError) disabled = true;
          if (!warned) {
            warned = true;
            console.warn('[DubAI] ASR verification skipped:', error);
          }
          return undefined;
        }
      },
      async close() {
        disabled = true;
        await worker?.close();
      }
    };
  }
}
