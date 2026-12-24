import { app, dialog, nativeImage, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument } from 'pdf-lib';
import { ConfigService } from '../../services/config.service';
import { writeTextAtomically } from '../atomic-file';
import { IMAGE_EXTENSIONS, MIME_BY_EXT } from './manga.types';
import type { MangaColorizeRequest, MangaExportPageItem, SelectedMangaImage } from './manga.types';

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function isMangaWorkspace(workspace: unknown): boolean {
  const chapters = (workspace as { chapters?: unknown } | null)?.chapters;
  return Array.isArray(chapters) && chapters.every((chapter) =>
    typeof chapter?.id === 'string' && typeof chapter.name === 'string' &&
    (chapter.pages == null || (Array.isArray(chapter.pages) && chapter.pages.every((page: { id?: unknown } | null) =>
      typeof page?.id === 'string'
    ))) &&
    (chapter.characters == null || (Array.isArray(chapter.characters) && chapter.characters.every((character: { name?: unknown } | null) =>
      typeof character?.name === 'string'
    )))
  );
}

export function requireMangaPageImage(filePath: string, fileName?: string): void {
  if (!filePath || !fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
    const page = fileName || (filePath && path.basename(filePath));
    throw new Error(`${page ? `"${page}" manga sayfası` : 'Kaynak manga sayfası'} diskte bulunamadı. Görseli yeniden içe aktarın.`);
  }
  fs.accessSync(filePath, fs.constants.R_OK);
}

export class MangaIoService {
  private getMangaRootDir(): string {
    const baseDir = ConfigService.get('videosDirectory') || app.getPath('userData');
    const dir = path.join(baseDir, 'DubAI-Manga');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  public getChapterColorizedDir(chapterId: string): string {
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

  public selectImages(): SelectedMangaImage[] {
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

  public selectPdf(): SelectedMangaImage | null {
    const files = dialog.showOpenDialogSync({
      title: 'Manga PDF Dosyası Seç',
      properties: ['openFile'],
      filters: [{ name: 'PDF Dosyası', extensions: ['pdf'] }]
    });
    if (!files || files.length === 0) return null;
    return this.toSelectedImage(files[0]);
  }

  public saveExtractedPage(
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

  public selectFolder(): SelectedMangaImage[] {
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

  public selectReferenceImage(): SelectedMangaImage | null {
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

  public selectLocalScript(): string | null {
    const files = dialog.showOpenDialogSync({
      title: 'Lokal Python Renklendirme Scripti Seç (.py)',
      properties: ['openFile'],
      filters: [{ name: 'Python Script', extensions: ['py'] }]
    });
    return files?.[0] || null;
  }

  public saveState(json: string): boolean {
    try {
      if (!isMangaWorkspace(JSON.parse(json))) return false;
      writeTextAtomically(this.getStateFilePath(), json);
      return true;
    } catch (error) {
      console.error('[Manga] Could not save workspace', error);
      return false;
    }
  }

  public loadState(): string | null {
    const p = this.getStateFilePath();
    try {
      const raw = fs.readFileSync(p, 'utf-8');
      const workspace = JSON.parse(raw);
      if (!isMangaWorkspace(workspace)) throw new SyntaxError('Invalid manga workspace');
      return raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (error instanceof SyntaxError) {
        console.warn('[Manga] Ignoring damaged workspace file', p, error.message);
        return null;
      }
      throw error;
    }
  }

  public async openFolder(chapterId?: string): Promise<boolean> {
    const target = chapterId ? this.getChapterColorizedDir(chapterId) : this.getMangaRootDir();
    const error = await shell.openPath(target);
    if (error) throw new Error('Manga klasörü açılamadı. Klasör yolunu ve erişim izinlerini kontrol edin.');
    return true;
  }

  public async exportPages(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    if (!pages || pages.length === 0) return null;
    for (const page of pages) requireMangaPageImage(page.sourcePath, page.fileName);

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
      const ext = path.extname(p.sourcePath) || '.png';
      const base = path.basename(p.fileName, path.extname(p.fileName));
      const num = String(idx + 1).padStart(3, '0');
      const target = path.join(exportDir, `${num}_${base}_colorized${ext}`);
      fs.copyFileSync(p.sourcePath, target);
    });

    await shell.openPath(exportDir);
    return exportDir;
  }

  public async exportPdf(
    pages: MangaExportPageItem[],
    defaultName?: string
  ): Promise<string | null> {
    if (!pages || pages.length === 0) return null;
    for (const page of pages) requireMangaPageImage(page.sourcePath, page.fileName);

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
}

export function resolveEffectiveBase(req: MangaColorizeRequest): {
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

export function prepareImageForApi(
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

export function fileToDataUrl(filePath: string, maxEdge?: number): string {
  const prepared = prepareImageForApi(filePath, maxEdge);
  return `data:${prepared.mime};base64,${prepared.buffer.toString('base64')}`;
}
