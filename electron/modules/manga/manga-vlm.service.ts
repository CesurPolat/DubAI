import * as fs from 'fs';
import { formatUserFacingError } from '../../../shared/error-format';
import { ConfigService } from '../../services/config.service';
import type {
  MangaDetectedSceneHint,
  SeriesBrainService,
  WikiGraphHopTrace
} from '../../services/series-brain.service';
import { estimateLlmCostUsd, usageLedger } from '../../services/usage-ledger.service';
import { fileToDataUrl, resolveEffectiveBase } from './manga-io.service';
import type { MangaColorizeRequest, MangaProgressEvent } from './manga.types';

export class MangaVlmService {
  constructor(
    private readonly emitProgress: (event: MangaProgressEvent) => void,
    private readonly seriesBrainService?: SeriesBrainService
  ) {}

  public prepareSeriesContext(req: MangaColorizeRequest, signal: AbortSignal) {
    if (!req.seriesId || !this.seriesBrainService) return undefined;
    return this.loadSeriesContext(req, req.seriesId, this.seriesBrainService, signal);
  }

  private async loadSeriesContext(
    req: MangaColorizeRequest,
    seriesId: string,
    seriesBrain: SeriesBrainService,
    signal: AbortSignal
  ) {
    let effectiveReq: MangaColorizeRequest = req;
    let seriesName: string | undefined;
    let matchedLocations: Array<{ name: string; visualAtmosphere: string; paletteNotes?: string }> = [];
    let wikiGraphHops: WikiGraphHopTrace[] = [];
    let ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }> = [];

    this.emitProgress({
      pageId: req.pageId,
      stage: 'preparing',
      label: 'Sayfa sahnesi analiz ediliyor (karakter, mekan & renk ref seçimi)...',
      progress: 6
    });

    const vlmRes = await this.analyzeMangaPageScene(
      req.sourcePath,
      seriesId,
      req.customPrompt,
      signal
    );
    const detectedScene = vlmRes.scene;

    const seriesCtx = await seriesBrain.buildMangaColorizeContext(
      seriesId,
      req.customPrompt || '',
      (req.characters || []).map((c) => c.name),
      req.volumeTag,
      detectedScene,
      signal
    );
    if (seriesCtx) {
      seriesName = seriesCtx.seriesName;
      matchedLocations = seriesCtx.locations.map((l) => ({
        name: l.name,
        visualAtmosphere: l.visualAtmosphere,
        paletteNotes: l.paletteNotes
      }));
      wikiGraphHops = seriesCtx.wikiGraphHops || [];
      ragPassages = seriesCtx.ragPassages;
      const mergedChars = [
        ...(req.characters || []),
        ...seriesCtx.characters.slice(0, 6)
      ];
      effectiveReq = {
        ...req,
        characters: mergedChars,
        seriesContextPrompt: seriesCtx.promptBlock || undefined,
        seriesSceneRefPaths: seriesCtx.sceneRefImages.slice(0, 1)
      };

      const detectedNames = (detectedScene?.characters || []).slice(0, 3).join(', ');
      const refCount =
        mergedChars.filter((c) => c.referenceImagePath).slice(0, 3).length +
        seriesCtx.sceneRefImages.slice(0, 1).length;
      const summaryLabel = detectedNames
        ? `Sahne: ${detectedNames}${detectedScene?.location ? ' @ ' + detectedScene.location : ''} (${refCount} ref görsel + ${seriesCtx.ragPassages.length} RAG pasajı)`
        : `Seri Hafızası hazır (${refCount} ref görsel + ${seriesCtx.ragPassages.length} RAG pasajı)`;
      this.emitProgress({
        pageId: req.pageId,
        stage: 'preparing',
        label: summaryLabel,
        progress: 11
      });
    }

