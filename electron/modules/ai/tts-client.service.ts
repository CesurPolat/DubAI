import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { modelSupportsInlineAudioTags, stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import { ConfigService, type AiProvider } from '../../services/config.service';
import { fetchOpenRouterTtsCatalog } from '../../services/setup.service';
import { estimateTtsCostUsd, usageLedger } from '../../services/usage-ledger.service';
import {
  ALL_VOICE_CATALOG,
  OPENAI_VOICE_SET,
  resolveGeminiVoice,
  resolveOpenAiVoiceForModel
} from '../../services/voice-catalog';
import { RateLimitError, type GptUsageContext, type TtsOptions, type TtsReferenceEntry, type TtsSynthesisResult, type TtsWordTiming } from './ai.types';
import { getOpenAiApiKey, parseRetryAfterMs, validateAsciiKey } from './llm-client.service';

const execFilePromise = promisify(execFile);

function timingSeconds(value: unknown, scale: number): number {
  return typeof value === 'number' || (typeof value === 'string' && value.trim())
    ? Number(value) * scale
    : NaN;
}

function normalizeWordTimings(value: unknown, unit?: unknown): TtsWordTiming[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const timings: TtsWordTiming[] = [];
  for (const entry of value) {
    const item = asRecord(entry);
    const word = item['word'] ?? item['text'];
    const scale = /^(ms|milliseconds?)$/i.test(String(item['unit'] ?? unit)) ? 0.001 : 1;
    const startMs = item['start_ms'] ?? item['startMs'] ?? item['start_time_ms'];
    const endMs = item['end_ms'] ?? item['endMs'] ?? item['end_time_ms'];
    const start = startMs !== undefined ? timingSeconds(startMs, 0.001)
      : timingSeconds(item['start'] ?? item['start_time'] ?? item['start_seconds'], scale);
    const end = endMs !== undefined ? timingSeconds(endMs, 0.001)
      : timingSeconds(item['end'] ?? item['end_time'] ?? item['end_seconds'], scale);
    if (typeof word === 'string' && word.trim() && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
      timings.push({ word: word.trim(), start, end });
    }
  }
  return timings.length ? timings.sort((a, b) => a.start - b.start || a.end - b.end) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function parseTtsJsonResponse(buffer: Buffer): {
  audio: Buffer;
  mediaType?: string;
  wordTimings?: TtsWordTiming[];
} {
  const root = asRecord(JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, '')));
  const containers = [root, asRecord(root['output']), asRecord(root['data']), ...(
    Array.isArray(root['data']) ? root['data'].map(asRecord) : []
  )];
  let encoded: string | undefined;
  let mediaType: string | undefined;
  let wordTimings: TtsWordTiming[] | undefined;
  for (const container of containers) {
    const audio = [container['audio'], container['audio_base64'], container['data'], container['b64_json']]
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!encoded && audio) {
      encoded = audio.trim();
      const type = container['media_type'] ?? root['media_type'];
      mediaType = typeof type === 'string' ? type.toLowerCase() : undefined;
    }
    const unit = container['timestamp_unit'] ?? container['time_unit'] ?? container['unit']
      ?? root['timestamp_unit'] ?? root['time_unit'] ?? root['unit'];
    for (const field of [container['words'], container['word_timings'], container['timestamps'], container['alignment']]) {
      const nested = asRecord(field);
      wordTimings ??= normalizeWordTimings(
        nested['words'] ?? nested['word_timings'] ?? field,
        nested['timestamp_unit'] ?? nested['time_unit'] ?? nested['unit'] ?? unit
      );
    }
  }
  const prefix = encoded?.match(/^data:(audio\/[^;,]+);base64,/i);
  if (prefix) {
    mediaType = prefix[1].toLowerCase();
    encoded = encoded!.slice(prefix[0].length);
  }
  const base64 = encoded?.replace(/\s+/g, '') ?? '';
  const audio = /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? Buffer.from(base64, 'base64') : Buffer.alloc(0);
  if (!audio.length) throw new Error('TTS JSON response did not contain valid base64 audio.');
  return { audio, mediaType, wordTimings };
}

