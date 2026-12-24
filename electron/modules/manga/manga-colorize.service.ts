import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../../services/config.service';
import { usageLedger } from '../../services/usage-ledger.service';
import { fileToDataUrl, prepareImageForApi, requireMangaPageImage, resolveEffectiveBase } from './manga-io.service';
import type { MangaIoService } from './manga-io.service';
import type { MangaVlmService } from './manga-vlm.service';
import { execFilePromise } from './manga.types';
import type {
  MangaColorizeRequest,
  MangaColorizeResult,
  MangaLocalCheckResult,
  MangaProgressEvent,
  MangaRagDebugTrace,
  OpenRouterCreditsSummary
} from './manga.types';

export class MangaColorizeService {
  private activeAbortController: AbortController | null = null;

  constructor(
    private readonly io: MangaIoService,
    private readonly vlm: MangaVlmService,
    private readonly emitProgress: (event: MangaProgressEvent) => void
  ) {}

  public async colorizePage(req: MangaColorizeRequest): Promise<MangaColorizeResult> {
    requireMangaPageImage(req.sourcePath);
    if (req.baseMode && req.baseMode !== 'original' && req.baseVersionPath) {
      requireMangaPageImage(req.baseVersionPath);
    }
    if (this.activeAbortController) throw new Error('Bir sayfa zaten işleniyor. Tamamlanmasını bekleyin.');
    const controller = new AbortController();
    this.activeAbortController = controller;
    try {
      return await this.runColorizePage(req, controller.signal);
    } finally {
      this.activeAbortController = null;
    }
  }

  private async runColorizePage(req: MangaColorizeRequest, signal: AbortSignal): Promise<MangaColorizeResult> {
    const apiKey = req.provider === 'openrouter'
      ? this.validateAsciiKey(ConfigService.get('openRouterToken'), 'OpenRouter API anahtarı', 'sk-or-v1-...')
      : req.provider === 'openai'
        ? this.validateAsciiKey(ConfigService.get('gptToken'), 'OpenAI API anahtarı', 'sk-...')
        : '';

    const pendingContext = this.vlm.prepareSeriesContext(req, signal);
    const context = pendingContext ? await pendingContext : undefined;
    signal.throwIfAborted();
    const effectiveReq = context?.effectiveReq ?? req;
    const detectedScene = context?.detectedScene;

    const outputDir = this.io.getChapterColorizedDir(effectiveReq.chapterId);
    const safePageId = effectiveReq.pageId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'page';
    const outputPath = path.join(outputDir, `${safePageId}_${Date.now()}.png`);
    const prompt = this.vlm.buildColorizationPrompt(effectiveReq);

    const maxCharRefLimit = effectiveReq.provider === 'openai' ? 2 : 3;
    const sentCharacterRefs = (effectiveReq.characters || [])
      .slice(0, 6)
      .map((c, idx) => ({
        name: c.name,
        hairColor: c.hairColor,
        eyeColor: c.eyeColor,
        outfitColor: c.outfitColor,
        referenceImagePath:
          idx < maxCharRefLimit && c.referenceImagePath && fs.existsSync(c.referenceImagePath)
            ? c.referenceImagePath
            : undefined
      }));
    const sentSceneRefs = (effectiveReq.seriesSceneRefPaths || [])
      .filter((r) => r.path && fs.existsSync(r.path))
      .slice(0, 1);

    const ragTrace: MangaRagDebugTrace = {
      pageId: effectiveReq.pageId,
      timestamp: Date.now(),
      seriesName: context?.seriesName,
      vlmModel: context?.vlmModel,
      vlmError: context?.vlmError,
      detectedScene: detectedScene
        ? {
            characters: detectedScene.characters || [],
            relationClues: detectedScene.relationClues || [],
            location: detectedScene.location || '',
            visualKeywords: detectedScene.visualKeywords || [],
            summary: detectedScene.summary || ''
          }
        : null,
      wikiGraphHops: context?.wikiGraphHops ?? [],
      sentCharacterRefs,
      sentSceneRefs,
      matchedLocations: context?.matchedLocations ?? [],
      ragPassages: context ? context.ragPassages : [],
      finalPrompt: prompt
    };

    this.emitProgress({
      pageId: effectiveReq.pageId,
      stage: 'preparing',
      label: 'Sayfa hazırlanıyor...',
      progress: 12,
      ragTrace
    });

    let result: MangaColorizeResult;
    if (effectiveReq.provider === 'openrouter') {
      result = await this.colorizeViaOpenRouter(effectiveReq, prompt, outputPath, signal, apiKey);
    } else if (effectiveReq.provider === 'openai') {
      result = await this.colorizeViaOpenAI(effectiveReq, prompt, outputPath, signal, apiKey);
    } else {
      result = await this.colorizeViaLocal(effectiveReq, prompt, outputPath, signal);
    }
    signal.throwIfAborted();
    usageLedger.record({
      area: 'manga',
      op: 'manga-colorize',
      projectId: effectiveReq.chapterId,
      projectName: context?.seriesName || effectiveReq.chapterId,
      provider: result.providerUsed,
      model: result.modelUsed,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      totalTokens: result.usage.totalTokens,
      units: 1,
      unitLabel: 'sayfa',
      costUsd: result.usage.costUsd,
      isEstimated: Boolean(result.usage.isEstimated)
    });
    return { ...result, ragTrace };
  }

