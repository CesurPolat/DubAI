import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import type { EmotionAnalysisMode, EmotionEngine } from '../../../shared/studio-presets';
import { ConfigService } from '../../services/config.service';
import { estimateLlmCostUsd, usageLedger } from '../../services/usage-ledger.service';
import type { EnergyHint, GptUsageContext } from '../ai/ai.types';
import { validateAsciiKey } from '../ai/llm-client.service';
import { SER_WORKER_PY } from './ser-worker-script';
import { watchModelDownload } from './model-download';

export type { EmotionAnalysisMode, EmotionEngine };

export type PitchTrend = 'rising' | 'falling' | 'flat' | 'wide';
export type SpeechRate = 'slow' | 'normal' | 'fast' | 'rushed';
export type EnergyDynamic = 'whisper' | 'steady' | 'burst' | 'shouting';

export interface ProsodyFeatures {
  pitchTrend: PitchTrend;
  speechRate: SpeechRate;
  energyDynamic: EnergyDynamic;
  hasLeadingBreath: boolean;
  prosodyHint: string;
}

export interface AudioEmotionResult {
  label: string;
  intensity: 'low' | 'medium' | 'high';
  deliveryHint: string;
  confidence: number;
  source: 'prosody' | 'openrouter-audio' | 'local-ser';
}

export const DEFAULT_OPENROUTER_EMOTION_MODEL = 'google/gemini-3.8-flash';

const SUPPORTED_SER_HINTS: Record<string, string> = {
  angry: 'with sharp anger',
  happy: 'brightly and cheerfully',
  sad: 'with quiet sorrow',
  fearful: 'with trembling fear',
  surprised: 'with sudden surprise',
  disgusted: 'with disdain',
  neutral: 'calm and steady'
};

