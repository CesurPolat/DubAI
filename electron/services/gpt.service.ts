import * as fs from 'fs';
import { ConfigService } from './config.service';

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
  private getApiKey(): string {
    const key = (ConfigService.get('gptToken') || '').trim();
    if (!key) {
      throw new Error('OpenAI API anahtarı tanımlı değil. Lütfen Ayarlar sayfasından API anahtarınızı kaydedin.');
    }
    if (!/^[\x21-\x7E]+$/.test(key)) {
      throw new Error(
        'Kayıtlı OpenAI API anahtarı geçersiz karakter içeriyor (ASCII dışı veya boşluk). Lütfen Ayarlar sayfasından geçerli "sk-..." anahtarınızı yeniden kaydedin.'
      );
    }
    return key;
  }

  async translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string
  ): Promise<Record<string, string>> {
    if (items.length === 0) return {};

    const apiKey = this.getApiKey();
    const srcName = LANG_NAMES[sourceLang] || sourceLang;
    const dstName = LANG_NAMES[targetLang] || targetLang;

    const payload = items.map((item) => ({
      id: item.id,
      durationSec: Math.max(0.5, Math.round((item.end - item.start) * 10) / 10),
      text: item.text
    }));

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.3,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              `You are an expert audiovisual dubbing translator. Translate subtitle lines from ${srcName} to natural, spoken ${dstName} suitable for voiceover dubbing. ` +
              `Keep each translated line concise enough to fit comfortably within its durationSec. ` +
              `Preserve tone and meaning. Return ONLY valid JSON in the exact format: {"translations":[{"id":"<id>","translatedText":"<text>"}]}.`
          },
          {
            role: 'user',
            content: JSON.stringify({ items: payload })
          }
        ]
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`OpenAI çeviri hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('OpenAI çeviri yanıtı boş döndü.');
    }

    const parsed = JSON.parse(content) as {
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
    const apiKey = this.getApiKey();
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