  public cancelColorize(): boolean {
    if (!this.activeAbortController) return false;
    this.activeAbortController.abort();
    return true;
  }

  public async checkLocalBackend(
    endpoint?: string,
    scriptPath?: string
  ): Promise<MangaLocalCheckResult> {
    const cleanScript = (scriptPath || '').trim();
    if (cleanScript) {
      if (!fs.existsSync(cleanScript)) {
        return {
          ok: false,
          mode: 'python',
          message: `Script dosyası bulunamadı: ${cleanScript}`
        };
      }
      try {
        const { stdout } = await execFilePromise('python', ['--version'], { timeout: 5000 });
        return {
          ok: true,
          mode: 'python',
          message: `Python hazır (${stdout.trim()}) ve script mevcut.`
        };
      } catch {
        return {
          ok: false,
          mode: 'python',
          message: 'Python komutu PATH içinde bulunamadı.'
        };
      }
    }

    const cleanUrl = (endpoint || 'http://127.0.0.1:7860').trim().replace(/\/+$/, '');
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(cleanUrl, { method: 'GET', signal: controller.signal });
      clearTimeout(timer);
      return {
        ok: true,
        mode: 'http',
        message: `Lokal sunucu erişilebilir (HTTP ${res.status}): ${cleanUrl}`
      };
    } catch {
      return {
        ok: false,
        mode: 'none',
        message: `Lokal sunucuya ulaşılamadı (${cleanUrl}). Lokal manga renklendirme API'nizi başlatın veya bir Python scripti seçin.`
      };
    }
  }

  public async getOpenRouterCredits(): Promise<OpenRouterCreditsSummary> {
    const rawKey = (ConfigService.get('openRouterToken') || '').trim();
    if (!rawKey) {
      return {
        ok: false,
        totalCredits: 0,
        totalUsage: 0,
        remainingCredits: 0,
        keyLimit: null,
        keyLimitRemaining: null,
        keyUsageDaily: 0,
        keyUsageMonthly: 0,
        error: 'OpenRouter API anahtarı tanımlı değil.'
      };
    }

    const headers = {
      Authorization: `Bearer ${rawKey}`,
      'HTTP-Referer': 'https://dubai.local',
      'X-Title': 'DubAI Manga Studio'
    };

    try {
      const [creditsRes, keyRes] = await Promise.all([
        fetch('https://openrouter.ai/api/v1/credits', { headers }).catch(() => null),
        fetch('https://openrouter.ai/api/v1/key', { headers }).catch(() => null)
      ]);

      let totalCredits = 0;
      let totalUsage = 0;
      let hasCreditsData = false;

      if (creditsRes && creditsRes.ok) {
        const cJson = (await creditsRes.json()) as {
          data?: { total_credits?: number; total_usage?: number };
        };
        totalCredits = Number(cJson?.data?.total_credits || 0);
        totalUsage = Number(cJson?.data?.total_usage || 0);
        hasCreditsData = true;
      }

      let keyLimit: number | null = null;
      let keyLimitRemaining: number | null = null;
      let keyUsageDaily = 0;
      let keyUsageMonthly = 0;
      let hasKeyData = false;

      if (keyRes && keyRes.ok) {
        const kJson = (await keyRes.json()) as {
          data?: {
            limit?: number | null;
            limit_remaining?: number | null;
            usage_daily?: number;
            usage_monthly?: number;
          };
        };
        keyLimit = typeof kJson?.data?.limit === 'number' ? kJson.data.limit : null;
        keyLimitRemaining =
          typeof kJson?.data?.limit_remaining === 'number' ? kJson.data.limit_remaining : null;
        keyUsageDaily = Number(kJson?.data?.usage_daily || 0);
        keyUsageMonthly = Number(kJson?.data?.usage_monthly || 0);
        hasKeyData = true;
      }

      if (!hasCreditsData && !hasKeyData) {
        return {
          ok: false,
          totalCredits: 0,
          totalUsage: 0,
          remainingCredits: 0,
          keyLimit: null,
          keyLimitRemaining: null,
          keyUsageDaily: 0,
          keyUsageMonthly: 0,
          error: 'OpenRouter kredi bilgisi alınamadı.'
        };
      }

      return {
        ok: true,
        totalCredits,
        totalUsage,
        remainingCredits: Math.max(0, totalCredits - totalUsage),
        keyLimit,
        keyLimitRemaining,
        keyUsageDaily,
        keyUsageMonthly
      };
    } catch (err) {
      return {
        ok: false,
        totalCredits: 0,
        totalUsage: 0,
        remainingCredits: 0,
        keyLimit: null,
        keyLimitRemaining: null,
        keyUsageDaily: 0,
        keyUsageMonthly: 0,
        error: err instanceof Error ? err.message : 'Bakiye sorgulanamadı.'
      };
    }
  }

  private validateAsciiKey(rawKey: string | undefined, label: string, prefixHint: string): string {
    const key = (rawKey || '').trim();
    if (!key) {
      throw new Error(`${label} tanımlı değil. Lütfen Ayarlar sayfasından anahtarınızı kaydedin.`);
    }
    if (!/^[\x21-\x7E]+$/.test(key)) {
      throw new Error(
        `Kayıtlı ${label} geçersiz karakter içeriyor. Lütfen Ayarlar sayfasından geçerli "${prefixHint}" anahtarını yeniden kaydedin.`
      );
    }
    return key;
  }

  private async colorizeViaOpenRouter(
    req: MangaColorizeRequest,
    prompt: string,
    outputPath: string,
    signal: AbortSignal,
    apiKey: string
  ): Promise<MangaColorizeResult> {
    const rawModel = (
      req.openRouterModel ||
      ConfigService.get('mangaOpenRouterModel') ||
      'google/gemini-3.1-flash-lite-image'
    ).trim();
    const model =
      rawModel === 'google/gemini-2.5-flash-image-preview'
        ? 'google/gemini-3.1-flash-lite-image'
        : rawModel;

    const maxEdge = req.inputMaxEdge;
    const swatchMaxEdge = maxEdge ? Math.min(maxEdge, 512) : 512;
    const base = resolveEffectiveBase(req);
    const primaryDataUrl = fileToDataUrl(base.primaryPath, maxEdge);

    // Collect reference images in priority order and record explicit 1-based roles
    // so the image model never confuses color swatches with the target manga page.
    const inputReferences: Array<{ type: 'image_url'; image_url: { url: string } }> = [
      { type: 'image_url', image_url: { url: primaryDataUrl } }
    ];
    const imageRoles: string[] = [
      base.mode === 'original'
        ? 'Image #1: TARGET B&W MANGA PAGE TO COLORIZE IN PLACE (STRICT anchor for exact ink lines, hairstyles, faces, outfits, panel borders, and gutters).'
        : 'Image #1: PRIMARY COLORIZED BASE OF THIS EXACT PAGE (preserve existing palette and layout; apply only requested fixes).'
    ];

    const hybridOriginalDataUrl = base.hybridOriginalPath
      ? fileToDataUrl(base.hybridOriginalPath, maxEdge)
      : null;
    if (hybridOriginalDataUrl) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: hybridOriginalDataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: ORIGINAL B&W INK SCAN OF THIS EXACT PAGE (STRICT structural anchor for crisp line art, hairstyles, panel borders, and text).`
      );
    }

    // Optional extra past versions attached as secondary references
    const extraVersionRefs = (req.extraVersionRefPaths || [])
      .filter((r) => r.path && fs.existsSync(r.path))
      .slice(0, 2)
      .map((r) => ({
        label: r.label,
        dataUrl: fileToDataUrl(r.path, maxEdge)
      }));
    for (const ref of extraVersionRefs) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: ref.dataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: Earlier colorized version (${ref.label}) of this same page (secondary color reference only).`
      );
    }

    // Legacy fallback if caller used currentColorizedRefPath in original mode
    const legacyFixRefDataUrl =
      base.mode === 'original' &&
      extraVersionRefs.length === 0 &&
      !!req.currentColorizedRefPath &&
      fs.existsSync(req.currentColorizedRefPath)
        ? fileToDataUrl(req.currentColorizedRefPath, maxEdge)
        : null;
    if (legacyFixRefDataUrl) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: legacyFixRefDataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: Previous colorized attempt of this page (keep good colors consistent; preserve Image #1 ink lines).`
      );
    }

    // Downscale character & scene swatches to 512px so they act purely as color palettes
    // and never overpower the target page's geometry or hairstyle.
    const charRefs = (req.characters || [])
      .filter((c) => c.referenceImagePath && fs.existsSync(c.referenceImagePath))
      .slice(0, 3)
      .map((c) => ({
        name: c.name,
        dataUrl: fileToDataUrl(c.referenceImagePath!, swatchMaxEdge)
      }));
    for (const ref of charRefs) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: ref.dataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: COLOR-PALETTE-ONLY SWATCH for ${ref.name} (extract ONLY hair/eye/skin/outfit color hues — DO NOT copy hairstyle, hair length, age, outfit design, or pose).`
      );
    }

    const sceneRefs = (req.seriesSceneRefPaths || [])
      .filter((r) => r.path && fs.existsSync(r.path))
      .slice(0, 1);
    for (const ref of sceneRefs) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: fileToDataUrl(ref.path, swatchMaxEdge) }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: COLOR-PALETTE-ONLY ATMOSPHERE SWATCH (${ref.label}) (extract ONLY lighting mood & color palette — DO NOT alter target page layout or backgrounds).`
      );
    }

    const previousColorizedDataUrl =
      req.previousColorizedPath && fs.existsSync(req.previousColorizedPath)
        ? fileToDataUrl(req.previousColorizedPath, swatchMaxEdge)
        : null;
    if (previousColorizedDataUrl) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: previousColorizedDataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: PREVIOUS COLORIZED PAGE OF THIS CHAPTER (match lighting, atmosphere, and recurring character/outfit colors across pages — DO NOT copy its panels or layout).`
      );
    }

    const customPromptRefDataUrl =
      req.customPromptRefPath && fs.existsSync(req.customPromptRefPath)
        ? fileToDataUrl(req.customPromptRefPath, maxEdge)
        : null;
    if (customPromptRefDataUrl) {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: customPromptRefDataUrl }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: USER-ATTACHED CUSTOM REFERENCE IMAGE (follow user note instructions).`
      );
    }

    const effectivePrompt =
      imageRoles.length > 1
        ? `${prompt}\n\n[ATTACHED IMAGE ROLES — FOLLOW STRICTLY]\n${imageRoles.join('\n')}`
        : prompt;

    this.emitProgress({
      pageId: req.pageId,
      stage: 'generating',
      label: `OpenRouter (${model}) ile renklendiriliyor...`,
      progress: 40
    });

    const commonHeaders = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://dubai.local',
      'X-Title': 'DubAI Manga Studio'
    };

    try {
      // 1. Primary: OpenRouter Unified Images API (/api/v1/images)
      const imagesResponse = await fetch('https://openrouter.ai/api/v1/images', {
        method: 'POST',
        signal,
        headers: commonHeaders,
        body: JSON.stringify({
          model,
          prompt: effectivePrompt,
          input_references: inputReferences
        })
      });

      if (imagesResponse.ok) {
        this.emitProgress({
          pageId: req.pageId,
          stage: 'saving',
          label: 'Renklendirilmiş sayfa kaydediliyor...',
          progress: 85
        });

        const imgData = (await imagesResponse.json()) as {
          data?: Array<{ b64_json?: string; url?: string; media_type?: string }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
            cost?: number;
          };
        };
        const first = imgData?.data?.[0];
        const finalOutputPath = this.resolveOutputExt(outputPath, first?.media_type);

        if (first?.b64_json) {
          fs.writeFileSync(finalOutputPath, Buffer.from(first.b64_json, 'base64'));
        } else if (first?.url) {
          await this.saveImageFromDataOrUrl(first.url, finalOutputPath, signal);
        } else {
          throw new Error(`Model (${model}) boş görsel yanıtı döndürdü.`);
        }

        const promptTokens = Number(imgData?.usage?.prompt_tokens || 0);
        const completionTokens = Number(imgData?.usage?.completion_tokens || 0);
        const totalTokens = Number(imgData?.usage?.total_tokens || promptTokens + completionTokens);
        const costUsd = Number(imgData?.usage?.cost || 0);

        this.emitProgress({
          pageId: req.pageId,
          stage: 'done',
          label: 'Tamamlandı',
          progress: 100
        });

        return {
          outputPath: finalOutputPath,
          providerUsed: 'openrouter',
          modelUsed: model,
          usage: {
            promptTokens,
            completionTokens,
            totalTokens,
            costUsd,
            isEstimated: false
          }
        };
      }

      const imagesErrText = await imagesResponse.text().catch(() => '');

      // If /api/v1/images rejected with 400/404 because this model only works on chat/completions, fall back!
      const shouldFallbackToChat =
        imagesResponse.status === 404 ||
        (imagesResponse.status === 400 && /chat\/completions|not an image/i.test(imagesErrText));

      if (!shouldFallbackToChat) {
        throw new Error(`OpenRouter hatası (${imagesResponse.status}): ${imagesErrText.slice(0, 320)}`);
      }

      // 2. Fallback: OpenRouter Chat Completions API (/api/v1/chat/completions)
      const contentParts: Array<Record<string, unknown>> = [
        { type: 'text', text: effectivePrompt },
        { type: 'image_url', image_url: { url: primaryDataUrl } }
      ];
      if (hybridOriginalDataUrl) {
        contentParts.push({
          type: 'text',
          text: 'Original black-and-white manga scan (strict line art, face, and text anchor):'
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: hybridOriginalDataUrl }
        });
      }
      for (const ref of extraVersionRefs) {
        contentParts.push({
          type: 'text',
          text: `Additional past colorized version reference (${ref.label}):`
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: ref.dataUrl }
        });
      }
      if (legacyFixRefDataUrl) {
        contentParts.push({
          type: 'text',
          text: 'Current colorized attempt of this page (keep good areas, fix the marked error locations):'
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: legacyFixRefDataUrl }
        });
      }
      for (const ref of charRefs) {
        contentParts.push({
          type: 'text',
          text: `Character color reference image for ${ref.name}:`
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: ref.dataUrl }
        });
      }
      if (previousColorizedDataUrl) {
        contentParts.push({
          type: 'text',
          text: 'Previous colorized page reference for consistent palette and lighting:'
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: previousColorizedDataUrl }
        });
      }
      if (customPromptRefDataUrl) {
        contentParts.push({
          type: 'text',
          text: 'Additional artist direction reference image (match its lighting, palette, and atmosphere):'
        });
        contentParts.push({
          type: 'image_url',
          image_url: { url: customPromptRefDataUrl }
        });
      }

      const chatResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: commonHeaders,
        body: JSON.stringify({
          model,
          modalities: ['image', 'text'],
          messages: [{ role: 'user', content: contentParts }]
        })
      });

      if (!chatResponse.ok) {
        const chatErrText = await chatResponse.text().catch(() => '');
        throw new Error(`OpenRouter hatası (${chatResponse.status}): ${chatErrText.slice(0, 320)}`);
      }

      this.emitProgress({
        pageId: req.pageId,
        stage: 'saving',
        label: 'Renklendirilmiş sayfa kaydediliyor...',
        progress: 85
      });

      const data = (await chatResponse.json()) as {
        choices?: Array<{
          message?: {
            content?: unknown;
            images?: Array<{ image_url?: { url?: string }; url?: string }>;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          cost?: number;
        };
      };

      const msg = data?.choices?.[0]?.message;
      const imageUrl = this.extractImageFromOpenRouterMessage(msg);
      if (!imageUrl) {
        throw new Error(
          `Model (${model}) görsel çıktısı döndürmedi. Görüntü düzenleme destekleyen bir model seçin (ör. google/gemini-3.1-flash-lite-image).`
        );
      }

      await this.saveImageFromDataOrUrl(imageUrl, outputPath, signal);

      const promptTokens = Number(data?.usage?.prompt_tokens || 0);
      const completionTokens = Number(data?.usage?.completion_tokens || 0);
      const totalTokens = Number(data?.usage?.total_tokens || promptTokens + completionTokens);
      const costUsd = Number(data?.usage?.cost || 0);

      this.emitProgress({
        pageId: req.pageId,
        stage: 'done',
        label: 'Tamamlandı',
        progress: 100
      });

      return {
        outputPath,
        providerUsed: 'openrouter',
        modelUsed: model,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          costUsd,
          isEstimated: false
        }
      };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('OpenRouter geçersiz bir görsel yanıtı döndürdü. Modeli kontrol edip tekrar deneyin.', { cause: error });
      }
      throw error;
    }
  }

  private resolveOutputExt(basePngPath: string, mediaType?: string): string {
    if (!mediaType) return basePngPath;
    const mt = mediaType.toLowerCase();
    if (mt.includes('jpeg') || mt.includes('jpg')) {
      return basePngPath.replace(/\.png$/i, '.jpg');
    }
    if (mt.includes('webp')) {
      return basePngPath.replace(/\.png$/i, '.webp');
    }
    return basePngPath;
  }

  private extractImageFromOpenRouterMessage(
    msg?: {
      content?: unknown;
      images?: Array<{ image_url?: { url?: string }; url?: string }>;
    }
  ): string | null {
    if (!msg) return null;

    // Standard OpenRouter images array
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      const first = msg.images[0];
      const url = first?.image_url?.url || first?.url;
      if (url) return url;
    }

    // Content array with image_url part
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as { type?: string; image_url?: { url?: string }; url?: string };
        if (p?.image_url?.url) return p.image_url.url;
        if (p?.type === 'image' && p?.url) return p.url;
      }
    }

    // Inline data URL inside string content
    if (typeof msg.content === 'string') {
      const dataMatch = msg.content.match(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/);
      if (dataMatch) return dataMatch[0];
    }

    return null;
  }

  private async colorizeViaOpenAI(
    req: MangaColorizeRequest,
    prompt: string,
    outputPath: string,
    signal: AbortSignal,
    apiKey: string
  ): Promise<MangaColorizeResult> {
    const formData = new FormData();
    formData.append('model', 'gpt-image-1');
    formData.append('prompt', prompt);

    const base = resolveEffectiveBase(req);
    const appendImage = (filePath: string) => {
      const prepared = prepareImageForApi(filePath, req.inputMaxEdge);
      const fileName = prepared.resized
        ? `${path.basename(filePath, path.extname(filePath))}.png`
        : path.basename(filePath);
      formData.append(
        'image[]',
        new Blob([new Uint8Array(prepared.buffer)], { type: prepared.mime }),
        fileName
      );
    };

    appendImage(base.primaryPath);
    if (base.hybridOriginalPath) {
      appendImage(base.hybridOriginalPath);
    }

    const extraVersionRefs = (req.extraVersionRefPaths || [])
      .filter((r) => r.path && fs.existsSync(r.path))
      .slice(0, 2);
    for (const ref of extraVersionRefs) {
      appendImage(ref.path);
    }

    // Optional character reference images
    const charRefs = (req.characters || [])
      .filter((c) => c.referenceImagePath && fs.existsSync(c.referenceImagePath))
      .slice(0, 2);
    for (const ref of charRefs) {
      appendImage(ref.referenceImagePath!);
    }

    const sceneRefs = (req.seriesSceneRefPaths || [])
      .filter((r) => r.path && fs.existsSync(r.path))
      .slice(0, 1);
    for (const ref of sceneRefs) {
      appendImage(ref.path);
    }

    if (req.customPromptRefPath && fs.existsSync(req.customPromptRefPath)) {
      appendImage(req.customPromptRefPath);
    }

    this.emitProgress({
      pageId: req.pageId,
      stage: 'generating',
      label: 'OpenAI (gpt-image-1) ile renklendiriliyor...',
      progress: 40
    });

    try {
      const response = await fetch('https://api.openai.com/v1/images/edits', {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`
        },
        body: formData
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`OpenAI Image Edit hatası (${response.status}): ${errText.slice(0, 300)}`);
      }

      this.emitProgress({
        pageId: req.pageId,
        stage: 'saving',
        label: 'Renklendirilmiş sayfa kaydediliyor...',
        progress: 85
      });

      const data = (await response.json()) as {
        data?: Array<{ b64_json?: string; url?: string }>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
        };
      };
      const first = data?.data?.[0];
      if (first?.b64_json) {
        fs.writeFileSync(outputPath, Buffer.from(first.b64_json, 'base64'));
      } else if (first?.url) {
        await this.saveImageFromDataOrUrl(first.url, outputPath, signal);
      } else {
        throw new Error('OpenAI görüntü yanıtı boş döndü.');
      }

      const promptTokens = Number(data?.usage?.input_tokens || 0);
      const completionTokens = Number(data?.usage?.output_tokens || 0);
      const totalTokens = Number(data?.usage?.total_tokens || promptTokens + completionTokens);
      // Approximate gpt-image-1 cost: $5/1M input + $40/1M output image tokens
      const estimatedCost =
        promptTokens > 0 || completionTokens > 0
          ? (promptTokens * 5 + completionTokens * 40) / 1_000_000
          : 0.04;

      this.emitProgress({
        pageId: req.pageId,
        stage: 'done',
        label: 'Tamamlandı',
        progress: 100
      });

      return {
        outputPath,
        providerUsed: 'openai',
        modelUsed: 'gpt-image-1',
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          costUsd: estimatedCost,
          isEstimated: true
        }
      };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('OpenAI geçersiz bir görsel yanıtı döndürdü. Modeli kontrol edip tekrar deneyin.', { cause: error });
      }
      throw error;
    }
  }

  private async colorizeViaLocal(
    req: MangaColorizeRequest,
    prompt: string,
    outputPath: string,
    signal: AbortSignal
  ): Promise<MangaColorizeResult> {
    const scriptPath = (req.localScriptPath || ConfigService.get('mangaLocalScriptPath') || '').trim();
    if (scriptPath) {
      return this.colorizeViaLocalPythonScript(req, scriptPath, prompt, outputPath, signal);
    }

    const endpoint = (
      req.localEndpoint ||
      ConfigService.get('mangaLocalEndpoint') ||
      'http://127.0.0.1:7860'
    )
      .trim()
      .replace(/\/+$/, '');

    const base = resolveEffectiveBase(req);
    const imgBase64 = prepareImageForApi(base.primaryPath, req.inputMaxEdge).buffer.toString('base64');

    this.emitProgress({
      pageId: req.pageId,
      stage: 'generating',
      label: `Lokal sunucu (${endpoint}) ile renklendiriliyor...`,
      progress: 40
    });

    try {
      // Support both Automatic1111 /sdapi/v1/img2img and custom /colorize endpoints
      const isA1111 = endpoint.includes('sdapi');
      const targetUrl = isA1111 || endpoint.endsWith('/colorize') ? endpoint : `${endpoint}/colorize`;

      const payload = isA1111
        ? {
            init_images: [imgBase64],
            prompt,
            denoising_strength: 0.45,
            steps: 24,
            cfg_scale: 7
          }
        : {
            image: imgBase64,
            prompt,
            style: req.styleName,
            preserve_speech_bubbles: req.preserveSpeechBubbles,
            preserve_line_art: req.preserveLineArt
          };

      const response = await fetch(targetUrl, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`Lokal sunucu hatası (${response.status}): ${errText.slice(0, 260)}`);
      }

      const data = (await response.json()) as {
        image?: string;
        images?: string[];
        output?: string;
      };

      const rawImg = data?.image || data?.images?.[0] || data?.output;
      if (typeof rawImg !== 'string' || !rawImg) {
        throw new Error('Lokal sunucu yanıtında görsel verisi ("image" veya "images[0]") bulunamadı.');
      }

      await this.saveImageFromDataOrUrl(
        rawImg.startsWith('data:') || rawImg.startsWith('http')
          ? rawImg
          : `data:image/png;base64,${rawImg}`,
        outputPath, signal
      );

      this.emitProgress({
        pageId: req.pageId,
        stage: 'done',
        label: 'Tamamlandı',
        progress: 100
      });

      return {
        outputPath,
        providerUsed: 'local',
        modelUsed: targetUrl,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 }
      };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('Lokal sunucu geçersiz bir görsel yanıtı döndürdü. Sunucu ayarlarını kontrol edin.', { cause: error });
      }
      throw error;
    }
  }

  private colorizeViaLocalPythonScript(
    req: MangaColorizeRequest,
    scriptPath: string,
    prompt: string,
    outputPath: string,
    signal: AbortSignal
  ): Promise<MangaColorizeResult> {
    if (!fs.existsSync(scriptPath)) {
      return Promise.reject(new Error(`Lokal Python scripti bulunamadı: ${scriptPath}`));
    }

    this.emitProgress({
      pageId: req.pageId,
      stage: 'generating',
      label: `Lokal Python scripti çalıştırılıyor...`,
      progress: 35
    });

    return new Promise((resolve, reject) => {
      const args = [
        scriptPath,
        '--input',
        req.sourcePath,
        '--output',
        outputPath,
        '--style',
        req.styleName,
        '--prompt',
        prompt
      ];

      const child = spawn('python', args, { windowsHide: true, signal });

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on('error', (err) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        reject(new Error('Python çalıştırılamadı. Ayarlar > Sistem ve Kurulum bölümünden Python kurulumunu kontrol edin.', { cause: err }));
      });

      child.on('close', (code) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        if (code !== 0) {
          reject(
            new Error(
              `Python scripti hata koduyla sonlandı (${code}): ${stderr.slice(-300) || 'Detay yok'}`
            )
          );
          return;
        }
        if (!fs.existsSync(outputPath)) {
          reject(new Error('Python scripti tamamlandı ancak çıktı görseli oluşturulamadı.'));
          return;
        }

        this.emitProgress({
          pageId: req.pageId,
          stage: 'done',
          label: 'Tamamlandı',
          progress: 100
        });

        resolve({
          outputPath,
          providerUsed: 'local',
          modelUsed: path.basename(scriptPath),
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 }
        });
      });
    });
  }

  private async saveImageFromDataOrUrl(imageSource: string, outputPath: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (imageSource.startsWith('data:')) {
      const commaIdx = imageSource.indexOf(',');
      if (commaIdx === -1) {
        throw new Error('Geçersiz base64 görsel verisi.');
      }
      const base64Data = imageSource.slice(commaIdx + 1);
      fs.writeFileSync(outputPath, Buffer.from(base64Data, 'base64'));
      return;
    }

    if (imageSource.startsWith('http://') || imageSource.startsWith('https://')) {
      const res = await fetch(imageSource, { signal });
      if (!res.ok) {
        throw new Error(`Üretilen görsel indirilemedi (HTTP ${res.status}).`);
      }
      const arrayBuf = await res.arrayBuffer();
      signal.throwIfAborted();
      fs.writeFileSync(outputPath, Buffer.from(arrayBuf));
      return;
    }

    // Raw base64 fallback
    fs.writeFileSync(outputPath, Buffer.from(imageSource, 'base64'));
  }
}