function medianOf(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function formatProsodyHint(features: Omit<ProsodyFeatures, 'prosodyHint'>): string {
  const parts: string[] = [];

  if (features.energyDynamic === 'whisper') {
    parts.push(features.hasLeadingBreath ? 'low volume, soft breathy' : 'low volume, subdued');
  } else if (features.energyDynamic === 'shouting') {
    parts.push('loud shouting');
  } else if (features.energyDynamic === 'burst') {
    parts.push('sudden vocal burst');
  } else if (features.hasLeadingBreath) {
    parts.push('breathy onset');
  }

  if (features.pitchTrend === 'rising') {
    parts.push('rising inflection');
  } else if (features.pitchTrend === 'falling') {
    parts.push('falling inflection');
  } else if (features.pitchTrend === 'wide') {
    parts.push('wide pitch');
  }

  if (features.speechRate === 'slow') {
    parts.push('slow pace');
  } else if (features.speechRate === 'fast') {
    parts.push('fast pace');
  } else if (features.speechRate === 'rushed') {
    parts.push('rushed pace');
  }

  return parts.join(', ');
}

export function analyzePcmProsody(pcm16le: Buffer, sampleRate = 16000): ProsodyFeatures {
  const neutral: ProsodyFeatures = {
    pitchTrend: 'flat',
    speechRate: 'normal',
    energyDynamic: 'steady',
    hasLeadingBreath: false,
    prosodyHint: ''
  };

  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 4000 ? sampleRate : 16000;
  const sampleCount = Math.floor(pcm16le.length / 2);
  if (sampleCount < Math.round(safeRate * 0.1)) {
    return neutral;
  }

  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = pcm16le.readInt16LE(i * 2) / 32768;
  }

  const frameLen = Math.max(32, Math.round(safeRate * 0.02)); // 20ms
  const frameCount = Math.floor(sampleCount / frameLen);
  if (frameCount < 3) {
    return neutral;
  }

  const frameRms = new Float32Array(frameCount);
  const frameZcr = new Float32Array(frameCount);
  const activeIndices: number[] = [];
  let activeSumSq = 0;
  let maxFrameRms = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    let zeroCrossings = 0;
    let prev = samples[start];
    for (let i = 0; i < frameLen; i++) {
      const s = samples[start + i];
      sumSq += s * s;
      if (i > 0 && ((s >= 0 && prev < 0) || (s < 0 && prev >= 0))) {
        zeroCrossings++;
      }
      prev = s;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    frameRms[f] = rms;
    frameZcr[f] = zeroCrossings / frameLen;
    if (rms > maxFrameRms) maxFrameRms = rms;
    if (rms >= 0.0015) {
      activeIndices.push(f);
      activeSumSq += sumSq / frameLen;
    }
  }

  if (activeIndices.length === 0) {
    return neutral;
  }

  const activeMeanSq = activeSumSq / activeIndices.length;
  const activeRmsDb = 20 * Math.log10(Math.max(1e-6, Math.sqrt(activeMeanSq)));
  if (activeRmsDb <= -65) {
    return neutral;
  }

  const activeDbs = activeIndices.map((idx) => 20 * Math.log10(Math.max(1e-6, frameRms[idx])));
  const medianActiveDb = medianOf(activeDbs);
  const maxFrameDb = 20 * Math.log10(Math.max(1e-6, maxFrameRms));

  let energyDynamic: EnergyDynamic = 'steady';
  if (activeRmsDb >= -13 || (medianActiveDb >= -14.5 && maxFrameDb >= -9)) {
    energyDynamic = 'shouting';
  } else if (maxFrameDb - medianActiveDb >= 11.5 && maxFrameDb >= -20) {
    energyDynamic = 'burst';
  } else if (activeRmsDb <= -30 && maxFrameDb <= -22) {
    energyDynamic = 'whisper';
  }

  // Leading breath: soft non-silent onset (>= 60ms) well before main speech peak
  let hasLeadingBreath = false;
  const peakThreshold = Math.max(0.025, maxFrameRms * 0.45);
  const firstPeakIdx = frameRms.findIndex((r) => r >= peakThreshold);
  if (firstPeakIdx >= 5 && firstPeakIdx <= Math.floor(frameCount * 0.55)) {
    let softBreathFrames = 0;
    const breathCeiling = Math.min(0.08, maxFrameRms * 0.28);
    for (let f = 0; f < firstPeakIdx; f++) {
      const r = frameRms[f];
      if (r >= 0.0025 && r <= breathCeiling) {
        softBreathFrames++;
      }
    }
    if (softBreathFrames >= 3) {
      hasLeadingBreath = true;
    }
  }

  // Pitch contour via normalized autocorrelation over 40ms windows (20ms hop)
  const pitchWinLen = Math.max(64, Math.round(safeRate * 0.04));
  const pitchHop = frameLen;
  const minLag = Math.max(2, Math.floor(safeRate / 480));
  const maxLag = Math.min(pitchWinLen - 2, Math.ceil(safeRate / 70));
  const activeMeanRms = Math.sqrt(activeMeanSq);
  const pitchFloor = Math.max(0.004, activeMeanRms * 0.25);
  const voicedPitches: number[] = [];
  const activeZcrs: number[] = [];

  for (let start = 0; start + pitchWinLen <= sampleCount; start += pitchHop) {
    let energy = 0;
    for (let i = 0; i < pitchWinLen; i++) {
      const s = samples[start + i];
      energy += s * s;
    }
    const winRms = Math.sqrt(energy / pitchWinLen);
    if (winRms < pitchFloor) continue;

    const frameIdx = Math.min(frameCount - 1, Math.floor(start / frameLen));
    activeZcrs.push(frameZcr[frameIdx]);

    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      let e1 = 0;
      let e2 = 0;
      const len = pitchWinLen - lag;
      for (let i = 0; i < len; i++) {
        const a = samples[start + i];
        const b = samples[start + i + lag];
        sum += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const denom = Math.sqrt(e1 * e2);
      if (denom > 1e-9) {
        const corr = sum / denom;
        if (corr > bestCorr) {
          bestCorr = corr;
          bestLag = lag;
        }
      }
    }
    if (bestCorr >= 0.55 && bestLag > 0) {
      voicedPitches.push(safeRate / bestLag);
    }
  }

  let pitchTrend: PitchTrend = 'flat';
  if (voicedPitches.length >= 4) {
    const mid = Math.floor(voicedPitches.length / 2);
    const firstMed = medianOf(voicedPitches.slice(0, mid));
    const secondMed = medianOf(voicedPitches.slice(mid));
    const deltaRatio = firstMed > 0 ? (secondMed - firstMed) / firstMed : 0;
    const sorted = [...voicedPitches].sort((a, b) => a - b);
    const p10 = sorted[Math.floor(sorted.length * 0.1)];
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
    const rangeRatio = p10 > 0 ? p90 / p10 : 1;

    if (deltaRatio >= 0.12) {
      pitchTrend = 'rising';
    } else if (deltaRatio <= -0.12) {
      pitchTrend = 'falling';
    } else if (rangeRatio >= 1.45) {
      pitchTrend = 'wide';
    }
  } else if (activeZcrs.length >= 4) {
    const mid = Math.floor(activeZcrs.length / 2);
    const firstMed = medianOf(activeZcrs.slice(0, mid));
    const secondMed = medianOf(activeZcrs.slice(mid));
    const deltaRatio = firstMed > 0 ? (secondMed - firstMed) / firstMed : 0;
    if (deltaRatio >= 0.25) pitchTrend = 'rising';
    else if (deltaRatio <= -0.25) pitchTrend = 'falling';
  }

  // Speech rate via smoothed energy envelope peaks per second
  const durationSec = sampleCount / safeRate;
  const smoothed = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const prev = i > 0 ? frameRms[i - 1] : frameRms[i];
    const next = i + 1 < frameCount ? frameRms[i + 1] : frameRms[i];
    smoothed[i] = 0.25 * prev + 0.5 * frameRms[i] + 0.25 * next;
  }

  let maxSmooth = 0;
  let minActiveSmooth = Infinity;
  for (const idx of activeIndices) {
    if (smoothed[idx] > maxSmooth) maxSmooth = smoothed[idx];
    if (smoothed[idx] < minActiveSmooth) minActiveSmooth = smoothed[idx];
  }

  const minPeakHeight = Math.max(0.004, maxSmooth * 0.18);
  const minPeakSpacingFrames = 4; // 80ms at 20ms frames
  const peakIndices: number[] = [];

  for (let i = 1; i < frameCount - 1; i++) {
    const val = smoothed[i];
    if (val < minPeakHeight) continue;
    if (val > smoothed[i - 1] && val >= smoothed[i + 1]) {
      const prevIdx = peakIndices[peakIndices.length - 1];
      if (prevIdx === undefined) {
        peakIndices.push(i);
        continue;
      }
      if (i - prevIdx < minPeakSpacingFrames) {
        if (val > smoothed[prevIdx]) peakIndices[peakIndices.length - 1] = i;
        continue;
      }
      let valley = val;
      for (let j = prevIdx + 1; j < i; j++) {
        if (smoothed[j] < valley) valley = smoothed[j];
      }
      if (valley <= Math.min(smoothed[prevIdx], val) * 0.82) {
        peakIndices.push(i);
      } else if (val > smoothed[prevIdx]) {
        peakIndices[peakIndices.length - 1] = i;
      }
    }
  }

  let speechRate: SpeechRate = 'normal';
  if (durationSec >= 0.5) {
    const activeFraction = activeIndices.length / frameCount;
    const isUnmodulatedSustainedTone =
      peakIndices.length <= 1 &&
      activeFraction >= 0.7 &&
      maxSmooth > 0 &&
      (maxSmooth - minActiveSmooth) / maxSmooth < 0.35;

    if (!isUnmodulatedSustainedTone) {
      const peaksPerSec = peakIndices.length / durationSec;
      if (peaksPerSec < 2.5) speechRate = 'slow';
      else if (peaksPerSec >= 7.2) speechRate = 'rushed';
      else if (peaksPerSec >= 5.0) speechRate = 'fast';
    }
  }

  const prosodyHint = formatProsodyHint({
    pitchTrend,
    speechRate,
    energyDynamic,
    hasLeadingBreath
  });

  return {
    pitchTrend,
    speechRate,
    energyDynamic,
    hasLeadingBreath,
    prosodyHint
  };
}

