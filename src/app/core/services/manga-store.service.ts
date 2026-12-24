import { formatUserFacingError } from '../../../../shared/error-format';
import { Injectable, computed, inject, signal } from '@angular/core';
import { ElectronBridgeService } from './electron-bridge.service';
import {
  MANGA_STYLE_PRESETS,
  MangaBatchState,
  MangaChapterProject,
  MangaCharacterPalette,
  MangaColorizeSettings,
  MangaInspectorTab,
  MangaPageItem,
  MangaPageVersion,
  MangaRevisionBaseMode,
  MangaViewMode,
  RETIRED_MANGA_MODEL_MAP,
  createDefaultMangaSettings
} from '../models/manga.models';
import type {
  MangaLocalCheckResult,
  MangaRagDebugTrace,
  OpenRouterCreditsSummary,
  SelectedMangaImage
} from '../../../../electron/services/manga.service';

const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|bmp)$/i;
const PDF_EXT_REGEX = /\.pdf$/i;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function createEmptyChapter(name = 'Bölüm 1'): MangaChapterProject {
  return {
    id: makeId('ch'),
    name,
    updatedAt: new Date().toISOString(),
    pages: [],
    activePageId: null,
    characters: [],
    settings: createDefaultMangaSettings(),
    usageStats: {
      requestCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0
    }
  };
}

@Injectable({
  providedIn: 'root'
})
export class MangaStoreService {
  private bridge = inject(ElectronBridgeService);

  readonly chapters = signal<MangaChapterProject[]>([createEmptyChapter()]);
  readonly activeChapterId = signal<string>(this.chapters()[0].id);

  readonly viewMode = signal<MangaViewMode>('split');
  readonly splitPosition = signal<number>(50);
  readonly zoom = signal<number>(100);
  readonly inspectorTab = signal<MangaInspectorTab>('adjust');
  readonly pinMode = signal<boolean>(false);
  readonly selectedPinId = signal<string | null>(null);
  readonly isRefDropActive = signal<boolean>(false);
  readonly compareLeftSource = signal<'original' | string>('original');
  readonly ragTraceByPage = signal<Record<string, MangaRagDebugTrace>>({});

  readonly errorMessage = signal<string>('');
  readonly infoMessage = signal<string>('');
  readonly pdfImportStatus = signal<string>('');
  readonly localCheckResult = signal<MangaLocalCheckResult | null>(null);
  readonly isCheckingLocal = signal<boolean>(false);
  readonly credits = signal<OpenRouterCreditsSummary | null>(null);
  readonly isLoadingCredits = signal<boolean>(false);

  readonly batchState = signal<MangaBatchState>({
    running: false,
    paused: false,
    currentIndex: 0,
    total: 0,
    currentPageName: '',
    label: '',
    progress: 0
  });

  readonly activeChapter = computed<MangaChapterProject>(() => {
    const list = this.chapters();
    const id = this.activeChapterId();
    return list.find((c) => c.id === id) || list[0];
  });

  readonly pages = computed<MangaPageItem[]>(() => this.activeChapter().pages);

  readonly activePage = computed<MangaPageItem | null>(() => {
    const ch = this.activeChapter();
    if (!ch.pages.length) return null;
    return ch.pages.find((p) => p.id === ch.activePageId) || ch.pages[0];
  });

  readonly activePageIndex = computed<number>(() => {
    const page = this.activePage();
    if (!page) return -1;
    return this.pages().findIndex((p) => p.id === page.id);
  });

  readonly activePageVersion = computed<MangaPageVersion | null>(() => {
    const page = this.activePage();
    if (!page?.versions?.length) return null;
    return page.versions.find((v) => v.id === page.activeVersionId) || page.versions[page.versions.length - 1];
  });

  setActiveChapterSeries(seriesId: string | null): void {
    const clean = seriesId?.trim() || undefined;
    const chId = this.activeChapterId();
    this.chapters.update((list) =>
      list.map((c) =>
        c.id === chId ? { ...c, seriesId: clean, updatedAt: new Date().toISOString() } : c
      )
    );
    this.scheduleSave();
  }

  readonly colorizedCount = computed<number>(
    () =>
      this.pages().filter(
        (p) => (p.status === 'done' && !!p.colorizedUrl) || p.status === 'already-colored'
      ).length
  );

  readonly pendingCount = computed<number>(
    () => this.pages().filter((p) => p.status !== 'done' && p.status !== 'already-colored').length
  );

  readonly isDetectingColors = signal<boolean>(false);

  readonly activeStylePreset = computed(() => {
    const styleId = this.activeChapter().settings.styleId;
    return MANGA_STYLE_PRESETS.find((s) => s.id === styleId) || MANGA_STYLE_PRESETS[0];
  });

  readonly chapterUsage = computed(() => {
    const u = this.activeChapter().usageStats;
    return (
      u || {
        requestCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0
      }
    );
  });

  readonly avgCostPerPage = computed<number>(() => {
    const u = this.chapterUsage();
    return u.requestCount > 0 ? u.costUsd / u.requestCount : 0;
  });

  readonly estimatedRemainingCost = computed<number>(() => {
    return this.avgCostPerPage() * this.pendingCount();
  });

  readonly activePageRagTrace = computed<MangaRagDebugTrace | null>(() => {
    const pg = this.activePage();
    if (!pg) return null;
    return this.ragTraceByPage()[pg.id] || null;
  });

  getMediaUrl(filePath: string): string {
    return this.bridge.getMediaUrl(filePath);
  }

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelRequested = false;
  private pauseRequested = false;
  private initialized = false;

  constructor() {
    this.bridge.onMangaProgress((ev) => {
      if (ev.ragTrace) {
        this.ragTraceByPage.update((map) => ({
          ...map,
          [ev.pageId]: ev.ragTrace!
        }));
      }
      const current = this.batchState();
      if (!current.running) return;
      const baseFraction = current.total > 0 ? current.currentIndex / current.total : 0;
      const pageWeight = current.total > 0 ? 1 / current.total : 1;
      const totalProgress = Math.min(99, Math.round((baseFraction + (ev.progress / 100) * pageWeight) * 100));
      this.batchState.set({
        ...current,
        label: ev.label,
        progress: totalProgress
      });
    });

    void this.loadPersistedState();
    void this.refreshCredits();
  }

