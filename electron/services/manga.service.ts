import { app, dialog, ipcMain, nativeImage, shell, WebContents } from 'electron';
import { ChildProcess, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument } from 'pdf-lib';
import { ConfigService, MangaProvider } from './config.service';
import type {
  MangaDetectedSceneHint,
  SeriesBrainService,
  WikiGraphHopTrace
} from './series-brain.service';
import { estimateLlmCostUsd, usageLedger } from './usage-ledger.service';

const execFilePromise = promisify(execFile);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
};

export interface SelectedMangaImage {
  path: string;
  name: string;
  size: number;
  ext: string;
}

export interface MangaCharacterPromptRef {
  name: string;
  hairColor?: string;
  eyeColor?: string;
  outfitColor?: string;
  skinTone?: string;
  notes?: string;
  referenceImagePath?: string;
}

export interface MangaRevisionPinRef {
  index: number;
  xPct: number;
  yPct: number;
  region: string;
  note: string;
}

export interface MangaColorizeRequest {
  chapterId: string;
  pageId: string;
  sourcePath: string;
  provider: MangaProvider;
  openRouterModel?: string;
  localEndpoint?: string;
  localScriptPath?: string;
  styleName: string;
  stylePrompt: string;
  customPrompt?: string;
  customPromptRefPath?: string;
  preserveSpeechBubbles: boolean;
  preserveLineArt: boolean;
  characters?: MangaCharacterPromptRef[];
  previousColorizedPath?: string;
  currentColorizedRefPath?: string;
  baseMode?: 'original' | 'active-version' | 'hybrid';
  baseVersionPath?: string;
  extraVersionRefPaths?: Array<{ label: string; path: string }>;
  revisionPins?: MangaRevisionPinRef[];
  inputMaxEdge?: number;
  seriesId?: string;
  volumeTag?: string;
  seriesContextPrompt?: string;
  seriesSceneRefPaths?: Array<{ label: string; path: string }>;
}

export interface MangaUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  isEstimated?: boolean;
}

export interface OpenRouterCreditsSummary {
  ok: boolean;
  totalCredits: number;
  totalUsage: number;
  remainingCredits: number;
  keyLimit: number | null;
  keyLimitRemaining: number | null;
  keyUsageDaily: number;
  keyUsageMonthly: number;
  error?: string;
}

export interface MangaRagDebugTrace {
  pageId: string;
  timestamp: number;
  seriesName?: string;
  vlmModel?: string;
  vlmError?: string;
  detectedScene?: {
    characters: string[];
    relationClues?: string[];
    location: string;
    visualKeywords: string[];
    summary: string;
  } | null;
  wikiGraphHops?: WikiGraphHopTrace[];
  sentCharacterRefs: Array<{
    name: string;
    hairColor?: string;
    eyeColor?: string;
    outfitColor?: string;
    referenceImagePath?: string;
  }>;
  sentSceneRefs: Array<{ label: string; path: string }>;
  matchedLocations: Array<{
    name: string;
    visualAtmosphere: string;
    paletteNotes?: string;
  }>;
  ragPassages: Array<{
    docTitle: string;
    volumeTag?: string;
    text: string;
  }>;
  finalPrompt: string;
}

export interface MangaColorizeResult {
  outputPath: string;
  providerUsed: MangaProvider;
  modelUsed: string;
  usage: MangaUsageMetrics;
  ragTrace?: MangaRagDebugTrace;
}

export interface MangaExportPageItem {
  fileName: string;
  sourcePath: string;
}

export interface MangaLocalCheckResult {
  ok: boolean;
  mode: 'http' | 'python' | 'none';
  message: string;
}

