import { formatUserFacingError } from '../../../../shared/error-format';
import { Injectable, NgZone, inject, signal } from '@angular/core';
import { ElectronBridgeService } from './electron-bridge.service';
import type {
  SeriesProfile,
  SeriesRagHit,
  SeriesSummary,
  WikiSearchHit
} from '../../../../electron/services/series-brain.service';

export type SeriesBrainTab = 'wiki' | 'documents' | 'voiceMemory';

@Injectable({
  providedIn: 'root'
})
export class SeriesBrainStoreService {
  private readonly bridge = inject(ElectronBridgeService);
  private readonly zone = inject(NgZone);

  readonly seriesList = signal<SeriesSummary[]>([]);
  readonly activeSeries = signal<SeriesProfile | null>(null);
  readonly activeTab = signal<SeriesBrainTab>('wiki');
  readonly loading = signal<boolean>(false);
  readonly busyAction = signal<string>('');
  readonly statusMessage = signal<string>('');
  readonly errorMessage = signal<string>('');

  // Wiki search preview
  readonly wikiHits = signal<WikiSearchHit[]>([]);
  readonly wikiSearching = signal<boolean>(false);

  // LN RAG search
  readonly ragHits = signal<SeriesRagHit[]>([]);
  readonly ragSearching = signal<boolean>(false);

  // Series user notes
  readonly savingNotes = signal<boolean>(false);

  constructor() {
    this.bridge.onMcpSync((evt) => {
      if (evt.scope !== 'series') return;
      this.zone.run(() => {
        void this.refreshList(false);
        const targetId = evt.seriesId || this.activeSeries()?.id;
        if (targetId && (!this.activeSeries() || this.activeSeries()?.id === targetId)) {
          void this.selectSeries(targetId);
        }
        if (evt.reason) {
          this.statusMessage.set(`MCP: ${evt.reason}`);
        }
      });
    });
  }

  private reportError(error: unknown, fallback: string): void {
    const { message, isAbort } = formatUserFacingError(error, fallback);
    this.errorMessage.set(isAbort ? '' : message);
    if (isAbort) this.statusMessage.set(message);
  }

  getMediaUrl(filePath: string): string {
    return this.bridge.getMediaUrl(filePath);
  }

  getActiveSummary(): SeriesSummary | null {
    const id = this.activeSeries()?.id;
    if (!id) return null;
    return this.seriesList().find((s) => s.id === id) || null;
  }

  async refreshList(selectIfNone = true): Promise<void> {
    if (!this.bridge.isElectron) return;
    try {
      const list = await this.bridge.seriesList();
      this.seriesList.set(list);
      const cur = this.activeSeries();
      if (cur && list.some((s) => s.id === cur.id)) {
        return;
      }
      if (selectIfNone && list.length > 0) {
        await this.selectSeries(list[0].id);
      } else if (list.length === 0) {
        this.activeSeries.set(null);
        this.wikiHits.set([]);
      }
    } catch (err) {
      this.reportError(err, 'Seri listesi yüklenemedi.');
    }
  }

  async selectSeries(seriesId: string): Promise<void> {
    if (!seriesId) {
      this.activeSeries.set(null);
      this.wikiHits.set([]);
      return;
    }
    this.loading.set(true);
    this.errorMessage.set('');
    this.ragHits.set([]);
    try {
      const series = await this.bridge.seriesGet(seriesId);
      this.activeSeries.set(series);
      if (!series) {
        this.wikiHits.set([]);
        throw new Error('Seri profili bulunamadı veya okunamadı. Seri dosyasını kontrol edin.');
      }
      await this.searchWiki('', 'all');
    } catch (err) {
      this.reportError(err, 'Seri yüklenemedi.');
    } finally {
      this.loading.set(false);
    }
  }

  async createSeries(name: string, description = ''): Promise<SeriesProfile | null> {
    const clean = name.trim();
    if (!clean) return null;
    this.errorMessage.set('');
    try {
      const created = await this.bridge.seriesCreate(clean, description);
      this.activeSeries.set(created);
      this.wikiHits.set([]);
      await this.refreshList(false);
      this.statusMessage.set(`"${created.name}" serisi oluşturuldu.`);
      return created;
    } catch (err) {
      this.reportError(err, 'Seri oluşturulamadı.');
      return null;
    }
  }

  async deleteSeries(seriesId: string): Promise<void> {
    try {
      if (!(await this.bridge.seriesDelete(seriesId))) throw new Error('Silinecek seri bulunamadı. Listeyi yenileyin.');
      if (this.activeSeries()?.id === seriesId) {
        this.activeSeries.set(null);
        this.wikiHits.set([]);
      }
      await this.refreshList(true);
      this.statusMessage.set('Seri silindi.');
    } catch (err) {
      this.reportError(err, 'Seri silinemedi.');
    }
  }