  private reportError(error: unknown, fallback: string): void {
    const { message, isAbort } = formatUserFacingError(error, fallback);
    if (isAbort) {
      this.errorMessage.set('');
      this.showInfo(message);
    } else {
      this.errorMessage.set(message);
    }
  }

  async refreshCredits(): Promise<void> {
    if (this.isLoadingCredits()) return;
    this.isLoadingCredits.set(true);
    try {
      const res = await this.bridge.mangaGetOpenRouterCredits();
      this.credits.set(res);
    } catch (error) {
      this.reportError(error, 'OpenRouter bakiyesi sorgulanamadı.');
    } finally {
      this.isLoadingCredits.set(false);
    }
  }

  resetChapterUsage(): void {
    this.updateActiveChapter((ch) => ({
      ...ch,
      usageStats: {
        requestCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0
      }
    }));
  }

  async loadPersistedState(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const raw = await this.bridge.mangaLoadState();
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        chapters?: MangaChapterProject[];
        activeChapterId?: string;
      };
      if (Array.isArray(parsed.chapters) && parsed.chapters.length > 0) {
        const hydrated = parsed.chapters.map((ch) => {
          const mergedSettings = {
            ...createDefaultMangaSettings(),
            ...(ch.settings || {})
          };
          if (mergedSettings.openRouterModel && RETIRED_MANGA_MODEL_MAP[mergedSettings.openRouterModel]) {
            mergedSettings.openRouterModel = RETIRED_MANGA_MODEL_MAP[mergedSettings.openRouterModel];
          }
          if (mergedSettings.customPromptRefPath) {
            mergedSettings.customPromptRefUrl = this.bridge.getMediaUrl(mergedSettings.customPromptRefPath);
          }
          return {
            ...createEmptyChapter(ch.name),
            ...ch,
            settings: mergedSettings,
            usageStats: {
              requestCount: ch.usageStats?.requestCount ?? 0,
              promptTokens: ch.usageStats?.promptTokens ?? 0,
              completionTokens: ch.usageStats?.completionTokens ?? 0,
              totalTokens: ch.usageStats?.totalTokens ?? 0,
              costUsd: ch.usageStats?.costUsd ?? 0
            },
            pages: (ch.pages || []).map((p) => {
              const originalUrl = p.sourcePath ? this.bridge.getMediaUrl(p.sourcePath) : p.originalUrl;
              const colorizedUrl = p.colorizedPath ? this.bridge.getMediaUrl(p.colorizedPath) : p.colorizedUrl;
              let versions: MangaPageVersion[] = (p.versions || []).map((v) => ({
                ...v,
                outputUrl: v.outputPath ? this.bridge.getMediaUrl(v.outputPath) : v.outputUrl
              }));
              // Auto-migrate legacy colorized pages that predate version history
              if (versions.length === 0 && p.colorizedPath) {
                versions = [
                  {
                    id: makeId('ver'),
                    versionNumber: 1,
                    outputPath: p.colorizedPath,
                    outputUrl: colorizedUrl || '',
                    createdAt: p.updatedAt || new Date().toISOString(),
                    styleName: p.lastStyleName || 'Renklendirme',
                    modelUsed: p.lastModelUsed || '',
                    usage: p.lastUsage,
                    baseMode: 'original'
                  }
                ];
              }
              const activeVer =
                versions.find((v) => v.id === p.activeVersionId) ||
                (versions.length > 0 ? versions[versions.length - 1] : null);
              return {
                ...p,
                status: p.status === 'processing' ? 'pending' : p.status,
                originalUrl,
                versions,
                activeVersionId: activeVer?.id,
                colorizedPath: activeVer?.outputPath || p.colorizedPath,
                colorizedUrl: activeVer?.outputUrl || colorizedUrl,
                revisionBaseMode:
                  p.revisionBaseMode || (versions.length > 0 ? 'hybrid' : 'original')
              };
            }),
            characters: (ch.characters || []).map((c) => ({
              ...c,
              referenceImageUrl: c.referenceImagePath
                ? this.bridge.getMediaUrl(c.referenceImagePath)
                : c.referenceImageUrl
            }))
          };
        });
        this.chapters.set(hydrated);
        const targetId =
          parsed.activeChapterId && hydrated.some((c) => c.id === parsed.activeChapterId)
            ? parsed.activeChapterId
            : hydrated[0].id;
        this.activeChapterId.set(targetId);
      }
    } catch (error) {
      this.reportError(error, 'Manga çalışma alanı yüklenemedi.');
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const payload = JSON.stringify({
        chapters: this.chapters(),
        activeChapterId: this.activeChapterId()
      });
      void this.bridge.mangaSaveState(payload).then((saved) => {
        if (!saved) this.reportError(undefined, 'Manga çalışma alanı kaydedilemedi. Disk alanını ve klasör izinlerini kontrol edin.');
      }).catch((error) => this.reportError(error, 'Manga çalışma alanı kaydedilemedi.'));
    }, 450);
  }

  private updateActiveChapter(updater: (ch: MangaChapterProject) => MangaChapterProject): void {
    const id = this.activeChapterId();
    this.chapters.update((list) =>
      list.map((ch) =>
        ch.id === id
          ? {
              ...updater(ch),
              updatedAt: new Date().toISOString()
            }
          : ch
      )
    );
    this.scheduleSave();
  }

  clearError(): void {
    this.errorMessage.set('');
  }

  showInfo(msg: string): void {
    this.infoMessage.set(msg);
    setTimeout(() => {
      if (this.infoMessage() === msg) {
        this.infoMessage.set('');
      }
    }, 3500);
  }

  // Chapter Management
  createChapter(): void {
    const nextNum = this.chapters().length + 1;
    const ch = createEmptyChapter(`Bölüm ${nextNum}`);
    // Inherit characters and engine settings from current chapter for convenience
    const prev = this.activeChapter();
    ch.characters = prev.characters.map((c) => ({ ...c, id: makeId('char') }));
    ch.settings = { ...prev.settings };
    this.chapters.update((list) => [...list, ch]);
    this.activeChapterId.set(ch.id);
    this.scheduleSave();
  }

  selectChapter(id: string): void {
    if (this.chapters().some((c) => c.id === id)) {
      this.activeChapterId.set(id);
      this.scheduleSave();
    }
  }

  renameActiveChapter(name: string): void {
    this.updateActiveChapter((ch) => ({ ...ch, name }));
  }

  deleteChapter(id: string): void {
    const list = this.chapters();
    if (list.length <= 1) {
      // Reset the single remaining chapter instead of deleting it
      const fresh = createEmptyChapter('Bölüm 1');
      this.chapters.set([fresh]);
      this.activeChapterId.set(fresh.id);
      this.scheduleSave();
      return;
    }
    const filtered = list.filter((c) => c.id !== id);
    this.chapters.set(filtered);
    if (this.activeChapterId() === id) {
      this.activeChapterId.set(filtered[0].id);
    }
    this.scheduleSave();
  }

  // Page Import & Management
  async importImagesDialog(): Promise<void> {
    const selected = await this.bridge.mangaSelectImages().catch((error) => {
      this.reportError(error, 'Manga görselleri seçilemedi.');
      return [];
    });
    if (!selected.length) return;
    const pdfs = selected.filter((f) => f.ext === 'pdf' || PDF_EXT_REGEX.test(f.name));
    const images = selected.filter((f) => f.ext !== 'pdf' && !PDF_EXT_REGEX.test(f.name));
    if (images.length > 0) {
      this.addSelectedImages(images);
    }
    for (const pdf of pdfs) {
      await this.importPdfFromPath(pdf.path, pdf.name);
    }
  }

  async importPdfDialog(): Promise<void> {
    const selected = await this.bridge.mangaSelectPdf().catch((error) => {
      this.reportError(error, 'PDF seçilemedi.');
      return null;
    });
    if (!selected) return;
    await this.importPdfFromPath(selected.path, selected.name);
  }

  async importFolderDialog(): Promise<void> {
    const selected = await this.bridge.mangaSelectFolder().catch((error) => {
      this.reportError(error, 'Manga klasörü açılamadı.');
      return [];
    });
    if (selected.length > 0) {
      this.addSelectedImages(selected);
      this.showInfo(`${selected.length} manga sayfası klasörden eklendi.`);
    }
  }

  async importDroppedFiles(files: File[]): Promise<void> {
    const pdfFiles = files.filter((f) => PDF_EXT_REGEX.test(f.name) || f.type === 'application/pdf');
    const imageFiles = files
      .filter((f) => IMAGE_EXT_REGEX.test(f.name) || f.type.startsWith('image/'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    if (imageFiles.length === 0 && pdfFiles.length === 0) {
      this.errorMessage.set('Lütfen PNG, JPG, WEBP, BMP veya PDF formatında manga dosyası bırakın.');
      return;
    }

    if (imageFiles.length > 0) {
      const newPages: MangaPageItem[] = imageFiles.map((file) => {
        const localPath = this.bridge.getPathForFile(file);
        const url = localPath ? this.bridge.getMediaUrl(localPath) : URL.createObjectURL(file);
        return {
          id: makeId('pg'),
          fileName: file.name,
          sourcePath: localPath,
          originalUrl: url,
          status: 'pending',
          updatedAt: new Date().toISOString()
        };
      });

      this.appendPages(newPages);
      this.showInfo(`${newPages.length} sayfa çalışma alanına eklendi.`);
    }

    for (const pdfFile of pdfFiles) {
      const localPath = this.bridge.getPathForFile(pdfFile);
      if (localPath) {
        await this.importPdfFromPath(localPath, pdfFile.name);
      } else {
        const buf = new Uint8Array(await pdfFile.arrayBuffer());
        await this.extractPdfBytes(buf, pdfFile.name);
      }
    }
  }

  private async importPdfFromPath(filePath: string, fileName: string): Promise<void> {
    try {
      this.pdfImportStatus.set(`PDF yükleniyor: ${fileName}...`);
      const url = this.bridge.getMediaUrl(filePath);
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`PDF dosyası okunamadı (HTTP ${res.status}).`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      await this.extractPdfBytes(bytes, fileName);
    } catch (err) {
      this.pdfImportStatus.set('');
      this.reportError(err, 'PDF içe aktarma hatası.');
    }
  }

  private async extractPdfBytes(bytes: Uint8Array, pdfFileName: string): Promise<void> {
    try {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        './pdf.worker.min.mjs',
        document.baseURI
      ).toString();

      const loadingTask = pdfjs.getDocument({ data: bytes });
      const pdfDoc = await loadingTask.promise;
      const totalPages = pdfDoc.numPages;

      if (totalPages === 0) {
        throw new Error('PDF dosyasında sayfa bulunamadı.');
      }

      const baseName = pdfFileName.replace(/\.pdf$/i, '').replace(/[^\w\-.]+/g, '_') || 'manga';
      const chapterId = this.activeChapterId();
      const extractedPages: MangaPageItem[] = [];

      for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
        this.pdfImportStatus.set(`PDF sayfaları çıkarılıyor: ${pageNum} / ${totalPages}`);
        const page = await pdfDoc.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1 });
        // Target crisp ~1500px width for clean manga line art, clamped to [1.5, 2.5]
        const targetScale = Math.max(1.5, Math.min(2.5, 1500 / Math.max(1, baseViewport.width)));
        const viewport = page.getViewport({ scale: targetScale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvasContext: ctx,
          viewport,
          canvas
        }).promise;

        const dataUrl = canvas.toDataURL('image/png');
        const pageLabel = `${baseName}_p${String(pageNum).padStart(3, '0')}.png`;

        const saved = await this.bridge.mangaSaveExtractedPage(chapterId, pageLabel, dataUrl);
        if (saved) {
          extractedPages.push({
            id: makeId('pg'),
            fileName: saved.name,
            sourcePath: saved.path,
            originalUrl: this.bridge.getMediaUrl(saved.path),
            status: 'pending',
            updatedAt: new Date().toISOString()
          });
        } else {
          // Browser preview fallback
          extractedPages.push({
            id: makeId('pg'),
            fileName: pageLabel,
            sourcePath: '',
            originalUrl: dataUrl,
            status: 'pending',
            updatedAt: new Date().toISOString()
          });
        }

        // Release canvas memory promptly
        canvas.width = 0;
        canvas.height = 0;
      }

      this.appendPages(extractedPages);
      this.showInfo(`"${pdfFileName}" içinden ${extractedPages.length} sayfa başarıyla eklendi.`);
    } catch (err) {
      this.reportError(err, 'PDF işleme hatası.');
    } finally {
      this.pdfImportStatus.set('');
    }
  }

  private addSelectedImages(items: SelectedMangaImage[]): void {
    const newPages: MangaPageItem[] = items.map((item) => ({
      id: makeId('pg'),
      fileName: item.name,
      sourcePath: item.path,
      originalUrl: this.bridge.getMediaUrl(item.path),
      status: 'pending',
      updatedAt: new Date().toISOString()
    }));
    this.appendPages(newPages);
  }

  private appendPages(newPages: MangaPageItem[]): void {
    if (!newPages.length) return;
    this.updateActiveChapter((ch) => {
      const pages = [...ch.pages, ...newPages];
      return {
        ...ch,
        pages,
        activePageId: ch.activePageId || newPages[0].id
      };
    });
    // Automatically scan newly added pages to mark already-colored cover/spread pages
    void this.detectColoredPages(newPages.map((p) => p.id), true);
  }

  togglePageAlreadyColored(pageId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page || page.status === 'processing') return;

    if (page.status === 'already-colored') {
      this.setPageState(pageId, {
        status: page.colorizedUrl ? 'done' : 'pending'
      });
    } else {
      this.setPageState(pageId, {
        status: 'already-colored',
        errorMessage: undefined
      });
    }
  }

  async detectColoredPages(pageIds?: string[], silentIfNone = false): Promise<void> {
    if (this.isDetectingColors()) return;
    const targets = this.pages().filter((p) => {
      if (pageIds && !pageIds.includes(p.id)) return false;
      // Don't overwrite pages that were already AI-colorized or are currently processing
      return p.status !== 'done' && p.status !== 'processing';
    });
    if (!targets.length) return;

    this.isDetectingColors.set(true);
    let detectedCount = 0;

    try {
      for (const page of targets) {
        const isColored = await this.analyzeImageHasColor(page.originalUrl);
        if (isColored && page.status !== 'already-colored') {
          this.setPageState(page.id, { status: 'already-colored', errorMessage: undefined });
          detectedCount++;
        } else if (!isColored && page.status === 'already-colored' && !pageIds) {
          this.setPageState(page.id, { status: 'pending' });
        }
      }

      if (detectedCount > 0) {
        this.showInfo(
          `${detectedCount} sayfa otomatik olarak "Zaten Renkli" işaretlendi (toplu renklendirmede atlanır).`
        );
      } else if (!silentIfNone) {
        this.showInfo('Renkli sayfa bulunamadı; tüm sayfalar siyah-beyaz görünüyor.');
      }
    } finally {
      this.isDetectingColors.set(false);
    }
  }

  private analyzeImageHasColor(imageUrl: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (!imageUrl || typeof document === 'undefined') {
        resolve(false);
        return;
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const maxDim = 140;
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) {
            resolve(false);
            return;
          }
          ctx.drawImage(img, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h).data;
          const totalPixels = w * h;
          let coloredPixels = 0;

          for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const max = r > g ? (r > b ? r : b) : g > b ? g : b;
            const min = r < g ? (r < b ? r : b) : g < b ? g : b;
            const chroma = max - min;
            if (chroma >= 28 && max >= 35 && chroma / max >= 0.22) {
              coloredPixels++;
            }
          }

          canvas.width = 0;
          canvas.height = 0;
          resolve(coloredPixels / Math.max(1, totalPixels) >= 0.045);
        } catch {
          resolve(false);
        }
      };
      img.onerror = () => resolve(false);
      img.src = imageUrl;
    });
  }

  selectPage(pageId: string): void {
    this.selectedPinId.set(null);
    this.compareLeftSource.set('original');
    this.updateActiveChapter((ch) => ({
      ...ch,
      activePageId: pageId
    }));
  }

  stepPage(delta: number): void {
    const list = this.pages();
    if (!list.length) return;
    const idx = this.activePageIndex();
    const nextIdx = Math.max(0, Math.min(list.length - 1, idx + delta));
    this.selectPage(list[nextIdx].id);
  }

  movePage(pageId: string, direction: -1 | 1): void {
    this.updateActiveChapter((ch) => {
      const idx = ch.pages.findIndex((p) => p.id === pageId);
      if (idx === -1) return ch;
      const target = idx + direction;
      if (target < 0 || target >= ch.pages.length) return ch;
      const copy = [...ch.pages];
      const [moved] = copy.splice(idx, 1);
      copy.splice(target, 0, moved);
      return { ...ch, pages: copy };
    });
  }

  removePage(pageId: string): void {
    this.updateActiveChapter((ch) => {
      const pages = ch.pages.filter((p) => p.id !== pageId);
      const activePageId =
        ch.activePageId === pageId ? (pages[0]?.id ?? null) : ch.activePageId;
      return { ...ch, pages, activePageId };
    });
  }

  // Revision Pins & Faulty-Output Reference
  describePinRegionTr(xPct: number, yPct: number): string {
    const v = yPct < 33 ? 'Üst' : yPct > 66 ? 'Alt' : 'Orta';
    const h = xPct < 33 ? 'Sol' : xPct > 66 ? 'Sağ' : 'Merkez';
    return h === 'Merkez' && v === 'Orta' ? 'Tam Orta' : `${h} ${v}`;
  }

  private describePinRegionEn(xPct: number, yPct: number): string {
    const v = yPct < 33 ? 'top' : yPct > 66 ? 'bottom' : 'middle';
    const h = xPct < 33 ? 'left' : xPct > 66 ? 'right' : 'center';
    return v === 'middle' && h === 'center' ? 'center' : `${v}-${h}`;
  }

  addRevisionPin(pageId: string, xPct: number, yPct: number): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page) return;
    const clampedX = Math.max(0, Math.min(100, Math.round(xPct * 10) / 10));
    const clampedY = Math.max(0, Math.min(100, Math.round(yPct * 10) / 10));
    const existing = page.revisionPins || [];
    const nextPin = {
      id: makeId('pin'),
      xPct: clampedX,
      yPct: clampedY,
      note: ''
    };
    this.setPageState(pageId, {
      revisionPins: [...existing, nextPin],
      // Auto-enable faulty colorized reference if page already has a colorized version
      useCurrentColorizedAsFixRef:
        page.useCurrentColorizedAsFixRef ?? !!page.colorizedPath
    });
    // Switch inspector to adjustment tab and focus the new pin's note input immediately
    this.focusRevisionPin(nextPin.id);
  }

  focusRevisionPin(pinId: string): void {
    this.selectedPinId.set(pinId);
    this.inspectorTab.set('adjust');
    if (typeof document !== 'undefined') {
      setTimeout(() => {
        const el = document.getElementById(`pin-note-${pinId}`) as HTMLInputElement | null;
        if (el) {
          el.focus();
          el.select();
        }
      }, 30);
    }
  }

  updateRevisionPin(pageId: string, pinId: string, note: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page) return;
    const updated = (page.revisionPins || []).map((p) => (p.id === pinId ? { ...p, note } : p));
    this.setPageState(pageId, { revisionPins: updated });
  }

  removeRevisionPin(pageId: string, pinId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page) return;
    const filtered = (page.revisionPins || []).filter((p) => p.id !== pinId);
    this.setPageState(pageId, { revisionPins: filtered });
    if (this.selectedPinId() === pinId) {
      this.selectedPinId.set(null);
    }
  }

  removeLastRevisionPin(pageId: string): boolean {
    const page = this.pages().find((p) => p.id === pageId);
    const list = page?.revisionPins || [];
    if (!page || list.length === 0) return false;
    const last = list[list.length - 1];
    this.removeRevisionPin(pageId, last.id);
    return true;
  }

  clearRevisionPins(pageId: string): void {
    this.setPageState(pageId, { revisionPins: [] });
    this.selectedPinId.set(null);
  }

  setPageFixRef(pageId: string, enabled: boolean): void {
    this.setPageState(pageId, { useCurrentColorizedAsFixRef: enabled });
  }

  // Version History & Revision Base Controls
  selectPageVersion(pageId: string, versionId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    const ver = page?.versions?.find((v) => v.id === versionId);
    if (!page || !ver) return;

    // Remove newly active version from extraRefVersionIds if it was marked there
    const extraRefs = (page.extraRefVersionIds || []).filter((id) => id !== versionId);
    // If compareLeftSource was pointing at this newly active version, fall back to 'original'
    if (this.compareLeftSource() === versionId) {
      this.compareLeftSource.set('original');
    }

    this.setPageState(pageId, {
      activeVersionId: ver.id,
      colorizedPath: ver.outputPath,
      colorizedUrl: ver.outputUrl,
      lastStyleName: ver.styleName,
      lastModelUsed: ver.modelUsed,
      lastUsage: ver.usage,
      extraRefVersionIds: extraRefs
    });
  }

  stepPageVersion(pageId: string, delta: -1 | 1): void {
    const page = this.pages().find((p) => p.id === pageId);
    const list = page?.versions || [];
    if (list.length < 2) return;
    const idx = list.findIndex((v) => v.id === page?.activeVersionId);
    const currentIdx = idx === -1 ? list.length - 1 : idx;
    const nextIdx = Math.max(0, Math.min(list.length - 1, currentIdx + delta));
    if (nextIdx !== currentIdx) {
      this.selectPageVersion(pageId, list[nextIdx].id);
    }
  }

  deletePageVersion(pageId: string, versionId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page?.versions?.length) return;
    const remaining = page.versions.filter((v) => v.id !== versionId);
    const extraRefs = (page.extraRefVersionIds || []).filter((id) => id !== versionId);
    if (this.compareLeftSource() === versionId) {
      this.compareLeftSource.set('original');
    }

    if (remaining.length === 0) {
      this.setPageState(pageId, {
        versions: [],
        activeVersionId: undefined,
        colorizedPath: undefined,
        colorizedUrl: undefined,
        lastStyleName: undefined,
        lastModelUsed: undefined,
        lastUsage: undefined,
        extraRefVersionIds: [],
        revisionBaseMode: 'original',
        status: page.status === 'done' ? 'pending' : page.status
      });
      return;
    }

    const nextActive =
      page.activeVersionId === versionId
        ? remaining[remaining.length - 1]
        : remaining.find((v) => v.id === page.activeVersionId) || remaining[remaining.length - 1];

    this.setPageState(pageId, {
      versions: remaining,
      activeVersionId: nextActive.id,
      colorizedPath: nextActive.outputPath,
      colorizedUrl: nextActive.outputUrl,
      lastStyleName: nextActive.styleName,
      lastModelUsed: nextActive.modelUsed,
      lastUsage: nextActive.usage,
      extraRefVersionIds: extraRefs
    });
  }

  setPageBaseMode(pageId: string, mode: MangaRevisionBaseMode): void {
    this.setPageState(pageId, { revisionBaseMode: mode });
  }

  toggleExtraVersionRef(pageId: string, versionId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page || page.activeVersionId === versionId) return;
    const existing = page.extraRefVersionIds || [];
    const next = existing.includes(versionId)
      ? existing.filter((id) => id !== versionId)
      : [...existing.slice(-1), versionId]; // keep max 2 extra version refs
    this.setPageState(pageId, { extraRefVersionIds: next });
  }

  restoreVersionPins(pageId: string, versionId: string): void {
    const page = this.pages().find((p) => p.id === pageId);
    const ver = page?.versions?.find((v) => v.id === versionId);
    if (!page || !ver?.pinsSnapshot?.length) return;
    const cloned = ver.pinsSnapshot.map((p) => ({ ...p, id: makeId('pin') }));
    this.setPageState(pageId, { revisionPins: cloned });
    this.showInfo(`v${ver.versionNumber} pinleri (${cloned.length}) geri yüklendi.`);
  }

  // Settings
  updateSettings(patch: Partial<MangaColorizeSettings>): void {
    this.updateActiveChapter((ch) => ({
      ...ch,
      settings: {
        ...ch.settings,
        ...patch
      }
    }));
  }

  async pickCustomPromptReference(): Promise<void> {
    const selected = await this.bridge.mangaSelectReferenceImage().catch((error) => {
      this.reportError(error, 'Referans görsel seçilemedi.');
      return null;
    });
    if (!selected) return;
    this.updateSettings({
      customPromptRefPath: selected.path,
      customPromptRefUrl: this.bridge.getMediaUrl(selected.path)
    });
  }

  clearCustomPromptReference(): void {
    this.updateSettings({
      customPromptRefPath: undefined,
      customPromptRefUrl: undefined
    });
  }

  setCustomPromptReferenceFromFile(file: File): void {
    if (!IMAGE_EXT_REGEX.test(file.name) && !file.type.startsWith('image/')) {
      this.errorMessage.set('Referans görsel olarak yalnızca PNG, JPG, WEBP veya BMP bırakabilirsiniz.');
      return;
    }
    const localPath = this.bridge.getPathForFile(file);
    const url = localPath ? this.bridge.getMediaUrl(localPath) : URL.createObjectURL(file);
    this.updateSettings({
      customPromptRefPath: localPath,
      customPromptRefUrl: url
    });
    this.showInfo(`Prompt referans görseli eklendi: ${file.name}`);
  }

  setCharacterReferenceFromFile(charId: string, file: File): void {
    if (!IMAGE_EXT_REGEX.test(file.name) && !file.type.startsWith('image/')) {
      this.errorMessage.set('Karakter referans görseli olarak yalnızca PNG, JPG, WEBP veya BMP bırakabilirsiniz.');
      return;
    }
    const localPath = this.bridge.getPathForFile(file);
    const url = localPath ? this.bridge.getMediaUrl(localPath) : URL.createObjectURL(file);
    this.updateCharacter(charId, {
      referenceImagePath: localPath,
      referenceImageUrl: url
    });
    this.showInfo(`Karakter referans görseli eklendi: ${file.name}`);
  }

  // Character Palettes & References
  addCharacter(): void {
    const nextIdx = this.activeChapter().characters.length + 1;
    const char: MangaCharacterPalette = {
      id: makeId('char'),
      name: `Karakter ${nextIdx}`,
      hairColor: 'Siyah',
      hairHex: '#1e293b',
      eyeColor: 'Mavi',
      eyeHex: '#38bdf8',
      outfitColor: 'Koyu ceket',
      outfitHex: '#334155',
      skinTone: 'Açık doğal ten',
      notes: '',
      enabled: true
    };
    this.updateActiveChapter((ch) => ({
      ...ch,
      characters: [...ch.characters, char]
    }));
  }

  updateCharacter(id: string, patch: Partial<MangaCharacterPalette>): void {
    this.updateActiveChapter((ch) => ({
      ...ch,
      characters: ch.characters.map((c) => (c.id === id ? { ...c, ...patch } : c))
    }));
  }

  removeCharacter(id: string): void {
    this.updateActiveChapter((ch) => ({
      ...ch,
      characters: ch.characters.filter((c) => c.id !== id)
    }));
  }

  async pickCharacterReference(charId: string): Promise<void> {
    const selected = await this.bridge.mangaSelectReferenceImage().catch((error) => {
      this.reportError(error, 'Referans görsel seçilemedi.');
      return null;
    });
    if (!selected) return;
    this.updateCharacter(charId, {
      referenceImagePath: selected.path,
      referenceImageUrl: this.bridge.getMediaUrl(selected.path)
    });
  }

  clearCharacterReference(charId: string): void {
    this.updateCharacter(charId, {
      referenceImagePath: undefined,
      referenceImageUrl: undefined
    });
  }

  async pickLocalScript(): Promise<void> {
    const scriptPath = await this.bridge.mangaSelectLocalScript().catch((error) => {
      this.reportError(error, 'Python scripti seçilemedi.');
      return null;
    });
    if (scriptPath) {
      this.updateSettings({ localScriptPath: scriptPath });
    }
  }

  async testLocalBackend(): Promise<void> {
    this.isCheckingLocal.set(true);
    try {
      const settings = this.activeChapter().settings;
      const res = await this.bridge.mangaCheckLocalBackend(
        settings.localEndpoint,
        settings.localScriptPath
      );
      this.localCheckResult.set(res);
    } catch (error) {
      this.reportError(error, 'Lokal renklendirme sunucusu denetlenemedi.');
    } finally {
      this.isCheckingLocal.set(false);
    }
  }

  // Colorization Engine (Single & Batch Queue)
  async colorizeActivePage(): Promise<void> {
    const page = this.activePage();
    if (!page) {
      this.errorMessage.set('Önce en az bir manga sayfası ekleyin.');
      return;
    }
    await this.runColorizeQueue([page.id]);
  }

  async colorizeBatch(mode: 'pending' | 'all'): Promise<void> {
    const list = this.pages();
    if (!list.length) {
      this.errorMessage.set('Önce manga sayfaları ekleyin.');
      return;
    }
    const targets =
      mode === 'pending'
        ? list.filter((p) => p.status !== 'done' && p.status !== 'already-colored').map((p) => p.id)
        : list.filter((p) => p.status !== 'already-colored').map((p) => p.id);

    if (!targets.length) {
      this.showInfo('Renklendirilecek bekleyen sayfa yok (tüm sayfalar hazır veya zaten renkli).');
      return;
    }
    await this.runColorizeQueue(targets);
  }

  togglePauseBatch(): void {
    if (!this.batchState().running) return;
    this.pauseRequested = !this.pauseRequested;
    this.batchState.update((b) => ({
      ...b,
      paused: this.pauseRequested,
      label: this.pauseRequested ? 'Duraklatıldı (mevcut sayfa sonrası bekler)' : 'Devam ediliyor...'
    }));
  }

  async cancelBatch(): Promise<void> {
    this.cancelRequested = true;
    this.pauseRequested = false;
    try {
      await this.bridge.mangaCancelColorize();
      this.showInfo('Renklendirme iptal edildi.');
    } catch (error) {
      this.reportError(error, 'Renklendirme iptal edilemedi.');
    }
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.pauseRequested && !this.cancelRequested) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async runColorizeQueue(pageIds: string[]): Promise<void> {
    if (this.batchState().running) return;

    this.errorMessage.set('');
    this.cancelRequested = false;
    this.pauseRequested = false;

    const total = pageIds.length;
    let completedCount = 0;

    this.batchState.set({
      running: true,
      paused: false,
      currentIndex: 0,
      total,
      currentPageName: '',
      label: 'Renklendirme başlatılıyor...',
      progress: 0
    });

    try {
      for (let i = 0; i < pageIds.length; i++) {
        await this.waitWhilePaused();
        if (this.cancelRequested) break;

        const pageId = pageIds[i];
        const ch = this.activeChapter();
        const pageIdx = ch.pages.findIndex((p) => p.id === pageId);
        const page = ch.pages[pageIdx];
        if (!page) continue;

        if (!page.sourcePath) {
          this.setPageState(pageId, {
            status: 'error',
            errorMessage: 'Dosya yolu bulunamadı (Electron masaüstü uygulaması gerekir).'
          });
          continue;
        }

        this.selectPage(pageId);
        this.setPageState(pageId, { status: 'processing', errorMessage: undefined });

        this.batchState.set({
          running: true,
          paused: this.pauseRequested,
          currentIndex: i,
          total,
          currentPageName: page.fileName,
          label: `Sayfa ${i + 1}/${total}: ${page.fileName}`,
          progress: Math.round((i / total) * 100)
        });

        const settings = ch.settings;
        const preset =
          MANGA_STYLE_PRESETS.find((s) => s.id === settings.styleId) || MANGA_STYLE_PRESETS[0];

        // Find previous colorized (or already-colored!) page for continuity if enabled
        let previousColorizedPath: string | undefined;
        if (settings.usePreviousPageAsRef && pageIdx > 0) {
          for (let j = pageIdx - 1; j >= 0; j--) {
            const prevPage = ch.pages[j];
            if (prevPage.colorizedPath) {
              previousColorizedPath = prevPage.colorizedPath;
              break;
            }
            if (prevPage.status === 'already-colored' && prevPage.sourcePath) {
              previousColorizedPath = prevPage.sourcePath;
              break;
            }
          }
        }

        const enabledChars = ch.characters
          .filter((c) => c.enabled && c.name.trim())
          .map((c) => ({
            name: c.name.trim(),
            hairColor: `${c.hairColor} (${c.hairHex})`.trim(),
            eyeColor: `${c.eyeColor} (${c.eyeHex})`.trim(),
            outfitColor: `${c.outfitColor} (${c.outfitHex})`.trim(),
            skinTone: c.skinTone.trim(),
            notes: c.notes.trim(),
            referenceImagePath: c.referenceImagePath
          }));

        const revisionPinsPayload = (page.revisionPins || [])
          .map((pin, idx) => ({
            index: idx + 1,
            xPct: pin.xPct,
            yPct: pin.yPct,
            region: this.describePinRegionEn(pin.xPct, pin.yPct),
            note: pin.note.trim()
          }))
          .filter((p) => !!p.note);

        const existingVersions = page.versions || [];
        const activeVer =
          existingVersions.find((v) => v.id === page.activeVersionId) ||
          (existingVersions.length > 0 ? existingVersions[existingVersions.length - 1] : null);
        const activeBasePath = activeVer?.outputPath || page.colorizedPath;

        // Resolve effective base mode:
        // If page has a colorized version, honor revisionBaseMode (defaulting to 'hybrid'); otherwise 'original'
        const effectiveBaseMode: MangaRevisionBaseMode = activeBasePath
          ? page.revisionBaseMode || 'hybrid'
          : 'original';

        const extraVersionRefPaths = (page.extraRefVersionIds || [])
          .filter((id) => id !== activeVer?.id)
          .map((id) => existingVersions.find((v) => v.id === id))
          .filter((v): v is MangaPageVersion => !!v && !!v.outputPath)
          .slice(0, 2)
          .map((v) => ({ label: `v${v.versionNumber}`, path: v.outputPath }));

        const pinsSnapshot = (page.revisionPins || []).map((p) => ({ ...p }));

        try {
          const result = await this.bridge.mangaColorizePage({
            chapterId: ch.id,
            pageId: page.id,
            sourcePath: page.sourcePath,
            seriesId: ch.seriesId,
            provider: settings.provider,
            openRouterModel: settings.openRouterModel,
            localEndpoint: settings.localEndpoint,
            localScriptPath: settings.localScriptPath,
            styleName: preset.name,
            stylePrompt: preset.prompt,
            customPrompt: settings.customPrompt,
            customPromptRefPath: settings.customPromptRefPath,
            preserveSpeechBubbles: settings.preserveSpeechBubbles,
            preserveLineArt: settings.preserveLineArt,
            characters: enabledChars,
            // Only send previous page ref when generating fresh from original; during revisions it hurts consistency
            previousColorizedPath:
              effectiveBaseMode === 'original' ? previousColorizedPath : undefined,
            baseMode: effectiveBaseMode,
            baseVersionPath: effectiveBaseMode !== 'original' ? activeBasePath : undefined,
            extraVersionRefPaths: extraVersionRefPaths.length > 0 ? extraVersionRefPaths : undefined,
            revisionPins: revisionPinsPayload.length > 0 ? revisionPinsPayload : undefined,
            inputMaxEdge: settings.inputMaxEdge
          });

          if (result.ragTrace) {
            this.ragTraceByPage.update((map) => ({
              ...map,
              [pageId]: result.ragTrace!
            }));
          }
          const outputUrl = this.bridge.getMediaUrl(result.outputPath);
          const nextVersionNumber =
            existingVersions.reduce((max, v) => Math.max(max, v.versionNumber), 0) + 1;
          const newVersion: MangaPageVersion = {
            id: makeId('ver'),
            versionNumber: nextVersionNumber,
            outputPath: result.outputPath,
            outputUrl,
            createdAt: new Date().toISOString(),
            styleName: preset.name,
            modelUsed: result.modelUsed,
            usage: result.usage,
            baseMode: effectiveBaseMode,
            parentVersionId: effectiveBaseMode !== 'original' ? activeVer?.id : undefined,
            pinsSnapshot: pinsSnapshot.length > 0 ? pinsSnapshot : undefined,
            customPromptSnapshot: settings.customPrompt?.trim() || undefined
          };

          this.setPageState(pageId, {
            status: 'done',
            colorizedPath: result.outputPath,
            colorizedUrl: outputUrl,
            versions: [...existingVersions, newVersion],
            activeVersionId: newVersion.id,
            revisionBaseMode: page.revisionBaseMode || 'hybrid',
            lastStyleName: preset.name,
            lastModelUsed: result.modelUsed,
            lastUsage: result.usage,
            errorMessage: undefined
          });
          if (result.usage) {
            this.updateActiveChapter((chapter) => {
              const prev = chapter.usageStats || {
                requestCount: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                costUsd: 0
              };
              return {
                ...chapter,
                usageStats: {
                  requestCount: prev.requestCount + 1,
                  promptTokens: prev.promptTokens + (result.usage.promptTokens || 0),
                  completionTokens: prev.completionTokens + (result.usage.completionTokens || 0),
                  totalTokens: prev.totalTokens + (result.usage.totalTokens || 0),
                  costUsd: prev.costUsd + (result.usage.costUsd || 0)
                }
              };
            });
          }
          if (result.providerUsed === 'openrouter') {
            void this.refreshCredits();
          }
          completedCount++;
        } catch (err) {
          const { message: msg, isAbort } = formatUserFacingError(err, 'Renklendirme başarısız oldu.');
          if (isAbort) {
            this.cancelRequested = true;
            this.setPageState(pageId, {
              status: page.status === 'processing' ? 'pending' : page.status,
              errorMessage: page.errorMessage
            });
            this.reportError(err, msg);
            break;
          }
          this.setPageState(pageId, {
            status: 'error',
            errorMessage: msg
          });
          this.errorMessage.set(`${page.fileName}: ${msg}`);
          if (this.cancelRequested) break;
        }
      }

      if (!this.cancelRequested && completedCount > 0) {
        this.showInfo(
          total === 1
            ? 'Sayfa başarıyla renklendirildi.'
            : `${completedCount}/${total} sayfa başarıyla renklendirildi.`
        );
      }
    } catch (error) {
      this.reportError(error, 'Renklendirme kuyruğu tamamlanamadı.');
    } finally {
      this.batchState.set({
        running: false,
        paused: false,
        currentIndex: 0,
        total: 0,
        currentPageName: '',
        label: '',
        progress: 0
      });
    }
  }

  private setPageState(pageId: string, patch: Partial<MangaPageItem>): void {
    this.updateActiveChapter((ch) => ({
      ...ch,
      pages: ch.pages.map((p) =>
        p.id === pageId
          ? {
              ...p,
              ...patch,
              updatedAt: new Date().toISOString()
            }
          : p
      )
    }));
  }

  // Export & Folders
  async exportActivePage(): Promise<void> {
    const page = this.activePage();
    if (!page?.colorizedPath) {
      this.errorMessage.set('Dışa aktarmak için önce aktif sayfayı renklendirin.');
      return;
    }
    try {
      const saved = await this.bridge.mangaExportPages(
        [{ fileName: page.fileName, sourcePath: page.colorizedPath }],
        this.activeChapter().name
      );
      if (saved) {
        this.showInfo(`Sayfa kaydedildi: ${saved}`);
      }
    } catch (err) {
      this.reportError(err, 'Dışa aktarma başarısız.');
    }
  }

  async exportAllColorized(): Promise<void> {
    const ready = this.pages()
      .map((p) => ({
        fileName: p.fileName,
        sourcePath: p.colorizedPath || (p.status === 'already-colored' ? p.sourcePath : '')
      }))
      .filter((p) => !!p.sourcePath);
    if (!ready.length) {
      this.errorMessage.set('Henüz renklendirilmiş veya zaten renkli sayfa yok.');
      return;
    }
    try {
      const saved = await this.bridge.mangaExportPages(ready, this.activeChapter().name);
      if (saved) {
        this.showInfo(`${ready.length} renkli sayfa dışa aktarıldı.`);
      }
    } catch (err) {
      this.reportError(err, 'Toplu dışa aktarma başarısız.');
    }
  }

  async exportChapterPdf(): Promise<void> {
    const list = this.pages();
    if (!list.length) {
      this.errorMessage.set('PDF oluşturmak için önce manga sayfaları ekleyin.');
      return;
    }
    // Use colorized version if ready, otherwise fall back to original page so full chapter PDF is never missing pages
    const items = list
      .map((p) => ({
        fileName: p.fileName,
        sourcePath: p.colorizedPath || p.sourcePath
      }))
      .filter((p) => !!p.sourcePath);

    if (!items.length) {
      this.errorMessage.set('PDF dışa aktarma için geçerli sayfa dosyası bulunamadı.');
      return;
    }

    try {
      const saved = await this.bridge.mangaExportPdf(items, `${this.activeChapter().name}_colorized`);
      if (saved) {
        this.showInfo(`PDF başarıyla kaydedildi (${items.length} sayfa): ${saved}`);
      }
    } catch (err) {
      this.reportError(err, 'PDF dışa aktarma başarısız.');
    }
  }

  async openOutputFolder(): Promise<void> {
    try {
      await this.bridge.mangaOpenFolder(this.activeChapterId());
    } catch (error) {
      this.reportError(error, 'Manga klasörü açılamadı.');
    }
  }
}
