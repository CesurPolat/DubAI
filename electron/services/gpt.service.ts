import * as fs from 'fs';
import { AiProvider, ConfigService } from './config.service';

export interface TranslationInputItem {
  id: string;
  text: string;
  start: number;
  end: number;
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

  async translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string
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
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content:
            `You are an expert audiovisual dubbing translator. Translate subtitle lines from ${srcName} to natural, spoken ${dstName} suitable for voiceover dubbing. ` +
            `Keep each translated line concise enough to fit comfortably within its durationSec. ` +
            `Preserve tone and meaning. Return ONLY raw valid JSON (no markdown fences) in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`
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
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      const label = cfg.provider === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      throw new Error(`${label} çeviri hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('Çeviri yanıtı boş döndü.');
    }

    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const parsed = JSON.parse(cleaned) as {
      translations?: Array<{ id: string; translatedText: string }>;
    };

    const result: Record<string, string> = {};
    for (const row of parsed.translations || []) {
      if (row && typeof row.id === 'string' && typeof row.translatedText === 'string') {
        result[row.id] = row.translatedText.trim();
      }
    }
    return result;
  }

  async synthesizeSpeech(text: string, voice: string, outputPath: string): Promise<void> {
    const apiKey = this.getOpenAiApiKey();
    const safeVoice = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].includes(voice)
      ? voice
      : 'nova';

    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'tts-1',
        voice: safeVoice,
        input: text,
        response_format: 'mp3'
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`OpenAI TTS hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    fs.writeFileSync(outputPath, Buffer.from(arrayBuffer));
  }
}