function audioStamp(audioPath: string): string {
  const { ino, size, mtimeMs } = fs.statSync(audioPath);
  return JSON.stringify([ino, size, mtimeMs]);
}

export function readTtsWordTimings(audioPath: string): TtsWordTiming[] | undefined {
  try {
    const sidecar = asRecord(JSON.parse(fs.readFileSync(audioPath + '.timings.json', 'utf8')));
    return sidecar['audioStamp'] === audioStamp(audioPath) ? normalizeWordTimings(sidecar['words']) : undefined;
  } catch {
    return undefined;
  }
}

export function writeTtsWordTimings(audioPath: string, words?: TtsWordTiming[]): void {
  const sidecar = audioPath + '.timings.json';
  if (!words?.length) {
    fs.rmSync(sidecar, { force: true });
    return;
  }
  const staged = sidecar + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(staged, JSON.stringify({ audioStamp: audioStamp(audioPath), words }));
    fs.renameSync(staged, sidecar);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

export class TtsClientService {
  constructor(private readonly getUsageContext: () => GptUsageContext) {}

  getActiveTtsSignature(): { isFreeModel: boolean; isOpenRouter: boolean; cacheSalt: string } {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    const isOpenRouter = ttsProvider === 'openrouter';
    const model = isOpenRouter
      ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
      : 'tts-1';
    const voice = isOpenRouter ? (ConfigService.get('openRouterTtsVoice') || '').trim() : '';
    const instructions = isOpenRouter
      ? (ConfigService.get('openRouterTtsInstructions') || '').trim()
      : '';
    return {
      isFreeModel: isOpenRouter && model.toLowerCase().includes(':free'),
      isOpenRouter,
      cacheSalt: JSON.stringify([ttsProvider, model, voice, instructions])
    };
  }

  async getActiveTtsReferenceCapability(): Promise<{
    supportsAudioReference: boolean;
    maxAudioReferences: number;
    model: string;
    supportsSpeed: boolean;
    speedMin?: number;
    speedMax?: number;
    supportsWordTimings: boolean;
  }> {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    if (ttsProvider !== 'openrouter') {
      return { supportsAudioReference: false, maxAudioReferences: 0, model: 'tts-1', supportsSpeed: false, supportsWordTimings: false };
    }
    const model = (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim();
    try {
      const catalog = await fetchOpenRouterTtsCatalog(false);
      const found = catalog.find((m) => m.id === model);
      if (found) {
        return {
          supportsAudioReference: found.supportsAudioReference,
          maxAudioReferences: found.maxAudioReferences,
          supportsSpeed: found.supportsSpeed,
          speedMin: found.speedMin,
          speedMax: found.speedMax,
          supportsWordTimings: found.supportsWordTimings,
          model
        };
      }
    } catch {
      // Use known model families while the catalog is unavailable.
    }
    const lower = model.toLowerCase().split(':')[0];
    const fishDrama = lower === 'fish-audio/drama-3';
    const qwenNext = lower === 'qwen/qwen-audio-3.1-tts-next';
    const seedAudio = lower.startsWith('bytedance-seed/seed-audio');
    const supportsAudioReference =
      lower.startsWith('fish-audio/') || qwenNext || seedAudio || lower.startsWith('heygen/heygen-voice');
    const supportsSpeed = fishDrama || qwenNext;
    return {
      model,
      supportsAudioReference,
      maxAudioReferences: qwenNext || seedAudio ? 3 : supportsAudioReference ? 1 : 0,
      supportsSpeed,
      speedMin: supportsSpeed ? 0.5 : undefined,
      speedMax: supportsSpeed ? 2 : undefined,
      supportsWordTimings: fishDrama || lower.startsWith('elevenlabs/eleven-v4')
    };
  }

  async synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string,
    referenceAudioPaths?: TtsReferenceEntry[],
    forceInstructions = false,
    options?: TtsOptions
  ): Promise<TtsSynthesisResult> {
    const studio = ConfigService.getStudioSettings();
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    const openAiVoices = OPENAI_VOICE_SET;

    const isOpenRouter = ttsProvider === 'openrouter';
    const endpoint = isOpenRouter
      ? 'https://openrouter.ai/api/v1/audio/speech'
      : 'https://api.openai.com/v1/audio/speech';
    const apiKey = isOpenRouter
      ? validateAsciiKey(
          ConfigService.get('openRouterToken'),
          'OpenRouter API anahtarı',
          'sk-or-v1-...'
        )
      : getOpenAiApiKey();
    const model = isOpenRouter
      ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
      : 'tts-1';

    // Check dynamic reference-audio (stateless voice cloning) capability
    const refCap = await this.getActiveTtsReferenceCapability();
    let inputReferences: Array<
      | { type: 'input_audio'; input_audio: { data: string; format: string } }
      | { type: 'text'; text: string }
    > = [];
    let referenceCount = 0;
    if (isOpenRouter && referenceAudioPaths && referenceAudioPaths.length > 0 && refCap.supportsAudioReference && refCap.maxAudioReferences > 0) {
      const effectiveMaxRefs = Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount);
      const usableRefs = referenceAudioPaths
        .map((r) => (typeof r === 'string' ? { path: r, text: undefined } : r))
        .filter((r) => r.path && fs.existsSync(r.path) && fs.statSync(r.path).size >= 4096)
        .slice(0, effectiveMaxRefs);
      referenceCount = usableRefs.length;
      for (const ref of usableRefs) {
        const ext = path.extname(ref.path).toLowerCase();
        const format = ext === '.mp3' ? 'mp3' : ext === '.ogg' ? 'ogg' : 'wav';
        const b64 = fs.readFileSync(ref.path).toString('base64');
        inputReferences.push({
          type: 'input_audio',
          input_audio: { data: `data:audio/${format === 'mp3' ? 'mpeg' : format};base64,${b64}`, format }
        });
        if (studio.dubbing.sendRefTranscriptText && ref.text && ref.text.trim()) {
          inputReferences.push({
            type: 'text',
            text: ref.text.trim()
          });
        }
      }
    }

    const isGeminiModel = isOpenRouter && model.toLowerCase().includes('gemini');
    const isKnownStudioVoice = (v: string): boolean => {
      const low = v.toLowerCase();
      return openAiVoices.has(low) || ALL_VOICE_CATALOG.some((e) => e.id.toLowerCase() === low);
    };
    let resolvedVoice: string | undefined;
    if (!isOpenRouter) {
      resolvedVoice = resolveOpenAiVoiceForModel(voice, model);
    } else {
      const configuredVoice = (ConfigService.get('openRouterTtsVoice') || '').trim();
      const isOpenAiModelOnOr = model.toLowerCase().startsWith('openai/');
      const segVoice = (voice || '').trim();

      if (isGeminiModel) {
        // Map studio OpenAI or direct Gemini voice IDs to distinct Gemini voices
        resolvedVoice = resolveGeminiVoice(segVoice, configuredVoice || 'Zephyr');
      } else if (isOpenAiModelOnOr) {
        resolvedVoice = segVoice
          ? resolveOpenAiVoiceForModel(segVoice, model)
          : resolveOpenAiVoiceForModel(configuredVoice || 'nova', model);
      } else if (inputReferences.length > 0) {
        // OpenRouter stateless voice cloning: voice and input_references are mutually exclusive.
        resolvedVoice = undefined;
      } else if (refCap.supportsAudioReference) {
        // Fish Audio / Qwen Next / Seed Audio / HeyGen accept requests without voice.
        // Never forward OpenAI/Gemini preset names (like 'Zephyr' or 'fable') as Fish Audio reference_id!
        if (configuredVoice && !isKnownStudioVoice(configuredVoice)) {
          resolvedVoice = configuredVoice;
        } else {
          resolvedVoice = undefined;
        }
      } else {
        if (segVoice && !openAiVoices.has(segVoice.toLowerCase())) {
          resolvedVoice = segVoice;
        } else if (configuredVoice) {
          resolvedVoice = configuredVoice;
        } else {
          throw new Error(
            `"${model}" modeli OpenAI ses adlarını (${segVoice || 'nova'}) kabul etmiyor. Lütfen Ayarlar > OpenRouter TTS Voice ID alanına bu model için geçerli bir ses/reference ID girin veya referans ses klibi içeren bir video kullanın.`
          );
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    };
    if (isOpenRouter) {
      headers['HTTP-Referer'] = 'https://dubai.local';
      headers['X-Title'] = 'DubAI Studio';
    }

    const wantsPcm = isGeminiModel && !(refCap.supportsWordTimings && options?.requestWordTimings);
    const responseFormat = wantsPcm ? 'pcm' : 'mp3';
    const globalInstructions = isOpenRouter
      ? (ConfigService.get('openRouterTtsInstructions') || '').trim()
      : '';
    const lineInstructions = (segmentInstructions || '').trim();
    const combinedInstructions = [globalInstructions, lineInstructions].filter(Boolean).join('. ');

    const input = modelSupportsInlineAudioTags(model) ? text : stripInlineAudioTags(text) || text.trim();
    const payload: Record<string, unknown> = {
      model,
      input,
      response_format: responseFormat
    };
    if (refCap.supportsSpeed && options?.speed !== undefined && Number.isFinite(options.speed)) {
      payload['speed'] = Math.min(refCap.speedMax ?? 2, Math.max(refCap.speedMin ?? 0.5, options.speed));
    }
    if (refCap.supportsWordTimings && options?.requestWordTimings) {
      payload['timestamp_granularities'] = ['word'];
    }
    if (resolvedVoice) {
      payload['voice'] = resolvedVoice;
    }
    if (inputReferences.length > 0) {
      payload['input_references'] = inputReferences;
    }
    const allowInstructions =
      inputReferences.length === 0 || studio.dubbing.sendInstructionsWithRef || Boolean(forceInstructions);
    if (combinedInstructions && allowInstructions) {
      payload['instructions'] = combinedInstructions;
    }

    if (isOpenRouter) {
      console.log(
        `[DubAI TTS] model=${model} voice=${resolvedVoice ?? '(none)'} refs=${inputReferences.length} refCap=${refCap.supportsAudioReference}`
      );
    }

    const request = () => fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal
    });
    let response = await request();
    const readError = (failed: Response) => failed.text().catch(() => failed.statusText);
    let errText = response.ok ? '' : await readError(response);
    if (
      (response.status === 400 || response.status === 404) &&
      ('speed' in payload || 'timestamp_granularities' in payload) &&
      (/timestamp[_\s-]*granularities|\bspeed\b/i.test(errText) ||
        ('timestamp_granularities' in payload && /no endpoints found/i.test(errText)))
    ) {
      delete payload['speed'];
      delete payload['timestamp_granularities'];
      response = await request();
      errText = response.ok ? '' : await readError(response);
    }

    if (!response.ok) {
      const label = isOpenRouter ? 'OpenRouter TTS' : 'OpenAI TTS';
      // If provider rejected reference audio or flagged copyright/content restrictions (HTTP 400),
      // step down gracefully (first try primary ref only if multiple refs were sent, then retry without refs)
      // instead of aborting the whole dub.
      const isRefOrPolicy400 =
        response.status === 400 &&
        inputReferences.length > 0 &&
        /reference[\s_-]*audio|audio[\s_-]*references?|input[\s_-]*references?|copyright|restriction|policy|safety|prohibited/i.test(
          errText
        );
      if (isRefOrPolicy400) {
        if (referenceAudioPaths && referenceAudioPaths.length > 1) {
          console.warn(
            `[GptService] Multi-ref TTS rejected (${errText.slice(0, 120)}), retrying with primary ref only.`
          );
          try {
            const singleRes = await this.synthesizeSpeech(
              text,
              voice,
              outputPath,
              signal,
              segmentInstructions,
              [referenceAudioPaths[0]],
              forceInstructions,
              options
            );
            return { ...singleRes, fallbackUsed: true };
          } catch (error) {
            if (signal?.aborted) throw error;
            // Fall through to no-ref fallback below
          }
        }
        console.warn(
          `[GptService] Reference audio rejected by TTS provider (${errText.slice(0, 120)}), retrying without input_references.`
        );
        const noRef = await this.synthesizeSpeech(text, voice, outputPath, signal, segmentInstructions, undefined, forceInstructions, options);
        return { ...noRef, fallbackUsed: true };
      }
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} hatası (${response.status}): ${errText.slice(0, 500)}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const responseBuffer = Buffer.from(await response.arrayBuffer());
    const isJson = contentType.includes('application/json') ||
      /^\s*\{/.test(responseBuffer.subarray(0, 64).toString('utf8'));
    const parsed = isJson ? parseTtsJsonResponse(responseBuffer) : undefined;
    const audioBuffer = parsed?.audio ?? responseBuffer;
    if (!audioBuffer.length) throw new Error('TTS response did not contain audio.');
    const mediaType = parsed?.mediaType ?? contentType;
    const rawPcm = mediaType.includes('pcm') || mediaType.includes('l16') ||
      (wantsPcm && !parsed?.mediaType);
    if (rawPcm || (parsed?.mediaType && !/^audio\/(?:mpeg|mp3)(?:;|$)/.test(mediaType))) {
      const tmpPcm = `${outputPath}.pcm`;
      fs.writeFileSync(tmpPcm, audioBuffer);
      try {
        await execFilePromise(
          'ffmpeg',
          ['-y', ...(rawPcm ? ['-f', 's16le', '-ar', '24000', '-ac', '1'] : []), '-i', tmpPcm, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath],
          { maxBuffer: 10 * 1024 * 1024 }
        );
      } finally {
        if (fs.existsSync(tmpPcm)) {
          fs.unlinkSync(tmpPcm);
        }
      }
    } else {
      fs.writeFileSync(outputPath, audioBuffer);
    }

    const ttsOp = this.getUsageContext().ttsOpOverride || 'tts';
    const headerCostRaw =
      response.headers.get('x-openrouter-cost') ||
      response.headers.get('x-usage-cost') ||
      response.headers.get('x-cost-usd');
    const headerCost = headerCostRaw !== null ? Number(headerCostRaw) : NaN;
    let recordedCostUsd: number;
    let recordedIsEstimated: boolean;
    if (Number.isFinite(headerCost) && headerCost >= 0) {
      recordedCostUsd = headerCost;
      recordedIsEstimated = false;
    } else {
      let catalogPricePerM: number | null = null;
      if (isOpenRouter) {
        try {
          const catalog = await fetchOpenRouterTtsCatalog(false);
          catalogPricePerM =
            catalog.find((m) => m.id.toLowerCase() === model.toLowerCase())?.pricePerMillionChars ?? null;
        } catch {
          catalogPricePerM = null;
        }
      }
      const est = estimateTtsCostUsd(model, input.length, catalogPricePerM);
      recordedCostUsd = est.costUsd;
      recordedIsEstimated = est.isEstimated;
    }
    usageLedger.record({
      area: 'dubbing',
      op: ttsOp,
      projectId: this.getUsageContext().projectId,
      projectName: this.getUsageContext().projectName,
      provider: isOpenRouter ? 'openrouter' : 'openai',
      model,
      units: 1,
      unitLabel: ttsOp === 'calibrate' ? 'ses' : 'replik',
      chars: input.length,
      costUsd: recordedCostUsd,
      isEstimated: recordedIsEstimated
    });
    return { fallbackUsed: referenceCount < (referenceAudioPaths?.length ?? 0), wordTimings: parsed?.wordTimings };
  }
}
