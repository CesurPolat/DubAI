import * as fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { AiProvider, ConfigService } from './config.service';

const execFilePromise = promisify(execFile);

export interface TranslationInputItem {
  id: string;
  text: string;
  start: number;
  end: number;
}

export interface CharacterAnalysisItem {
  id: string;
  text: string;
  start: number;
  end: number;
}

export interface CharacterProfile {
  name: string;
  voice: string;
}

export interface AnalyzedLineResult {
  id: string;
  speaker: string;
  voice: string;
  speakingStyle: string;
}

const GEMINI_VOICE_MAP: Record<string, string> = {
  nova: 'Kore',
  shimmer: 'Aoede',
  onyx: 'Charon',
  echo: 'Fenrir',
  alloy: 'Zephyr',
  fable: 'Puck'
};

export class RateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

const LANG_NAMES: Record<string, string> = {
  en: 'English',
  tr: 'Turkish',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  ja: 'Japanese'
};

export class GptService {
  private validateAsciiKey(rawKey: string | undefined, label: string, prefixHint: string): string {
    const key = (rawKey || '').trim();
    if (!key) {
      throw new Error(`${label} tanımlı değil. Lütfen Ayarlar sayfasından anahtarınızı kaydedin.`);
    }
    if (!/^[\x21-\x7E]+$/.test(key)) {
      throw new Error(
        `Kayıtlı ${label} geçersiz karakter içeriyor (ASCII dışı veya boşluk). Lütfen Ayarlar sayfasından geçerli "${prefixHint}" anahtarınızı yeniden kaydedin.`
      );
    }
    return key;
  }

  private getOpenAiApiKey(): string {
    return this.validateAsciiKey(ConfigService.get('gptToken'), 'OpenAI API anahtarı', 'sk-...');
  }

  private getTranslationConfig(): {
    provider: AiProvider;
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } {
    const provider: AiProvider = ConfigService.get('aiProvider') || 'openai';

    if (provider === 'openrouter') {
      const apiKey = this.validateAsciiKey(
        ConfigService.get('openRouterToken'),
        'OpenRouter API anahtarı',
        'sk-or-v1-...'
      );
      const model = (ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini').trim();
      return {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey,
        model,
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio'
        }
      };
    }

    return {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: this.getOpenAiApiKey(),
      model: 'gpt-4o-mini',
      extraHeaders: {}
    };
  }

  private parseRetryAfterMs(response: Response, errText: string): number {
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const sec = Number(retryAfter);
      if (Number.isFinite(sec) && sec > 0) return Math.min(sec * 1000, 90_000);
    }

    const resetHeader = response.headers.get('x-ratelimit-reset');
    if (resetHeader) {
      const resetMs = Number(resetHeader);
      if (Number.isFinite(resetMs) && resetMs > Date.now()) {
        return Math.min(Math.max(2000, resetMs - Date.now() + 1000), 90_000);
      }
    }

    // OpenRouter often puts X-RateLimit-Reset inside JSON error metadata
    const match = errText.match(/"X-RateLimit-Reset"\s*:\s*"?(\d{10,14})"?/i);
    if (match) {
      const raw = Number(match[1]);
      const resetMs = raw < 1e12 ? raw * 1000 : raw;
      if (Number.isFinite(resetMs) && resetMs > Date.now()) {
        return Math.min(Math.max(2000, resetMs - Date.now() + 1000), 90_000);
      }
    }