export function shouldRunEmotionModelForSegment({
  durationSec,
  energyHint,
  prosody,
  text,
  mode
}: {
  durationSec: number;
  energyHint?: EnergyHint;
  prosody: ProsodyFeatures;
  text: string;
  mode: EmotionAnalysisMode;
}): boolean {
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  return (
    durationSec >= 1.2 &&
    (prosody.energyDynamic !== 'steady' ||
      prosody.pitchTrend === 'wide' ||
      energyHint === 'loud' ||
      energyHint === 'quiet' ||
      /[!?…]{1,}|—/.test(text))
  );
}

export function pcm16leToWavBuffer(pcm16le: Buffer, sampleRate = 16000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcm16le.length - (pcm16le.length % 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, dataSize === pcm16le.length ? pcm16le : pcm16le.subarray(0, dataSize)]);
}

export async function extractSegmentPcmMap(
  audioPath: string,
  segments: ReadonlyArray<{ id: string; start: number; end: number }>,
  signal?: AbortSignal,
  sampleRate = 16000
): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (!audioPath || !segments.length || signal?.aborted) return result;

  const normalized = segments
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .map((s) => ({
      id: s.id,
      startSample: Math.max(0, Math.floor(s.start * sampleRate)),
      endSample: Math.max(0, Math.ceil(s.end * sampleRate)),
      chunks: [] as Buffer[]
    }))
    .filter((s) => s.endSample > s.startSample)
    .sort((a, b) => a.startSample - b.startSample);

  if (!normalized.length) return result;
  const maxEndSec = Math.max(...segments.map((s) => s.end).filter(Number.isFinite));

  await new Promise<void>((resolve) => {
    const args = [
      '-v', 'error',
      '-i', audioPath,
      '-map', '0:a:0',
      '-vn',
      '-ac', '1',
      '-ar', String(sampleRate),
      ...(Number.isFinite(maxEndSec) && maxEndSec > 0 ? ['-t', String(Math.ceil(maxEndSec + 0.5))] : []),
      '-f', 's16le',
      'pipe:1'
    ];
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

    const onAbort = () => {
      if (!child.killed) child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let currentSample = 0;
    let leftover: Buffer | null = null;
    let activeIdx = 0;

    child.stdout.on('data', (rawChunk: Buffer) => {
      if (signal?.aborted) return;
      const buf = leftover ? Buffer.concat([leftover, rawChunk]) : rawChunk;
      const evenLen = buf.length - (buf.length % 2);
      leftover = evenLen < buf.length ? buf.subarray(evenLen) : null;
      if (evenLen <= 0) return;

      const chunkSamples = evenLen / 2;
      const chunkStartSample = currentSample;
      const chunkEndSample = currentSample + chunkSamples;
      currentSample = chunkEndSample;

      while (activeIdx < normalized.length && normalized[activeIdx].endSample <= chunkStartSample) {
        activeIdx++;
      }

      for (let i = activeIdx; i < normalized.length; i++) {
        const seg = normalized[i];
        if (seg.startSample >= chunkEndSample) break;
        const overlapStart = Math.max(seg.startSample, chunkStartSample);
        const overlapEnd = Math.min(seg.endSample, chunkEndSample);
        if (overlapEnd > overlapStart) {
          const byteStart = (overlapStart - chunkStartSample) * 2;
          const byteEnd = (overlapEnd - chunkStartSample) * 2;
          seg.chunks.push(Buffer.from(buf.subarray(byteStart, byteEnd)));
        }
      }
    });

    child.on('error', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    child.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
  });

  if (signal?.aborted) return new Map<string, Buffer>();
  for (const seg of normalized) {
    if (seg.chunks.length > 0) {
      result.set(seg.id, Buffer.concat(seg.chunks));
    }
  }
  return result;
}

export function formatAudioEmotionResult(result?: AudioEmotionResult | null): string | undefined {
  if (!result || !result.label) return undefined;
  const label = result.label.trim().toLowerCase();
  if (!label) return undefined;
  const hint = result.deliveryHint?.trim();
  const head = `${label} (${result.intensity})`;
  return hint ? `${head}: ${hint}` : head;
}

function parseOpenRouterEmotionJson(rawContent: string): {
  emotion: string;
  intensity: 'low' | 'medium' | 'high';
  deliveryHint: string;
  confidence?: number;
} | null {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (candidate: string) => {
    try {
      const parsed = JSON.parse(candidate) as {
        emotion?: unknown;
        label?: unknown;
        intensity?: unknown;
        deliveryHint?: unknown;
        confidence?: unknown;
      };
      const rawEmotion = typeof parsed.emotion === 'string'
        ? parsed.emotion
        : typeof parsed.label === 'string'
          ? parsed.label
          : '';
      const emotion = rawEmotion.trim().toLowerCase();
      if (!emotion) return null;

      const rawIntensity = typeof parsed.intensity === 'string' ? parsed.intensity.trim().toLowerCase() : '';
      const intensity: 'low' | 'medium' | 'high' =
        rawIntensity === 'low' || rawIntensity === 'high' || rawIntensity === 'medium'
          ? rawIntensity
          : 'medium';

      const deliveryHint = typeof parsed.deliveryHint === 'string'
        ? parsed.deliveryHint.trim().slice(0, 120)
        : '';
      const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? clamp01(parsed.confidence)
        : undefined;

      return { emotion, intensity, deliveryHint, confidence };
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParse(cleaned.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1'));
  }
  return null;
}

export interface AnalyzeClipOpenRouterOptions {
  pcm16le?: Buffer;
  wavBuffer?: Buffer;
  sampleRate?: number;
  model?: string;
  apiKey?: string;
  text?: string;
  speaker?: string;
  signal?: AbortSignal;
  usageContext?: GptUsageContext;
  timeoutMs?: number;
}

export async function analyzeClipWithOpenRouterAudio(
  options: AnalyzeClipOpenRouterOptions
): Promise<AudioEmotionResult | null> {
  if (options.signal?.aborted) return null;

  let apiKey = (options.apiKey || '').trim();
  if (!apiKey) {
    try {
      apiKey = validateAsciiKey(ConfigService.get('openRouterToken'), 'OpenRouter API anahtarı', 'sk-or-...');
    } catch {
      return null;
    }
  }

  const wavBuffer = options.wavBuffer
    ?? (options.pcm16le ? pcm16leToWavBuffer(options.pcm16le, options.sampleRate ?? 16000) : null);
  if (!wavBuffer || wavBuffer.length <= 44) return null;

  const model = (options.model || DEFAULT_OPENROUTER_EMOTION_MODEL).trim() || DEFAULT_OPENROUTER_EMOTION_MODEL;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const contextHint = [
    options.speaker ? `Speaker: ${options.speaker}.` : '',
    options.text ? `Line: "${options.text.slice(0, 180)}".` : ''
  ].filter(Boolean).join(' ');

  const prompt =
    `Listen to this vocal dialogue clip and classify the speaker's vocal emotion and acting delivery. ` +
    (contextHint ? `${contextHint} ` : '') +
    `Return ONLY raw valid JSON (no markdown) in this exact schema: ` +
    `{"emotion":"<angry|happy|sad|fearful|surprised|disgusted|neutral|tense|tender>","intensity":"<low|medium|high>","deliveryHint":"<3-7 word English TTS voice acting cue>"}.`;

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://dubai.local',
        'X-Title': 'DubAI Studio'
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        usage: { include: true },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'input_audio',
                input_audio: {
                  data: wavBuffer.toString('base64'),
                  format: 'wav'
                }
              }
            ]
          }
        ]
      }),
      signal
    });

    if (!response.ok) return null;

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    try {
      const promptTokens = Number(payload.usage?.prompt_tokens || 0);
      const completionTokens = Number(payload.usage?.completion_tokens || 0);
      const reasoningTokens = Number(payload.usage?.completion_tokens_details?.reasoning_tokens || 0);
      const totalTokens = Number(payload.usage?.total_tokens || promptTokens + completionTokens);
      let costUsd = Number(payload.usage?.cost ?? NaN);
      let isEstimated = false;
      if (!Number.isFinite(costUsd) || costUsd < 0) {
        const est = estimateLlmCostUsd(model, promptTokens, completionTokens);
        costUsd = est.costUsd;
        isEstimated = est.isEstimated;
      }
      if (promptTokens > 0 || completionTokens > 0 || costUsd > 0) {
        usageLedger.record({
          area: 'dubbing',
          op: 'analyze',
          projectId: options.usageContext?.projectId,
          projectName: options.usageContext?.projectName,
          provider: 'openrouter',
          model,
          promptTokens,
          completionTokens,
          reasoningTokens,
          totalTokens,
          units: 1,
          unitLabel: 'replik',
          costUsd,
          isEstimated
        });
      }
    } catch {
      // Usage recording must never block pipeline
    }

    const content = payload.choices?.[0]?.message?.content;
    if (!content) return null;

    const parsed = parseOpenRouterEmotionJson(content);
    if (!parsed) return null;

    return {
      label: parsed.emotion,
      intensity: parsed.intensity,
      deliveryHint: parsed.deliveryHint,
      confidence: parsed.confidence ?? 0.85,
      source: 'openrouter-audio'
    };
  } catch {
    return null;
  }
}

