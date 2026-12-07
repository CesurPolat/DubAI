import { Injectable, inject, signal } from '@angular/core';
import { ElectronBridgeService } from './electron-bridge.service';
import type {
  SeriesBible,
  SeriesCharacter,
  SeriesGlossaryItem,
  SeriesLocation,
  SeriesRagHit,
  SeriesSummary
} from '../../../../electron/services/series-brain.service';

export type SeriesBrainTab = 'characters' | 'glossary' | 'locations' | 'documents';

function makeLocalId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

@Injectable({
  providedIn: 'root'
})
export class SeriesBrainStoreService {
  private readonly bridge = inject(ElectronBridgeService);

  readonly seriesList = signal<SeriesSummary[]>([]);
  readonly activeSeries = signal<SeriesBible | null>(null);
  readonly activeTab = signal<SeriesBrainTab>('characters');
  readonly loading = signal<boolean>(false);
  readonly busyAction = signal<string>('');
  readonly statusMessage = signal<string>('');
  readonly errorMessage = signal<string>('');
  readonly ragHits = signal<SeriesRagHit[]>([]);
  readonly ragSearching = signal<boolean>(false);

  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  getMediaUrl(filePath: string): string {
    return this.bridge.getMediaUrl(filePath);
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
      }
    } catch (err) {
      this.errorMessage.set(`Seri listesi yüklenemedi: ${(err as Error).message}`);
    }
  }

  async selectSeries(seriesId: string): Promise<void> {
    if (!seriesId) {
      this.activeSeries.set(null);
      return;
    }
    this.loading.set(true);
    this.errorMessage.set('');
    this.ragHits.set([]);
    try {
      const bible = await this.bridge.seriesGet(seriesId);
      this.activeSeries.set(bible);
    } catch (err) {
      this.errorMessage.set(`Seri yüklenemedi: ${(err as Error).message}`);
    } finally {
      this.loading.set(false);
    }
  }

  async createSeries(name: string, description = ''): Promise<SeriesBible | null> {
    const clean = name.trim();
    if (!clean) return null;
    this.errorMessage.set('');
    try {
      const created = await this.bridge.seriesCreate(clean, description);
      this.activeSeries.set(created);
      await this.refreshList(false);
      this.statusMessage.set(`"${created.name}" serisi oluşturuldu.`);
      return created;
    } catch (err) {
      this.errorMessage.set(`Seri oluşturulamadı: ${(err as Error).message}`);
      return null;
    }
  }

  async deleteSeries(seriesId: string): Promise<void> {
    try {
      await this.bridge.seriesDelete(seriesId);
      if (this.activeSeries()?.id === seriesId) {
        this.activeSeries.set(null);
      }
      await this.refreshList(true);
      this.statusMessage.set('Seri silindi.');
    } catch (err) {
      this.errorMessage.set(`Seri silinemedi: ${(err as Error).message}`);
    }
  }

  mutateActiveSeries(updater: (bible: SeriesBible) => SeriesBible): void {
    const cur = this.activeSeries();
    if (!cur) return;
    const next = updater(cur);
    this.activeSeries.set(next);
    this.scheduleSave(next);
  }

  private scheduleSave(bible: SeriesBible): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try {
        await this.bridge.seriesUpdate(bible);
        await this.refreshList(false);
      } catch (err) {
        this.errorMessage.set(`Kaydetme hatası: ${(err as Error).message}`);
      }
    }, 350);
  }

  // Character CRUD
  addCharacter(name = 'Yeni Karakter'): SeriesCharacter | null {
    const cur = this.activeSeries();
    if (!cur) return null;
    const chr: SeriesCharacter = {
      id: makeLocalId('chr'),
      name,
      aliases: [],
      gender: 'unknown',
      ageGroup: 'adult',
      personality: '',
      speechStyle: '',
      relations: [],
      visual: {},
      preferredVoice: '',
      refImagePaths: []
    };
    this.mutateActiveSeries((b) => ({ ...b, characters: [chr, ...b.characters] }));
    return chr;
  }

  updateCharacter(charId: string, patch: Partial<SeriesCharacter>): void {
    this.mutateActiveSeries((b) => ({
      ...b,
      characters: b.characters.map((c) => (c.id === charId ? { ...c, ...patch } : c))
    }));
  }

  deleteCharacter(charId: string): void {
    this.mutateActiveSeries((b) => ({
      ...b,
      characters: b.characters.filter((c) => c.id !== charId)
    }));
  }

  async addCharacterRefImage(charId: string): Promise<void> {
    const cur = this.activeSeries();
    if (!cur) return;
    try {
      const imgPath = await this.bridge.seriesImportRefImage(cur.id);
      if (!imgPath) return;
      this.mutateActiveSeries((b) => ({
        ...b,
        characters: b.characters.map((c) =>
          c.id === charId ? { ...c, refImagePaths: [...c.refImagePaths, imgPath] } : c
        )
      }));
      this.statusMessage.set('Karakter referans görseli eklendi.');
    } catch (err) {
      this.errorMessage.set(`Görsel eklenemedi: ${(err as Error).message}`);
    }
  }

  removeCharacterRefImage(charId: string, imgPath: string): void {
    this.mutateActiveSeries((b) => ({
      ...b,
      characters: b.characters.map((c) =>
        c.id === charId
          ? { ...c, refImagePaths: c.refImagePaths.filter((p) => p !== imgPath) }
          : c
      )
    }));
  }

  // Glossary CRUD
  addGlossaryItem(sourceTerm: string, targetTerm: string, category: SeriesGlossaryItem['category'] = 'skill', note = ''): void {
    const src = sourceTerm.trim();
    const tgt = targetTerm.trim();
    if (!src || !tgt) return;
    const item: SeriesGlossaryItem = {
      id: makeLocalId('gls'),
      sourceTerm: src,
      targetTerm: tgt,
      category,
      note: note.trim() || undefined
    };
    this.mutateActiveSeries((b) => ({ ...b, glossary: [item, ...b.glossary] }));
  }

  deleteGlossaryItem(id: string): void {
    this.mutateActiveSeries((b) => ({
      ...b,
      glossary: b.glossary.filter((g) => g.id !== id)
    }));
  }

  // Location CRUD
  addLocation(name: string, visualAtmosphere: string, paletteNotes = ''): void {
    const clean = name.trim();
    if (!clean) return;
    const loc: SeriesLocation = {
      id: makeLocalId('loc'),
      name: clean,
      visualAtmosphere: visualAtmosphere.trim(),
      paletteNotes: paletteNotes.trim() || undefined
    };
    this.mutateActiveSeries((b) => ({ ...b, locations: [loc, ...b.locations] }));
  }

  deleteLocation(id: string): void {
    this.mutateActiveSeries((b) => ({
      ...b,
      locations: b.locations.filter((l) => l.id !== id)
    }));
  }

  // LN Document & RAG Actions
  async importDocument(volumeTag = ''): Promise<void> {
    const cur = this.activeSeries();
    if (!cur || this.busyAction()) return;
    this.busyAction.set('Light Novel yükleniyor ve parçalanıyor...');
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesImportDocument(cur.id, volumeTag);
      if (updated) {
        this.activeSeries.set(updated);
        await this.refreshList(false);
        this.statusMessage.set('Light Novel belgesi başarıyla indekslendi (BM25 RAG hazır).');
      }
    } catch (err) {
      this.errorMessage.set(`Belge yükleme hatası: ${(err as Error).message}`);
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
        this.statusMessage.set('Belge ve parçaları silindi.');
      }
    } catch (err) {
      this.errorMessage.set(`Belge silinemedi: ${(err as Error).message}`);
    }
  }

  async embedIndex(): Promise<void> {
    const cur = this.activeSeries();
    if (!cur || this.busyAction()) return;
    this.busyAction.set('LN vektör embedding indeksi oluşturuluyor...');
    this.errorMessage.set('');
    try {
      const updated = await this.bridge.seriesEmbedIndex(cur.id);
      this.activeSeries.set(updated);
      await this.refreshList(false);
      this.statusMessage.set('Hibrit RAG (BM25 + Vektör Embedding) hazır!');
    } catch (err) {
      this.errorMessage.set(`Embedding hatası: ${(err as Error).message}`);
    } finally {
      this.busyAction.set('');
    }
  }

  async extractBibleFromLn(docId?: string): Promise<void> {
    const cur = this.activeSeries();
    if (!cur || this.busyAction()) return;
    this.busyAction.set('LN analiz ediliyor: karakterler, renkler ve sözlük çıkarılıyor...');
    this.errorMessage.set('');
    try {
      const res = await this.bridge.seriesExtractBibleFromLn(cur.id, docId);
      this.activeSeries.set(res.bible);
      await this.refreshList(false);
      this.statusMessage.set(
        `LN analizi tamamlandı: +${res.addedCharacters} karakter, +${res.addedGlossary} sözlük terimi, +${res.addedLocations} mekan eklendi.`
      );
    } catch (err) {
      this.errorMessage.set(`Otomatik çıkarma hatası: ${(err as Error).message}`);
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
      const hits = await this.bridge.seriesQueryRag(cur.id, query.trim(), 5, volumeTag || undefined);
      this.ragHits.set(hits);
    } catch (err) {
      this.errorMessage.set(`RAG arama hatası: ${(err as Error).message}`);
    } finally {
      this.ragSearching.set(false);
    }
  }
}
