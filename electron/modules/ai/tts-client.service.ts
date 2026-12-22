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
import { RateLimitError, type GptUsageContext, type TtsReferenceEntry } from './ai.types';
import { getOpenAiApiKey, parseRetryAfterMs, validateAsciiKey } from './llm-client.service';

const execFilePromise = promisify(execFile);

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
  }> {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    if (ttsProvider !== 'openrouter') {
      return { supportsAudioReference: false, maxAudioReferences: 0, model: 'tts-1' };
    }
    const model = (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim();
    try {
      const catalog = await fetchOpenRouterTtsCatalog(false);
      const found = catalog.find((m) => m.id === model);
      if (found) {
        return {
          supportsAudioReference: found.supportsAudioReference,
          maxAudioReferences: found.maxAudioReferences,
          model
        };
      }
    } catch {
      // Offline fallback: infer known stateless audio-reference model families
      const lower = model.toLowerCase();
      if (
        lower.startsWith('fish-audio/') ||
        lower.includes('qwen-audio-3.1-tts-next') ||
        lower.startsWith('bytedance-seed/seed-audio') ||
        lower.startsWith('heygen/heygen-voice')
      ) {
        return {
          supportsAudioReference: true,
          maxAudioReferences: lower.includes('qwen-audio-3.1-tts-next') || lower.includes('seed-audio') ? 3 : 1,
          model
        };
      }
    }
    return { supportsAudioReference: false, maxAudioReferences: 0, model };
  }

  async synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string,
    referenceAudioPaths?: TtsReferenceEntry[],
    forceInstructions = false
  ): Promise<{ fallbackUsed: boolean }> {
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
    const refCap = isOpenRouter ? await this.getActiveTtsReferenceCapability() : { supportsAudioReference: false, maxAudioReferences: 0, model };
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

    const wantsPcm = isGeminiModel;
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

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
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
              forceInstructions
            );
            return { fallbackUsed: Boolean(singleRes.fallbackUsed) };
          } catch {
            // Fall through to no-ref fallback below
          }
        }
        console.warn(
          `[GptService] Reference audio rejected by TTS provider (${errText.slice(0, 120)}), retrying without input_references.`
        );
        await this.synthesizeSpeech(text, voice, outputPath, signal, segmentInstructions, undefined, forceInstructions);
        return { fallbackUsed: true };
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
    const audioBuffer = Buffer.from(await response.arrayBuffer());

    if (wantsPcm || contentType.includes('pcm') || contentType.includes('l16')) {
      const tmpPcm = `${outputPath}.pcm`;
      fs.writeFileSync(tmpPcm, audioBuffer);
      try {
        await execFilePromise(
          'ffmpeg',
          ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', tmpPcm, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath],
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
    return { fallbackUsed: referenceCount < (referenceAudioPaths?.length ?? 0) };
  }
}