interface SerWorkerMessage {
  ready?: boolean;
  ok?: boolean;
  label?: string;
  confidence?: number;
  error?: string;
}

interface SerWorkerProcess {
  child: ChildProcessWithoutNullStreams;
  lines: Interface;
  closed: Promise<void>;
}

export function mapSerWorkerOutput(
  label: unknown,
  confidence: unknown
): AudioEmotionResult | null {
  if (typeof label !== 'string' || typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return null;
  }
  const normalized = label.trim().toLowerCase();
  if (!(normalized in SUPPORTED_SER_HINTS) || confidence < 0.50) {
    return null;
  }
  const intensity: 'low' | 'medium' | 'high' =
    confidence >= 0.82 ? 'high' : confidence >= 0.65 ? 'medium' : 'low';
  return {
    label: normalized,
    intensity,
    deliveryHint: SUPPORTED_SER_HINTS[normalized],
    confidence: Math.round(confidence * 1000) / 1000,
    source: 'local-ser'
  };
}

export class PersistentSerWorker {
  private process?: SerWorkerProcess;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private unavailable = false;

  constructor(private readonly workDir: string) {}

  analyzeClip(audioPath: string, signal?: AbortSignal): Promise<AudioEmotionResult | null> {
    const result = this.queue.then(async () => {
      if (signal?.aborted || this.disposed || this.unavailable) return null;
      const proc = this.process ?? (await this.start(signal));
      if (!proc) return null;

      try {
        const message = await this.receive(proc, 45_000, signal, {
          cmd: 'analyze_clip',
          audioPath
        });
        if (!message?.ok) return null;
        return mapSerWorkerOutput(message.label, message.confidence);
      } catch {
        proc.child.kill();
        if (this.process === proc) this.process = undefined;
        return null;
      }
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async start(signal?: AbortSignal): Promise<SerWorkerProcess | null> {
    const commands = process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
    for (const command of commands) {
      if (signal?.aborted || this.disposed) return null;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(command, ['-u', '-c', SER_WORKER_PY], {
          cwd: this.workDir,
          windowsHide: true
        });
      } catch {
        continue;
      }
      const finishDownload = watchModelDownload(child.stderr, 'local-ser', 'emotion2vec_plus_base');
      child.on('error', () => undefined);
      child.stdin.on('error', () => undefined);
      const lines = createInterface({ input: child.stdout });
      const closed = new Promise<void>((resolve) =>
        child.once('close', () => {
          lines.close();
          resolve();
        })
      );
      const proc: SerWorkerProcess = { child, lines, closed };
      this.process = proc;
      let response: SerWorkerMessage | null = null;
      try {
        response = await this.receive(proc, 300_000, signal);
        if (response?.ready) return proc;
      } catch {
        // try next or degrade cleanly
      } finally {
        finishDownload(Boolean(response?.ready));
      }
      child.kill();
      await closed;
      if (this.process === proc) this.process = undefined;
      if (response?.error === 'FUNASR_NOT_INSTALLED') {
        this.unavailable = true;
        return null;
      }
    }
    this.unavailable = true;
    return null;
  }

  private receive(
    proc: SerWorkerProcess,
    timeoutMs: number,
    signal?: AbortSignal,
    request?: object
  ): Promise<SerWorkerMessage | null> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      const { child, lines } = proc;
      if (child.exitCode !== null || child.killed || !child.stdin.writable) {
        resolve(null);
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
      const finish = (msg: SerWorkerMessage | null) => {
        cleanup();
        resolve(msg);
      };
      const onLine = (line: string) => {
        try {
          finish(JSON.parse(line) as SerWorkerMessage);
        } catch {
          finish(null);
        }
      };
      const onClose = () => finish(null);
      const onError = () => finish(null);
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);

      lines.once('line', onLine);
      child.once('close', onClose);
      child.once('error', onError);
      child.stdin.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (request) {
        child.stdin.write(JSON.stringify(request) + '\n');
      }
    });
  }

  async close(): Promise<void> {
    this.disposed = true;
    const proc = this.process;
    if (!proc) return;
    const { child, closed } = proc;
    const timer = setTimeout(() => child.kill(), 500);
    if (child.stdin.writable && !child.killed) {
      child.stdin.end('{"cmd":"quit"}\n');
    }
    await closed;
    clearTimeout(timer);
    this.process = undefined;
  }
}