    return 15_000;
  }

  getActiveTtsSignature(): { isFreeModel: boolean; cacheSalt: string } {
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
      cacheSalt: `${ttsProvider}|${model}|${voice}|${instructions}`
    };
  }

  private parseTranslationJson(rawContent: string): Record<string, string> | null {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const tryParse = (candidate: string): Record<string, string> | null => {
      try {
        const parsed = JSON.parse(candidate) as {
          translations?: Array<{ id: string; translatedText: string }>;
        };
        if (!Array.isArray(parsed?.translations)) return null;
        const result: Record<string, string> = {};
        for (const row of parsed.translations) {
          if (row && typeof row.id === 'string' && typeof row.translatedText === 'string') {
            result[row.id] = row.translatedText.trim();
          }
        }
        return result;
      } catch {
        return null;
      }
    };

    // 1. Direct parse
    const direct = tryParse(cleaned);
    if (direct) return direct;

    // 2. Extract outermost JSON object and strip trailing commas
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned
        .slice(firstBrace, lastBrace + 1)
        .replace(/,\s*([}\]])/g, '$1');
      const repaired = tryParse(sliced);
      if (repaired) return repaired;
    }

    return null;
  }

  async translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<Record<string, string>> {
    if (items.length === 0) return {};

    const cfg = this.getTranslationConfig();
    const srcName = LANG_NAMES[sourceLang] || sourceLang;
    const dstName = LANG_NAMES[targetLang] || targetLang;

    const payload = items.map((item) => ({
      id: item.id,
      durationSec: Math.max(0.5, Math.round((item.end - item.start) * 10) / 10),
      text: item.text
    }));

    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            `You are an expert audiovisual dubbing translator. Translate subtitle lines from ${srcName} to natural, spoken ${dstName} suitable for voiceover dubbing. ` +
            `Keep each translated line concise enough to fit comfortably within its durationSec. ` +
            `Preserve tone and meaning. Escape any double quotes inside strings properly (or use single quotes). ` +
            `Return ONLY raw valid JSON (no markdown fences, no commentary) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`
        },
        {
          role: 'user',
          content: JSON.stringify({ items: payload })
        }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    }

    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = cfg.provider === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} çeviri hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('Çeviri yanıtı boş döndü.');
    }

    const parsed = this.parseTranslationJson(rawContent);
    if (parsed) {
      return parsed;
    }

    // If model returned malformed JSON on a multi-item batch, split in half and retry automatically
    if (items.length > 1) {
      const mid = Math.ceil(items.length / 2);
      const left = await this.translateBatch(items.slice(0, mid), sourceLang, targetLang, signal);
      const right = await this.translateBatch(items.slice(mid), sourceLang, targetLang, signal);
      return { ...left, ...right };
    }

    // Single-item fallback: use cleaned plain text if JSON was malformed
    const fallbackText = rawContent
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .replace(/^[\s"{}[]+|[\s"{}\]]+$/g, '')
      .trim();
    return { [items[0].id]: fallbackText || items[0].text };
  }

  private parseAnalysisJson(
    rawContent: string
  ): { characters: CharacterProfile[]; lines: AnalyzedLineResult[] } | null {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const tryParse = (candidate: string) => {
      try {
        const parsed = JSON.parse(candidate) as {
          characters?: Array<{ name?: string; voice?: string }>;
          lines?: Array<{
            id?: string;
            speaker?: string;
            voice?: string;
            speakingStyle?: string;
          }>;
        };
        if (!Array.isArray(parsed?.lines)) return null;
        const validVoices = new Set(['alloy', 'nova', 'onyx', 'echo', 'shimmer', 'fable']);
        const characters: CharacterProfile[] = (parsed.characters || [])
          .filter((c) => c && typeof c.name === 'string' && c.name.trim().length > 0)
          .map((c) => ({
            name: c.name!.trim(),
            voice: validVoices.has(String(c.voice || '').toLowerCase())
              ? String(c.voice).toLowerCase()
              : 'nova'
          }));
        const lines: AnalyzedLineResult[] = parsed.lines
          .filter((l) => l && typeof l.id === 'string')
          .map((l) => ({
            id: l.id!,
            speaker: (l.speaker || 'Konuşmacı 1').trim(),
            voice: validVoices.has(String(l.voice || '').toLowerCase())
              ? String(l.voice).toLowerCase()
              : 'nova',
            speakingStyle: (l.speakingStyle || 'Speak naturally').trim()
          }));
        return { characters, lines };
      } catch {
        return null;
      }
    };

    const direct = tryParse(cleaned);
    if (direct) return direct;

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1');
      const repaired = tryParse(sliced);
      if (repaired) return repaired;
    }

    return null;
  }

  async analyzeCharactersBatch(
    items: CharacterAnalysisItem[],
    knownCharacters: CharacterProfile[],
    signal?: AbortSignal
  ): Promise<{ characters: CharacterProfile[]; lines: AnalyzedLineResult[] }> {
    if (items.length === 0) return { characters: knownCharacters, lines: [] };

    const cfg = this.getTranslationConfig();
    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0.25,
      messages: [
        {
          role: 'system',
          content:
            `You are an expert dubbing casting director and voice director. ` +
            `Given sequential subtitle lines (and any already-identified characters), infer WHO is speaking each line based on dialogue turns, names, pronouns, and context. ` +
            `Assign each distinct character a consistent name (e.g. actual character name if mentioned, or "Erkek 1", "Kadın 1", "Anlatıcı") and pick the best matching voice profile from ONLY these 6 IDs: ` +
            `"nova" (natural female), "shimmer" (energetic/young female), "onyx" (deep/authoritative male), "echo" (warm/standard male), "alloy" (neutral/calm), "fable" (narrator/expressive). ` +
            `Reuse the exact same speaker name and voice for recurring characters from knownCharacters. ` +
            `Also write a concise English TTS delivery instruction ("speakingStyle", 2-6 words, e.g. "Speak calmly and warmly", "Speak urgently and tensely", "Whisper nervously", "Speak angrily with intensity", "Speak sarcastically") describing HOW that line should be acted. ` +
            `Return ONLY raw valid JSON (no markdown fences) in this exact shape: ` +
            `{"characters":[{"name":"...","voice":"onyx"}],"lines":[{"id":"...","speaker":"...","voice":"onyx","speakingStyle":"..."}]}.`
        },
        {
          role: 'user',
          content: JSON.stringify({
            knownCharacters,
            lines: items.map((i) => ({ id: i.id, start: i.start, end: i.end, text: i.text }))
          })
        }
      ]
    };

    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    }

    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = cfg.provider === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} karakter analizi hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('Karakter analizi yanıtı boş döndü.');
    }

    const parsed = this.parseAnalysisJson(rawContent);
    if (parsed) {
      return parsed;
    }

    if (items.length > 1) {
      const mid = Math.ceil(items.length / 2);
      const left = await this.analyzeCharactersBatch(items.slice(0, mid), knownCharacters, signal);
      const mergedKnown = [...knownCharacters];
      for (const c of left.characters) {
        if (!mergedKnown.some((k) => k.name.toLowerCase() === c.name.toLowerCase())) {
          mergedKnown.push(c);
        }
      }
      const right = await this.analyzeCharactersBatch(items.slice(mid), mergedKnown, signal);
      return {
        characters: [...mergedKnown, ...right.characters],
        lines: [...left.lines, ...right.lines]
      };
    }

    return {
      characters: knownCharacters,
      lines: [
        {
          id: items[0].id,
          speaker: knownCharacters[0]?.name || 'Konuşmacı 1',
          voice: knownCharacters[0]?.voice || 'nova',
          speakingStyle: 'Speak naturally'
        }
      ]
    };
  }

  async synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string
  ): Promise<void> {
    const ttsProvider: AiProvider =
      ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    const openAiVoices = new Set(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);

    const isOpenRouter = ttsProvider === 'openrouter';
    const endpoint = isOpenRouter
      ? 'https://openrouter.ai/api/v1/audio/speech'
      : 'https://api.openai.com/v1/audio/speech';
    const apiKey = isOpenRouter
      ? this.validateAsciiKey(
          ConfigService.get('openRouterToken'),
          'OpenRouter API anahtarı',
          'sk-or-v1-...'
        )
      : this.getOpenAiApiKey();
    const model = isOpenRouter
      ? (ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15').trim()
      : 'tts-1';

    const isGeminiModel = isOpenRouter && model.toLowerCase().includes('gemini');
    let resolvedVoice: string;
    if (!isOpenRouter) {
      resolvedVoice = openAiVoices.has(voice) ? voice : 'nova';
    } else {
      const configuredVoice = (ConfigService.get('openRouterTtsVoice') || '').trim();
      const isOpenAiModelOnOr = model.toLowerCase().startsWith('openai/');
      const segVoice = (voice || '').trim();

      if (isGeminiModel) {
        // Map studio voice slots to distinct Gemini male/female voices so characters sound different
        if (segVoice && GEMINI_VOICE_MAP[segVoice.toLowerCase()]) {
          resolvedVoice = GEMINI_VOICE_MAP[segVoice.toLowerCase()];
        } else if (segVoice && !openAiVoices.has(segVoice.toLowerCase())) {
          resolvedVoice = segVoice;
        } else {
          resolvedVoice = configuredVoice || 'Zephyr';
        }
      } else if (isOpenAiModelOnOr) {
        resolvedVoice = (segVoice && openAiVoices.has(segVoice) ? segVoice : configuredVoice) || 'nova';
      } else {
        if (segVoice && !openAiVoices.has(segVoice)) {
          resolvedVoice = segVoice;
        } else if (configuredVoice) {
          resolvedVoice = configuredVoice;
        } else {
          throw new Error(
            `"${model}" modeli OpenAI ses adlarını (${segVoice || 'nova'}) kabul etmiyor. Lütfen Ayarlar > OpenRouter TTS Voice ID alanına bu model için geçerli bir ses/reference ID girin.`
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

    const payload: Record<string, unknown> = {
      model,
      voice: resolvedVoice,
      input: text,
      response_format: responseFormat
    };
    if (combinedInstructions) {
      payload['instructions'] = combinedInstructions;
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
      if (response.status === 429) {
        throw new RateLimitError(
          `${label} hız sınırı (429): ${errText.slice(0, 180)}`,
          this.parseRetryAfterMs(response, errText)
        );
      }
      throw new Error(`${label} hatası (${response.status}): ${errText.slice(0, 220)}`);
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
  }
}