    return {
      effectiveReq,
      detectedScene,
      vlmModel: vlmRes.modelUsed,
      vlmError: vlmRes.error,
      seriesName,
      matchedLocations,
      wikiGraphHops,
      ragPassages
    };
  }

  public buildColorizationPrompt(req: MangaColorizeRequest): string {
    const base = resolveEffectiveBase(req);
    const parts: string[] = [];

    if (base.mode === 'active-version') {
      parts.push(
        'DIRECT REVISION MODE: Image #1 is an ALREADY COLORIZED manga page. Edit this colorized image directly — preserve all existing colors, lighting, shading, backgrounds, and unaffected regions identically, and apply ONLY the requested fixes and directions below.'
      );
    } else if (base.mode === 'hybrid') {
      parts.push(
        'HYBRID REVISION MODE: Image #1 is the existing colorized version of this manga page (PRIMARY color, lighting, shading, and palette base). Image #2 is the original black-and-white ink scan (STRICT anchor for crisp line art, character faces, panel borders, and legible dialogue text). Keep Image #1 colors and atmosphere everywhere except the requested fixes below, while preserving Image #2 ink sharpness and text clarity.'
      );
    } else {
      parts.push('Colorize this black-and-white manga page into a full-color manga page.');
    }

    if (req.stylePrompt?.trim()) {
      parts.push(`Art style: ${req.styleName}. ${req.stylePrompt.trim()}`);
    }

    if (req.preserveLineArt) {
      parts.push(
        'STRICT GEOMETRY & HAIRSTYLE LOCK: Preserve 100% of the original black ink line art, character hairstyles (exact hair length, bangs, strands, parting), facial expressions, body proportions, clothing folds/cuts, panel borders, white gutters, and composition from the target manga page. NEVER redraw, restyle, lengthen, shorten, or replace any character hairstyle or outfit shape—even if a reference image or note shows the character at a different age or with a different hairstyle.'
      );
    }

    parts.push(
      'INTRA-PAGE PANEL CONSISTENCY: Keep hair hue, eye hue, skin tone, and clothing colors 100% identical for the same character across EVERY panel on this page. Keep lighting temperature and background palette consistent across panels in the same scene, and keep all panel borders and white gutters clean and razor-sharp.'
    );

    if (req.preserveSpeechBubbles) {
      parts.push(
        'Keep all speech bubbles clean white and keep all original dialogue text and sound effects sharp, legible, and unaltered.'
      );
    }

    const activeChars = (req.characters || []).filter((c) => c.name.trim());
    if (activeChars.length > 0) {
      const charLines = activeChars.map((c) => {
        const details: string[] = [];
        if (c.hairColor) details.push(`hair: ${c.hairColor}`);
        if (c.eyeColor) details.push(`eyes: ${c.eyeColor}`);
        if (c.outfitColor) details.push(`outfit: ${c.outfitColor}`);
        if (c.skinTone) details.push(`skin: ${c.skinTone}`);
        if (c.notes) details.push(c.notes);
        return `- ${c.name}: ${details.join(', ') || 'consistent signature colors'}`;
      });
      parts.push(
        `Character color palette guide (EXTRACT COLORS ONLY — apply these pigments to the exact hairstyles and outfits already drawn on the target page; NEVER alter drawn hairstyle or clothing shape):\n${charLines.join('\n')}`
      );
    }

    if (req.previousColorizedPath && fs.existsSync(req.previousColorizedPath)) {
      parts.push(
        'Use the provided previous colorized page as a lighting, atmosphere, and character color consistency reference.'
      );
    }

    const extraRefs = (req.extraVersionRefPaths || []).filter(
      (r) => r.path && fs.existsSync(r.path)
    );
    if (extraRefs.length > 0) {
      const labels = extraRefs.map((r) => r.label).join(', ');
      parts.push(
        `Additional earlier colorized version(s) of this page (${labels}) are also attached as secondary visual/palette references if helpful for the requested fixes.`
      );
    } else if (
      base.mode === 'original' &&
      req.currentColorizedRefPath &&
      fs.existsSync(req.currentColorizedRefPath)
    ) {
      parts.push(
        'REVISION MODE: An existing colorized attempt of this EXACT page is also provided as a reference image. Keep the good parts of that colorized version (overall palette, lighting, background colors, and already-correct areas) consistent, while strictly preserving the original black-and-white line art, and apply ONLY the requested fixes below.'
      );
    }

    const activePins = (req.revisionPins || []).filter((p) => p.note.trim());
    if (activePins.length > 0) {
      const pinLines = activePins.map(
        (p) =>
          `- Pin #${p.index} at (${Math.round(p.xPct)}% from left, ${Math.round(p.yPct)}% from top — ${p.region}): ${p.note.trim()}`
      );
      parts.push(
        `Targeted region fixes requested by the artist (fix these exact locations accurately, do NOT draw any pin markers or numbers on the output):\n${pinLines.join('\n')}`
      );
    }

    if (req.seriesContextPrompt?.trim()) {
      parts.push(req.seriesContextPrompt.trim());
    }
    if (req.seriesSceneRefPaths && req.seriesSceneRefPaths.length > 0) {
      parts.push(
        `Attached color scene/location reference image(s) for atmosphere and palette matching: ` +
          req.seriesSceneRefPaths.map((r) => r.label).join(', ') +
          `. Match their color palette, lighting, and character colors where applicable.`
      );
    }

    if (req.customPrompt?.trim()) {
      parts.push(`Additional artist direction: ${req.customPrompt.trim()}`);
    }

    if (req.customPromptRefPath && fs.existsSync(req.customPromptRefPath)) {
      parts.push(
        'An artist direction reference image is also provided. Follow its lighting, color palette, mood, and visual atmosphere while strictly keeping the manga page composition.'
      );
    }

    parts.push('Output ONLY the fully colorized manga page image at matching aspect ratio.');
    return parts.join('\n\n');
  }

  /**
   * Fast, lightweight VLM scan of the B&W manga page to identify which canonical series
   * characters, locations, and visual elements appear on this page — so Series Brain can
   * dynamically pick their exact color reference images and targeted Wiki/LN visual lore.
   */
  private async analyzeMangaPageScene(
    sourcePath: string,
    seriesId: string,
    customPrompt: string | undefined,
    signal: AbortSignal
  ): Promise<{ scene: MangaDetectedSceneHint | null; modelUsed?: string; error?: string }> {
    if (!this.seriesBrainService) return { scene: null, error: 'SeriesBrainService yok' };
    const hints = this.seriesBrainService.buildMangaSceneHints(seriesId);
    if (!hints) return { scene: null, error: 'Seri bulunamadı' };

    const provider = ConfigService.get('aiProvider') || 'openai';
    const openRouterKey = (ConfigService.get('openRouterToken') || '').trim();
    const openAiKey = (ConfigService.get('gptToken') || '').trim();

    let endpoint = '';
    let apiKey = '';
    let model = '';
    let extraHeaders: Record<string, string> = {};

    if (provider === 'openrouter' && openRouterKey) {
      endpoint = 'https://openrouter.ai/api/v1/chat/completions';
      apiKey = openRouterKey;
      model = 'openai/gpt-4o-mini';
      extraHeaders = {
        'HTTP-Referer': 'https://dubai.local',
        'X-Title': 'DubAI Manga Scene Analyzer'
      };
    } else if (openAiKey) {
      endpoint = 'https://api.openai.com/v1/chat/completions';
      apiKey = openAiKey;
      model = 'gpt-4o-mini';
    } else if (openRouterKey) {
      endpoint = 'https://openrouter.ai/api/v1/chat/completions';
      apiKey = openRouterKey;
      model = 'openai/gpt-4o-mini';
      extraHeaders = {
        'HTTP-Referer': 'https://dubai.local',
        'X-Title': 'DubAI Manga Scene Analyzer'
      };
    } else {
      return { scene: null, error: 'Sahne analizi için Ayarlar’dan bir OpenAI veya OpenRouter API anahtarı ekleyin.' };
    }

    const castList = hints.castList;
    const locList = hints.locList;

    const pageDataUrl = fileToDataUrl(sourcePath, 896);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...extraHeaders
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 360,
          ...(endpoint.includes('openrouter.ai') ? { usage: { include: true } } : {}),
          messages: [
            {
              role: 'system',
              content:
                `You are a strict, high-precision manga page scene analyzer for the series "${hints.seriesName}". ` +
                `Inspect the B&W manga page carefully: read any visible speech bubbles/dialogue/names AND examine character visual features (hairstyle, twin braids, ponytail, elf/beast ears, eye patch, forehead gem, glasses, robe, hat, age, gender). ` +
                `You are NOT restricted to the known list below: if you recognize ANY character or ANY location/building/village/mansion from "${hints.seriesName}" (even if not in the list), include its canonical English Wiki name! ` +
                `Also, if an unnamed relative/parent/family member appears or is addressed in speech bubbles (e.g. "father", "mother", "parents", "grandfather", "sister"), add that clue to "relationClues" so our Wiki Graph can automatically resolve that character's parents/family and their color reference images! ` +
                `STRICT RULE: ONLY include characters/locations you are genuinely confident about. NEVER guess random names! If unsure, return []. ` +
                `Return ONLY raw valid JSON (no markdown) with this exact schema: ` +
                `{"characters":["Canonical English Name"],"relationClues":["father","mother"],"location":"Canonical English location name or empty string","visualKeywords":["short visual keyword"],"summary":"1 concise Turkish sentence describing what is visually happening on this page"}`
            },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    `Known Series Characters (with visual traits):\n${castList || 'none'}\n\n` +
                    `Known Series Locations: ${locList || 'none'}\n` +
                    (customPrompt?.trim() ? `User Note: ${customPrompt.trim()}\n` : '') +
                    `Analyze this B&W manga page and return JSON only.`
                },
                {
                  type: 'image_url',
                  image_url: { url: pageDataUrl }
                }
              ]
            }
          ]
        })
      });

      if (!res.ok) {
        throw new Error(`Sahne analizi başarısız (HTTP ${res.status}).`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          cost?: number;
          completion_tokens_details?: { reasoning_tokens?: number };
        };
      };
      if (data?.usage) {
        const promptTokens = Number(data.usage.prompt_tokens || 0);
        const completionTokens = Number(data.usage.completion_tokens || 0);
        const reasoningTokens = Number(data.usage.completion_tokens_details?.reasoning_tokens || 0);
        const totalTokens = Number(data.usage.total_tokens || promptTokens + completionTokens);
        let costUsd = Number(data.usage.cost ?? NaN);
        let isEstimated = false;
        if (!Number.isFinite(costUsd) || costUsd < 0) {
          const est = estimateLlmCostUsd(model, promptTokens, completionTokens);
          costUsd = est.costUsd;
          isEstimated = est.isEstimated;
        }
        usageLedger.record({
          area: 'manga',
          op: 'manga-vlm',
          projectName: hints.seriesName,
          provider: endpoint.includes('openrouter.ai') ? 'openrouter' : 'openai',
          model,
          promptTokens,
          completionTokens,
          reasoningTokens,
          totalTokens,
          units: 1,
          unitLabel: 'sayfa',
          costUsd,
          isEstimated
        });
      }
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new SyntaxError('VLM response content is missing');
      const raw = content
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const first = raw.indexOf('{');
      const last = raw.lastIndexOf('}');
      if (first === -1 || last <= first) {
        throw new SyntaxError('VLM response is not a JSON object');
      }
      const parsed = JSON.parse(raw.slice(first, last + 1)) as MangaDetectedSceneHint;
      if (!Array.isArray(parsed.characters) && !Array.isArray(parsed.relationClues) &&
          !Array.isArray(parsed.visualKeywords) && typeof parsed.location !== 'string' &&
          typeof parsed.summary !== 'string') {
        throw new SyntaxError('VLM response has no recognized scene fields');
      }
      return {
        modelUsed: model,
        scene: {
          characters: Array.isArray(parsed.characters)
            ? parsed.characters.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 6)
            : [],
          relationClues: Array.isArray(parsed.relationClues)
            ? parsed.relationClues.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 6)
            : [],
          location: typeof parsed.location === 'string' ? parsed.location.trim() : '',
          visualKeywords: Array.isArray(parsed.visualKeywords)
            ? parsed.visualKeywords.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 8)
            : [],
          summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
        }
      };
    } catch (err) {
      signal.throwIfAborted();
      return {
        scene: null,
        modelUsed: model,
        error: err instanceof SyntaxError
          ? 'Sahne analizi modeli geçersiz bir yanıt verdi. Görseli veya modeli kontrol edip tekrar deneyin.'
          : formatUserFacingError(err, 'Sahne analizi tamamlanamadı.').message
      };
    }
  }
}