export interface ProsodyEmotionSegmentInput {
  id: string;
  start: number;
  end: number;
  text: string;
  speaker?: string;
  energyHint?: EnergyHint;
  prosodyHint?: string;
  audioEmotion?: string;
}

export interface ProsodyEmotionSettings {
  emotionAnalysisMode: EmotionAnalysisMode;
  emotionEngine: EmotionEngine;
  openrouterEmotionModel: string;
}

export async function enrichSegmentsWithProsodyAndEmotion(options: {
  audioPath?: string;
  segments: ReadonlyArray<ProsodyEmotionSegmentInput>;
  settings: ProsodyEmotionSettings;
  workDir?: string;
  signal?: AbortSignal;
  usageContext?: GptUsageContext;
  onProgress?: (completed: number, total: number) => void;
}): Promise<Map<string, { prosodyHint?: string; audioEmotion?: string }>> {
  const output = new Map<string, { prosodyHint?: string; audioEmotion?: string }>();
  const { audioPath, segments, settings, signal } = options;
  if (!audioPath || !segments.length || signal?.aborted) return output;

  const pcmById = await extractSegmentPcmMap(audioPath, segments, signal, 16000);
  if (signal?.aborted || pcmById.size === 0) return output;

  const prosodyById = new Map<string, ProsodyFeatures>();
  const qualifying: Array<{ seg: ProsodyEmotionSegmentInput; pcm: Buffer }> = [];

  for (const seg of segments) {
    const existingProsody = seg.prosodyHint?.trim();
    const existingEmotion = seg.audioEmotion?.trim();
    const pcm = pcmById.get(seg.id);
    if (!pcm) {
      if (existingProsody || existingEmotion) {
        output.set(seg.id, {
          ...(existingProsody ? { prosodyHint: existingProsody } : {}),
          ...(existingEmotion ? { audioEmotion: existingEmotion } : {})
        });
      }
      continue;
    }

    const prosody = analyzePcmProsody(pcm, 16000);
    prosodyById.set(seg.id, prosody);
    const resolvedProsody = existingProsody || prosody.prosodyHint || undefined;

    if (resolvedProsody || existingEmotion) {
      output.set(seg.id, {
        ...(resolvedProsody ? { prosodyHint: resolvedProsody } : {}),
        ...(existingEmotion ? { audioEmotion: existingEmotion } : {})
      });
    }

    if (
      !existingEmotion &&
      settings.emotionAnalysisMode !== 'off' &&
      shouldRunEmotionModelForSegment({
        durationSec: Math.max(0, seg.end - seg.start),
        energyHint: seg.energyHint,
        prosody,
        text: seg.text,
        mode: settings.emotionAnalysisMode
      })
    ) {
      qualifying.push({ seg, pcm });
    }
  }

  if (qualifying.length === 0 || signal?.aborted) {
    return output;
  }

  let serWorker: PersistentSerWorker | null = null;
  const serTempDir = options.workDir || tmpdir();
  if (settings.emotionEngine === 'local-ser') {
    serWorker = new PersistentSerWorker(serTempDir);
  }

  try {
    for (let i = 0; i < qualifying.length; i++) {
      if (signal?.aborted) break;
      const { seg, pcm } = qualifying[i];
      let emotionResult: AudioEmotionResult | null = null;

      if (settings.emotionEngine === 'local-ser' && serWorker) {
        const tmpWav = path.join(serTempDir, `ser_${randomUUID()}.wav`);
        try {
          await fs.writeFile(tmpWav, pcm16leToWavBuffer(pcm, 16000));
          emotionResult = await serWorker.analyzeClip(tmpWav, signal);
        } catch {
          emotionResult = null;
        } finally {
          await fs.rm(tmpWav, { force: true }).catch(() => undefined);
        }
      } else {
        emotionResult = await analyzeClipWithOpenRouterAudio({
          pcm16le: pcm,
          sampleRate: 16000,
          model: settings.openrouterEmotionModel,
          text: seg.text,
          speaker: seg.speaker,
          signal,
          usageContext: options.usageContext
        });
      }

      const formatted = formatAudioEmotionResult(emotionResult);
      if (formatted) {
        const prev = output.get(seg.id) ?? {};
        output.set(seg.id, { ...prev, audioEmotion: formatted });
      }
      options.onProgress?.(i + 1, qualifying.length);
    }
  } finally {
    await serWorker?.close();
  }

  return output;
}