  async saveNotes(notes: string): Promise<boolean> {
    const cur = this.activeSeries();
    if (!cur) return false;
    this.savingNotes.set(true);
    this.errorMessage.set('');
    try {
      const trimmed = notes.trim().slice(0, 2500) || undefined;
      const updated = await this.bridge.seriesUpdate({
        ...cur,
        notes: trimmed
      });
      this.activeSeries.set(updated);
      await this.refreshList(false);
      this.statusMessage.set(trimmed ? 'Seri notları kaydedildi.' : 'Seri notları temizlendi.');
      return true;
    } catch (err) {
      this.reportError(err, 'Seri notları kaydedilemedi.');
      return false;
    } finally {
      this.savingNotes.set(false);
    }
  }

  async selectWikiFile(): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesSelectWikiFile(cur.id);
      if (updated) {
        this.activeSeries.set(updated);
        await this.refreshList(false);
        await this.searchWiki('', 'all');
        this.statusMessage.set('Wiki JSONL dosyası bağlandı.');
      }
    } catch (err) {
      this.reportError(err, 'Wiki dosyası bağlanamadı.');
    }
  }

  async selectVisualCatalogDir(): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesSelectVisualCatalogDir(cur.id);
      if (updated) {
        this.activeSeries.set(updated);
        await this.refreshList(false);
        await this.searchWiki('', 'all');
        this.statusMessage.set('Görsel katalog klasörü bağlandı.');
      }
    } catch (err) {
      this.reportError(err, 'Görsel katalog bağlanamadı.');
    }
  }

  async searchWiki(
    query = '',
    type: 'all' | 'character' | 'location' = 'all'
  ): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    this.wikiSearching.set(true);
    try {
      const hits = await this.bridge.seriesSearchWiki(cur.id, query.trim(), type, 24);
      this.wikiHits.set(hits);
    } catch (err) {
      this.wikiHits.set([]);
      this.reportError(err, 'Wiki araması başarısız.');
    } finally {
      this.wikiSearching.set(false);
    }
  }

  async importDocument(volumeTag = ''): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    this.busyAction.set('Light Novel yükleniyor ve parçalara ayrılıyor...');
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesImportDocument(cur.id, volumeTag.trim() || undefined);
      if (updated) {
        this.activeSeries.set(updated);
        await this.refreshList(false);
        this.statusMessage.set('Light Novel indekslendi (BM25 RAG aktif).');
      }
    } catch (err) {
      this.reportError(err, 'Belge yüklenemedi.');
    } finally {
      this.busyAction.set('');
    }
  }

  async importDroppedDocuments(filePaths: string[], defaultVolumeTag = ''): Promise<void> {
    const cur = this.activeSeries();
    if (!cur || filePaths.length === 0) return;
    const supported = filePaths.filter((p) => /\.(epub|txt|pdf|md)$/i.test(p));
    if (supported.length === 0) {
      this.errorMessage.set('Desteklenen dosya bulunamadı (.epub, .txt, .pdf, .md).');
      return;
    }

    this.errorMessage.set('');
    let importedCount = 0;
    let latest: SeriesProfile | null = null;
    try {
      for (let i = 0; i < supported.length; i++) {
        const fp = supported[i];
        const fileName = fp.split(/[/\\]/).pop() || fp;
        const volMatch = fileName.match(/\b(?:vol(?:ume)?|cilt|v)[\s._-]*(\d{1,3})\b/i);
        const inferredVol = defaultVolumeTag.trim() || (volMatch ? `Vol ${volMatch[1]}` : '');
        this.busyAction.set(`Yükleniyor (${i + 1}/${supported.length}): ${fileName}...`);
        latest = await this.bridge.seriesImportDocument(cur.id, inferredVol || undefined, fp);
        if (latest) {
          this.activeSeries.set(latest);
          importedCount++;
        }
      }
      await this.refreshList(false);
      if (importedCount > 0) {
        this.statusMessage.set(`${importedCount} Light Novel belgesi indekslendi.`);
      }
    } catch (err) {
      this.reportError(err, 'Belge yüklenemedi.');
    } finally {
      this.busyAction.set('');
    }
  }

  async deleteDocument(docId: string): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    try {
      const updated = await this.bridge.seriesDeleteDocument(cur.id, docId);
      if (updated) {
        this.activeSeries.set(updated);
        await this.refreshList(false);
        this.statusMessage.set('Belge ve RAG parçaları silindi.');
      }
    } catch (err) {
      this.reportError(err, 'Belge silinemedi.');
    }
  }

  async embedIndex(): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    this.busyAction.set('Vektör embedding indeksi oluşturuluyor...');
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesEmbedIndex(cur.id);
      this.activeSeries.set(updated);
      await this.refreshList(false);
      this.statusMessage.set('Hibrit vektör indeksi güncel.');
    } catch (err) {
      this.reportError(err, 'Vektör indeksleme hatası.');
    } finally {
      this.busyAction.set('');
    }
  }

  async queryRag(query: string, volumeTag = ''): Promise<void> {
    const cur = this.activeSeries();
    if (!cur || !query.trim()) return;
    this.ragSearching.set(true);
    this.errorMessage.set('');
    try {
      const hits = await this.bridge.seriesQueryRag(
        cur.id,
        query.trim(),
        5,
        volumeTag.trim() || undefined
      );
      this.ragHits.set(hits);
    } catch (err) {
      this.ragHits.set([]);
      this.reportError(err, 'RAG araması başarısız.');
    } finally {
      this.ragSearching.set(false);
    }
  }
}
