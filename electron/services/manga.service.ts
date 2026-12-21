import { ipcMain } from 'electron';
import type { WebContents } from 'electron';
import { MangaColorizeService } from '../modules/manga/manga-colorize.service';
import { MangaIoService } from '../modules/manga/manga-io.service';
import type {
  MangaColorizeRequest,
  MangaColorizeResult,
  MangaExportPageItem,
  MangaLocalCheckResult,
  MangaProgressEvent,
  OpenRouterCreditsSummary,
  SelectedMangaImage
} from '../modules/manga/manga.types';
import { MangaVlmService } from '../modules/manga/manga-vlm.service';
import type { SeriesBrainService } from './series-brain.service';

export * from '../modules/manga/manga.types';

export class MangaService {
  private readonly io = new MangaIoService();
  private readonly colorize: MangaColorizeService;

  constructor(
    private readonly webContents: WebContents,
    seriesBrainService?: SeriesBrainService
  ) {
    const emitProgress = (event: MangaProgressEvent): void => this.emitProgress(event);
    const vlm = new MangaVlmService(emitProgress, seriesBrainService);
    this.colorize = new MangaColorizeService(this.io, vlm, emitProgress);
    this.initListeners();
  }

  public saveState(json: string): boolean {
    return this.io.saveState(json);
  }

  public loadState(): string | null {
    return this.io.loadState();
  }

  private initListeners(): void {
    ipcMain.handle(
      'manga:selectImages',
      (): SelectedMangaImage[] =>
        this.io.selectImages()
    );

    ipcMain.handle(
      'manga:selectFolder',
      (): SelectedMangaImage[] =>
        this.io.selectFolder()
    );

    ipcMain.handle(
      'manga:selectPdf',
      (): SelectedMangaImage | null =>
        this.io.selectPdf()
    );

    ipcMain.handle(
      'manga:saveExtractedPage',
      (_e, chapterId: string, fileName: string, base64Png: string): SelectedMangaImage =>
        this.io.saveExtractedPage(chapterId, fileName, base64Png)
    );

    ipcMain.handle(
      'manga:selectReferenceImage',
      (): SelectedMangaImage | null =>
        this.io.selectReferenceImage()
    );

    ipcMain.handle(
      'manga:selectLocalScript',
      (): string | null =>
        this.io.selectLocalScript()
    );

    ipcMain.handle(
      'manga:colorizePage',
      (_e, req: MangaColorizeRequest): Promise<MangaColorizeResult> =>
        this.colorize.colorizePage(req)
    );

    ipcMain.handle(
      'manga:cancelColorize',
      (): boolean =>
        this.colorize.cancelColorize()
    );

    ipcMain.handle(
      'manga:checkLocalBackend',
      (_e, endpoint?: string, scriptPath?: string): Promise<MangaLocalCheckResult> =>
        this.colorize.checkLocalBackend(endpoint, scriptPath)
    );

    ipcMain.handle(
      'manga:exportPages',
      (_e, pages: MangaExportPageItem[], defaultName?: string): Promise<string | null> =>
        this.io.exportPages(pages, defaultName)
    );

    ipcMain.handle(
      'manga:exportPdf',
      (_e, pages: MangaExportPageItem[], defaultName?: string): Promise<string | null> =>
        this.io.exportPdf(pages, defaultName)
    );

    ipcMain.handle(
      'manga:saveState',
      (_e, json: string): boolean =>
        this.saveState(json)
    );

    ipcMain.handle(
      'manga:loadState',
      (): string | null =>
        this.loadState()
    );

    ipcMain.handle(
      'manga:openFolder',
      (_e, chapterId?: string): Promise<boolean> =>
        this.io.openFolder(chapterId)
    );

    ipcMain.handle(
      'manga:getOpenRouterCredits',
      (): Promise<OpenRouterCreditsSummary> =>
        this.colorize.getOpenRouterCredits()
    );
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
}