export interface MangaProgressEvent {
  pageId: string;
  stage: string;
  label: string;
  progress: number;
  ragTrace?: MangaRagDebugTrace;
}

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export class MangaService {
  private webContents: WebContents;
  private seriesBrainService?: SeriesBrainService;
  private activeAbortController: AbortController | null = null;
  private activeChildProcess: ChildProcess | null = null;

  constructor(webContents: WebContents, seriesBrainService?: SeriesBrainService) {
    this.webContents = webContents;
    this.seriesBrainService = seriesBrainService;
    this.initListeners();
  }

  private initListeners(): void {
    ipcMain.handle('manga:selectImages', () => this.selectImages());
    ipcMain.handle('manga:selectFolder', () => this.selectFolder());
    ipcMain.handle('manga:selectPdf', () => this.selectPdf());
    ipcMain.handle('manga:saveExtractedPage', (_e, chapterId: string, fileName: string, base64Png: string) =>
      this.saveExtractedPage(chapterId, fileName, base64Png)
    );
    ipcMain.handle('manga:selectReferenceImage', () => this.selectReferenceImage());
    ipcMain.handle('manga:selectLocalScript', () => this.selectLocalScript());
    ipcMain.handle('manga:colorizePage', (_e, req: MangaColorizeRequest) => this.colorizePage(req));
    ipcMain.handle('manga:cancelColorize', () => this.cancelColorize());
    ipcMain.handle('manga:checkLocalBackend', (_e, endpoint?: string, scriptPath?: string) =>
      this.checkLocalBackend(endpoint, scriptPath)
    );
    ipcMain.handle('manga:exportPages', (_e, pages: MangaExportPageItem[], defaultName?: string) =>
      this.exportPages(pages, defaultName)
    );
    ipcMain.handle('manga:exportPdf', (_e, pages: MangaExportPageItem[], defaultName?: string) =>
      this.exportPdf(pages, defaultName)
    );
    ipcMain.handle('manga:saveState', (_e, json: string) => this.saveState(json));
    ipcMain.handle('manga:loadState', () => this.loadState());
    ipcMain.handle('manga:openFolder', (_e, chapterId?: string) => this.openFolder(chapterId));
    ipcMain.handle('manga:getOpenRouterCredits', () => this.getOpenRouterCredits());
  }

  private emitProgress(event: MangaProgressEvent): void {
    try {
      if (!this.webContents.isDestroyed()) {
        this.webContents.send('manga:progress', event);
      }
    } catch {
      // Ignore if window is closing
    }
  }

  private getMangaRootDir(): string {
    const baseDir = ConfigService.get('videosDirectory') || app.getPath('userData');
    const dir = path.join(baseDir, 'DubAI-Manga');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  private getChapterColorizedDir(chapterId: string): string {
    const safeId = chapterId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    const dir = path.join(this.getMangaRootDir(), safeId, 'colorized');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  private getStateFilePath(): string {
    return path.join(app.getPath('userData'), 'manga-workspace.json');
  }

  private toSelectedImage(filePath: string): SelectedMangaImage {
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      size = 0;
    }
    return {
      path: filePath,
      name: path.basename(filePath),
      size,
      ext: path.extname(filePath).replace('.', '').toLowerCase()
    };
  }

  private selectImages(): SelectedMangaImage[] {
    const files = dialog.showOpenDialogSync({
      title: 'Manga Sayfaları veya PDF Seç',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Manga Görselleri ve PDF',
          extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'pdf']
        },
        {
          name: 'Görsel Dosyaları',
          extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp']
        },
        {
          name: 'PDF Dosyaları',
          extensions: ['pdf']
        }
      ]
    });
    if (!files || files.length === 0) return [];
    return files.sort(naturalSort).map((f) => this.toSelectedImage(f));
  }

  private selectPdf(): SelectedMangaImage | null {
    const files = dialog.showOpenDialogSync({
      title: 'Manga PDF Dosyası Seç',
      properties: ['openFile'],
      filters: [{ name: 'PDF Dosyası', extensions: ['pdf'] }]
    });
    if (!files || files.length === 0) return null;
    return this.toSelectedImage(files[0]);
  }

  private saveExtractedPage(
    chapterId: string,
    fileName: string,
    base64Png: string
  ): SelectedMangaImage {
    const safeId = chapterId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    const importDir = path.join(this.getMangaRootDir(), safeId, 'imported');
    if (!fs.existsSync(importDir)) {
      fs.mkdirSync(importDir, { recursive: true });
    }
    const safeName = fileName.replace(/[<>:"/\\|?*]+/g, '_').trim() || `page_${Date.now()}.png`;
    const targetPath = path.join(importDir, safeName.endsWith('.png') ? safeName : `${safeName}.png`);
    const cleanBase64 = base64Png.includes(',') ? base64Png.slice(base64Png.indexOf(',') + 1) : base64Png;
    fs.writeFileSync(targetPath, Buffer.from(cleanBase64, 'base64'));
    return this.toSelectedImage(targetPath);
  }

  private selectFolder(): SelectedMangaImage[] {
    const dirs = dialog.showOpenDialogSync({
      title: 'Manga Bölüm Klasörü Seç',
      properties: ['openDirectory']
    });
    if (!dirs || dirs.length === 0) return [];
    const folderPath = dirs[0];
    try {
      const entries = fs.readdirSync(folderPath, { withFileTypes: true });
      const imageFiles = entries
        .filter((e) => e.isFile() && IMAGE_EXTENSIONS.has(path.extname(e.name).toLowerCase()))
        .map((e) => e.name)
        .sort(naturalSort)
        .map((name) => this.toSelectedImage(path.join(folderPath, name)));
      return imageFiles;
    } catch {
      return [];
    }
  }

  private selectReferenceImage(): SelectedMangaImage | null {
    const files = dialog.showOpenDialogSync({
      title: 'Karakter Referans Görseli Seç',
      properties: ['openFile'],
      filters: [
        {
          name: 'Görsel Dosyaları',
          extensions: ['png', 'jpg', 'jpeg', 'webp']
        }
      ]
    });
    if (!files || files.length === 0) return null;
    return this.toSelectedImage(files[0]);
  }

  private selectLocalScript(): string | null {
    const files = dialog.showOpenDialogSync({
      title: 'Lokal Python Renklendirme Scripti Seç (.py)',
      properties: ['openFile'],
      filters: [{ name: 'Python Script', extensions: ['py'] }]
    });
    return files?.[0] || null;
  }

  public saveState(json: string): boolean {
    try {
      fs.writeFileSync(this.getStateFilePath(), json, 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  public loadState(): string | null {
    try {
      const p = this.getStateFilePath();
      if (!fs.existsSync(p)) return null;
      return fs.readFileSync(p, 'utf-8');
    } catch {
      return null;
    }
  }

  private async openFolder(chapterId?: string): Promise<boolean> {
    const target = chapterId ? this.getChapterColorizedDir(chapterId) : this.getMangaRootDir();
    await shell.openPath(target);
    return true;
  }

  private cancelColorize(): boolean {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    if (this.activeChildProcess) {
      try {
        this.activeChildProcess.kill('SIGTERM');
      } catch {
        // Ignore
      }
      this.activeChildProcess = null;
    }
    return true;
  }

  private async checkLocalBackend(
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

  private async exportPages(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    if (!pages || pages.length === 0) return null;

    if (pages.length === 1) {
      const item = pages[0];
      const ext = path.extname(item.sourcePath) || '.png';
      const base = path.basename(item.fileName, path.extname(item.fileName));
      const savePath = dialog.showSaveDialogSync({
        title: 'Renklendirilmiş Sayfayı Kaydet',
        defaultPath: `${base}_colorized${ext}`,
        filters: [{ name: 'PNG Görsel', extensions: ['png', 'jpg', 'webp'] }]
      });
      if (!savePath) return null;
      fs.copyFileSync(item.sourcePath, savePath);
      return savePath;
    }

    const dirs = dialog.showOpenDialogSync({
      title: 'Renklendirilmiş Bölümü Dışa Aktarılacak Klasörü Seç',
      properties: ['openDirectory', 'createDirectory']
    });
    if (!dirs || dirs.length === 0) return null;

    const folderName = (defaultName || 'manga-colorized').replace(/[<>:"/\\|?*]+/g, '_').trim();
    const exportDir = path.join(dirs[0], folderName || 'manga-colorized');
    if (!fs.existsSync(exportDir)) {
      fs.mkdirSync(exportDir, { recursive: true });
    }

    pages.forEach((p, idx) => {
      if (!fs.existsSync(p.sourcePath)) return;
      const ext = path.extname(p.sourcePath) || '.png';
      const base = path.basename(p.fileName, path.extname(p.fileName));
      const num = String(idx + 1).padStart(3, '0');
      const target = path.join(exportDir, `${num}_${base}_colorized${ext}`);
      fs.copyFileSync(p.sourcePath, target);
    });

    await shell.openPath(exportDir);
    return exportDir;
  }

  private async exportPdf(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    if (!pages || pages.length === 0) return null;

    const cleanName = (defaultName || 'manga-colorized')
      .replace(/[<>:"/\\|?*]+/g, '_')
      .trim();

    const savePath = dialog.showSaveDialogSync({
      title: 'Manga Bölümünü PDF Olarak Kaydet',
      defaultPath: `${cleanName || 'manga-colorized'}.pdf`,
      filters: [{ name: 'PDF Dosyası', extensions: ['pdf'] }]
    });
    if (!savePath) return null;

    const pdfDoc = await PDFDocument.create();
    let addedCount = 0;

    for (const item of pages) {
      if (!item.sourcePath || !fs.existsSync(item.sourcePath)) continue;
      const bytes = fs.readFileSync(item.sourcePath);
      if (bytes.length < 8) continue;

      const isPng =
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;

      if (!isPng && !isJpg) {
        continue;
      }

      const embedded = isPng ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);
      const { width, height } = embedded.scale(1);
      const pdfPage = pdfDoc.addPage([width, height]);
      pdfPage.drawImage(embedded, {
        x: 0,
        y: 0,
        width,
        height
      });
      addedCount++;
    }

    if (addedCount === 0) {
      throw new Error('PDF içine eklenecek geçerli PNG/JPG sayfa bulunamadı.');
    }

    const pdfBytes = await pdfDoc.save();
    fs.writeFileSync(savePath, Buffer.from(pdfBytes));
    shell.showItemInFolder(savePath);
    return savePath;
  }

  private resolveEffectiveBase(req: MangaColorizeRequest): {
    mode: 'original' | 'active-version' | 'hybrid';
    primaryPath: string;
    hybridOriginalPath: string | null;
  } {
    const hasBaseVersion = !!req.baseVersionPath && fs.existsSync(req.baseVersionPath);
    if (req.baseMode === 'active-version' && hasBaseVersion) {
      return {
        mode: 'active-version',
        primaryPath: req.baseVersionPath!,
        hybridOriginalPath: null
      };
    }
    if (req.baseMode === 'hybrid' && hasBaseVersion) {
      return {
        mode: 'hybrid',
        primaryPath: req.baseVersionPath!,
        hybridOriginalPath: req.sourcePath
      };
    }
    return {
      mode: 'original',
      primaryPath: req.sourcePath,
      hybridOriginalPath: null
    };
  }

  private buildColorizationPrompt(req: MangaColorizeRequest): string {
    const base = this.resolveEffectiveBase(req);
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

  private prepareImageForApi(
    filePath: string,
    maxEdge?: number
  ): { buffer: Buffer; mime: string; ext: string; resized: boolean } {
    const ext = path.extname(filePath).toLowerCase() || '.png';
    const mime = MIME_BY_EXT[ext] || 'image/png';

    if (maxEdge && maxEdge > 0) {
      try {
        const img = nativeImage.createFromPath(filePath);
        if (!img.isEmpty()) {
          const { width, height } = img.getSize();
          const longest = Math.max(width, height);
          if (longest > maxEdge) {
            const scale = maxEdge / longest;
            const targetW = Math.max(1, Math.round(width * scale));
            const targetH = Math.max(1, Math.round(height * scale));
            const resized = img.resize({
              width: targetW,
              height: targetH,
              quality: 'best'
            });
            return {
              buffer: resized.toPNG(),
              mime: 'image/png',
              ext: '.png',
              resized: true
            };
          }
        }
      } catch {
        // Fall back to original file bytes if nativeImage cannot decode this format
      }
    }

    return {
      buffer: fs.readFileSync(filePath),
      mime,
      ext,
      resized: false
    };
  }

  private fileToDataUrl(filePath: string, maxEdge?: number): string {
    const prepared = this.prepareImageForApi(filePath, maxEdge);
    return `data:${prepared.mime};base64,${prepared.buffer.toString('base64')}`;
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

  /**
   * Fast, lightweight VLM scan of the B&W manga page to identify which canonical series
   * characters, locations, and visual elements appear on this page — so Series Brain can
   * dynamically pick their exact color reference images and targeted Wiki/LN visual lore.
   */
  private async analyzeMangaPageScene(
    sourcePath: string,
    seriesId: string,
    customPrompt?: string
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
      return { scene: null, error: 'OpenAI veya OpenRouter API anahtarı tanımlı değil' };
    }

    const castList = hints.castList;
    const locList = hints.locList;

    const pageDataUrl = this.fileToDataUrl(sourcePath, 896);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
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
        const errBody = await res.text().catch(() => res.statusText);
        return { scene: null, modelUsed: model, error: `HTTP ${res.status}: ${errBody.slice(0, 140)}` };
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
      if (data.usage) {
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
      const raw = (data.choices?.[0]?.message?.content || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const first = raw.indexOf('{');
      const last = raw.lastIndexOf('}');
      if (first === -1 || last <= first) {
        return { scene: null, modelUsed: model, error: 'Model geçerli JSON döndürmedi' };
      }
      const parsed = JSON.parse(raw.slice(first, last + 1)) as MangaDetectedSceneHint;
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
      return {
        scene: null,
        modelUsed: model,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async colorizePage(req: MangaColorizeRequest): Promise<MangaColorizeResult> {
    if (!req.sourcePath || !fs.existsSync(req.sourcePath)) {
      throw new Error('Kaynak manga sayfası diskte bulunamadı.');
    }

    let effectiveReq: MangaColorizeRequest = req;
    let detectedScene: MangaDetectedSceneHint | null = null;
    let vlmModel: string | undefined;
    let vlmError: string | undefined;
    let seriesName: string | undefined;
    let matchedLocations: Array<{ name: string; visualAtmosphere: string; paletteNotes?: string }> = [];
    let wikiGraphHops: WikiGraphHopTrace[] = [];
    let ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }> = [];

    if (req.seriesId && this.seriesBrainService) {
      this.emitProgress({
        pageId: req.pageId,
        stage: 'preparing',
        label: 'Sayfa sahnesi analiz ediliyor (karakter, mekan & renk ref seçimi)...',
        progress: 6
      });

      const vlmRes = await this.analyzeMangaPageScene(
        req.sourcePath,
        req.seriesId,
        req.customPrompt
      );
      detectedScene = vlmRes.scene;
      vlmModel = vlmRes.modelUsed;
      vlmError = vlmRes.error;

      const seriesCtx = await this.seriesBrainService.buildMangaColorizeContext(
        req.seriesId,
        req.customPrompt || '',
        (req.characters || []).map((c) => c.name),
        req.volumeTag,
        detectedScene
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
    }

    const outputDir = this.getChapterColorizedDir(effectiveReq.chapterId);
    const safePageId = effectiveReq.pageId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'page';
    const outputPath = path.join(outputDir, `${safePageId}_${Date.now()}.png`);
    const prompt = this.buildColorizationPrompt(effectiveReq);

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
      seriesName,
      vlmModel,
      vlmError,
      detectedScene: detectedScene
        ? {
            characters: detectedScene.characters || [],
            relationClues: detectedScene.relationClues || [],
            location: detectedScene.location || '',
            visualKeywords: detectedScene.visualKeywords || [],
            summary: detectedScene.summary || ''
          }
        : null,
      wikiGraphHops,
      sentCharacterRefs,
      sentSceneRefs,
      matchedLocations,
      ragPassages,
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
      result = await this.colorizeViaOpenRouter(effectiveReq, prompt, outputPath);
    } else if (effectiveReq.provider === 'openai') {
      result = await this.colorizeViaOpenAI(effectiveReq, prompt, outputPath);
    } else {
      result = await this.colorizeViaLocal(effectiveReq, prompt, outputPath);
    }
    usageLedger.record({
      area: 'manga',
      op: 'manga-colorize',
      projectId: effectiveReq.chapterId,
      projectName: seriesName || effectiveReq.chapterId,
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

  private async colorizeViaOpenRouter(
    req: MangaColorizeRequest,
    prompt: string,
    outputPath: string
  ): Promise<MangaColorizeResult> {
    const apiKey = this.validateAsciiKey(
      ConfigService.get('openRouterToken'),
      'OpenRouter API anahtarı',
      'sk-or-v1-...'
    );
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
    const base = this.resolveEffectiveBase(req);
    const primaryDataUrl = this.fileToDataUrl(base.primaryPath, maxEdge);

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
      ? this.fileToDataUrl(base.hybridOriginalPath, maxEdge)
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
        dataUrl: this.fileToDataUrl(r.path, maxEdge)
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
        ? this.fileToDataUrl(req.currentColorizedRefPath, maxEdge)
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
        dataUrl: this.fileToDataUrl(c.referenceImagePath!, swatchMaxEdge)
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
        image_url: { url: this.fileToDataUrl(ref.path, swatchMaxEdge) }
      });
      imageRoles.push(
        `Image #${inputReferences.length}: COLOR-PALETTE-ONLY ATMOSPHERE SWATCH (${ref.label}) (extract ONLY lighting mood & color palette — DO NOT alter target page layout or backgrounds).`
      );
    }

    const previousColorizedDataUrl =
      req.previousColorizedPath && fs.existsSync(req.previousColorizedPath)
        ? this.fileToDataUrl(req.previousColorizedPath, swatchMaxEdge)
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
        ? this.fileToDataUrl(req.customPromptRefPath, maxEdge)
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

    const controller = new AbortController();
    this.activeAbortController = controller;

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
        signal: controller.signal,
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
          await this.saveImageFromDataOrUrl(first.url, finalOutputPath);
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
        signal: controller.signal,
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

      await this.saveImageFromDataOrUrl(imageUrl, outputPath);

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
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error('Renklendirme kullanıcı tarafından iptal edildi.');
      }
      throw err;
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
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
    outputPath: string
  ): Promise<MangaColorizeResult> {
    const apiKey = this.validateAsciiKey(
      ConfigService.get('gptToken'),
      'OpenAI API anahtarı',
      'sk-...'
    );

    const formData = new FormData();
    formData.append('model', 'gpt-image-1');
    formData.append('prompt', prompt);

    const base = this.resolveEffectiveBase(req);
    const appendImage = (filePath: string) => {
      const prepared = this.prepareImageForApi(filePath, req.inputMaxEdge);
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

    const controller = new AbortController();
    this.activeAbortController = controller;

    try {
      const response = await fetch('https://api.openai.com/v1/images/edits', {
        method: 'POST',
        signal: controller.signal,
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
        await this.saveImageFromDataOrUrl(first.url, outputPath);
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
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error('Renklendirme kullanıcı tarafından iptal edildi.');
      }
      throw err;
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }

  private async colorizeViaLocal(
    req: MangaColorizeRequest,
    prompt: string,
    outputPath: string
  ): Promise<MangaColorizeResult> {
    const scriptPath = (req.localScriptPath || ConfigService.get('mangaLocalScriptPath') || '').trim();
    if (scriptPath) {
      return this.colorizeViaLocalPythonScript(req, scriptPath, prompt, outputPath);
    }

    const endpoint = (
      req.localEndpoint ||
      ConfigService.get('mangaLocalEndpoint') ||
      'http://127.0.0.1:7860'
    )
      .trim()
      .replace(/\/+$/, '');

    const base = this.resolveEffectiveBase(req);
    const imgBase64 = this.prepareImageForApi(base.primaryPath, req.inputMaxEdge).buffer.toString('base64');

    this.emitProgress({
      pageId: req.pageId,
      stage: 'generating',
      label: `Lokal sunucu (${endpoint}) ile renklendiriliyor...`,
      progress: 40
    });

    const controller = new AbortController();
    this.activeAbortController = controller;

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
        signal: controller.signal,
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

      const rawImg = data.image || data.images?.[0] || data.output;
      if (!rawImg) {
        throw new Error('Lokal sunucu yanıtında görsel verisi ("image" veya "images[0]") bulunamadı.');
      }

      await this.saveImageFromDataOrUrl(
        rawImg.startsWith('data:') || rawImg.startsWith('http')
          ? rawImg
          : `data:image/png;base64,${rawImg}`,
        outputPath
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
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error('Renklendirme kullanıcı tarafından iptal edildi.');
      }
      throw new Error(
        `Lokal renklendirme başarısız: ${(err as Error)?.message || 'Sunucuya erişilemedi'}`
      );
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }

  private colorizeViaLocalPythonScript(
    req: MangaColorizeRequest,
    scriptPath: string,
    prompt: string,
    outputPath: string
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

      const child = spawn('python', args, { windowsHide: true });
      this.activeChildProcess = child;

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on('error', (err) => {
        if (this.activeChildProcess === child) this.activeChildProcess = null;
        reject(new Error(`Python çalıştırılamadı: ${err.message}`));
      });

      child.on('close', (code) => {
        if (this.activeChildProcess === child) this.activeChildProcess = null;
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

  private async saveImageFromDataOrUrl(imageSource: string, outputPath: string): Promise<void> {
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
      const res = await fetch(imageSource);
      if (!res.ok) {
        throw new Error(`Üretilen görsel indirilemedi (HTTP ${res.status}).`);
      }
      const arrayBuf = await res.arrayBuffer();
      fs.writeFileSync(outputPath, Buffer.from(arrayBuf));
      return;
    }

    // Raw base64 fallback
    fs.writeFileSync(outputPath, Buffer.from(imageSource, 'base64'));
  }

  private async getOpenRouterCredits(): Promise<OpenRouterCreditsSummary> {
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
}
