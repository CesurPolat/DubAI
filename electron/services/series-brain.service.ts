import { ipcMain, type WebContents } from 'electron';
import { EpisodeContextService } from '../modules/series-brain/episode-context.service';
import { LnRagService } from '../modules/series-brain/ln-rag.service';
import { SeriesRegistry } from '../modules/series-brain/series-registry';
import { SeriesPromptContextService } from '../modules/series-brain/series-prompt-context.service';
import { SeriesWikiService } from '../modules/series-brain/wiki.service';
import { SERIES_NOTES_MAX_CHARS } from '../modules/series-brain/series-brain.types';
import type { LlmTraceRagInfo } from './llm-trace.service';
import type {
  SeriesProfile,
  WikiSearchHit,
  SeriesSummary,
  SeriesRagHit,
  SeriesAnimeTranslationContext,
  WikiEpisodeBlueprint,
  EpisodeSharedContext,
  ResolveEpisodeContextRequest,
  MangaDetectedSceneHint,
  SeriesVisualCatalogHit,
  SeriesMangaContext
} from '../modules/series-brain/series-brain.types';

export * from '../modules/series-brain/series-brain.types';

export class SeriesBrainService {
  private readonly registry: SeriesRegistry;
  private readonly wiki: SeriesWikiService;
  private readonly rag: LnRagService;
  private readonly episode: EpisodeContextService;
  private readonly promptContext: SeriesPromptContextService;

  constructor(webContents?: WebContents) {
    this.registry = new SeriesRegistry((seriesId) => this.wiki.invalidateCatalogCaches(seriesId));
    this.wiki = new SeriesWikiService(this.registry);
    this.rag = new LnRagService(this.registry, webContents);
    this.episode = new EpisodeContextService(this.registry, this.wiki, this.rag);
    this.promptContext = new SeriesPromptContextService(this.registry, this.wiki, this.rag);
    this.initListeners();
  }

  private initListeners(): void {
    ipcMain.handle('seriesList', () => this.listSeries());
    ipcMain.handle('seriesGet', (_e, seriesId: string) => this.getSeries(seriesId));
    ipcMain.handle('seriesCreate', (_e, name: string, description?: string) =>
      this.createSeries(name, description)
    );
    ipcMain.handle('seriesUpdate', (_e, series: SeriesProfile) => this.saveSeries(series));
    ipcMain.handle('seriesDelete', (_e, seriesId: string) => this.deleteSeries(seriesId));
    ipcMain.handle('seriesSelectWikiFile', (_e, seriesId: string) =>
      this.selectWikiFile(seriesId)
    );
    ipcMain.handle('seriesSelectVisualCatalogDir', (_e, seriesId: string) =>
      this.selectVisualCatalogDir(seriesId)
    );
    ipcMain.handle(
      'seriesSearchWiki',
      (_e, seriesId: string, query?: string, type?: 'all' | 'character' | 'location', limit?: number) =>
        this.searchWiki(seriesId, query || '', type || 'all', limit ?? 24)
    );
    ipcMain.handle(
      'seriesImportDocument',
      (_e, seriesId: string, volumeTag?: string, filePath?: string) =>
        this.importDocument(seriesId, volumeTag, filePath)
    );
    ipcMain.handle('seriesDeleteDocument', (_e, seriesId: string, docId: string) =>
      this.deleteDocument(seriesId, docId)
    );
    ipcMain.handle('seriesEmbedIndex', (_e, seriesId: string) => this.embedSeriesIndex(seriesId));
    ipcMain.handle(
      'seriesQueryRag',
      (_e, seriesId: string, query: string, topK?: number, volumeTag?: string) =>
        this.queryRag(seriesId, query, topK ?? 5, volumeTag)
    );
    ipcMain.handle('seriesListWikiEpisodes', (_e, seriesId: string) =>
      this.listWikiEpisodes(seriesId)
    );
    ipcMain.handle(
      'seriesResolveEpisodeContext',
      (_e, req: ResolveEpisodeContextRequest) => this.resolveEpisodeSharedContext(req)
    );
    ipcMain.handle('seriesGetCachedEpisodeContext', (_e, projectId: string) =>
      this.getCachedEpisodeSharedContext(projectId)
    );
    ipcMain.handle('seriesClearCachedEpisodeContext', (_e, projectId: string) =>
      this.clearCachedEpisodeSharedContext(projectId)
    );
  }

  listSeries(): SeriesSummary[] {
    return this.registry.listSeries((series) => this.wiki.loadWikiGraph(series));
  }

  getSeries(seriesId: string): SeriesProfile | null {
    return this.registry.getSeries(seriesId);
  }

  createSeries(name: string, description?: string): SeriesProfile {
    return this.registry.createSeries(name, description);
  }

  saveSeries(series: SeriesProfile): SeriesProfile {
    return this.registry.saveSeries(series);
  }

  appendSeriesNote(seriesId: string, note: string): void {
    const series = this.getSeries(seriesId);
    if (!series) throw new Error('PIPELINE_SERIES_REQUIRED');
    const clean = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/^[-*•]\s+/, '');
    const key = (value: string) => clean(value).toLowerCase().replace(/i\u0307/g, 'i');
    const line = clean(note);
    if (!line || series.notes?.split(/\r?\n/).some((existing) => key(existing) === key(line))) return;
    const notes = [series.notes, line].filter(Boolean).join('\n');
    if (notes.length > SERIES_NOTES_MAX_CHARS) throw new Error('PIPELINE_SERIES_NOTES_FULL');
    this.saveSeries({ ...series, notes });
  }

  deleteSeries(seriesId: string): boolean {
    return this.registry.deleteSeries(seriesId);
  }

  async selectWikiFile(seriesId: string): Promise<SeriesProfile | null> {
    return this.wiki.selectWikiFile(seriesId);
  }

  async selectVisualCatalogDir(seriesId: string): Promise<SeriesProfile | null> {
    return this.wiki.selectVisualCatalogDir(seriesId);
  }

  searchWiki(
    seriesId: string,
    query = '',
    type: 'all' | 'character' | 'location' = 'all',
    limit = 24
  ): WikiSearchHit[] {
    return this.wiki.searchWiki(seriesId, query, type, limit);
  }

  async importDocument(
    seriesId: string,
    volumeTag?: string,
    providedPath?: string
  ): Promise<SeriesProfile | null> {
    return this.rag.importDocument(seriesId, volumeTag, providedPath);
  }

  deleteDocument(seriesId: string, docId: string): SeriesProfile | null {
    return this.rag.deleteDocument(seriesId, docId);
  }

  async embedSeriesIndex(seriesId: string): Promise<SeriesProfile> {
    return this.rag.embedSeriesIndex(seriesId);
  }

  async queryRag(
    seriesId: string,
    query: string,
    topK = 4,
    volumeTag?: string,
    signal?: AbortSignal
  ): Promise<SeriesRagHit[]> {
    if (!this.registry.getSeries(seriesId)) throw new Error('Seri profili bulunamadı veya okunamadı.');
    return this.rag.queryRag(seriesId, query, topK, volumeTag, { requireHealthyIndex: true, signal });
  }

  buildAnimeCastContext(seriesId: string): Array<{
    name: string;
    aliases: string[];
    gender: 'female' | 'male' | 'unknown';
    ageGroup: string;
    personality?: string;
    speechStyle?: string;
    preferredVoice?: string;
  }> {
    return this.wiki.buildAnimeCastContext(seriesId);
  }

  buildMangaSceneHints(seriesId: string): {
    seriesName: string;
    castList: string;
    locList: string;
  } | null {
    return this.wiki.buildMangaSceneHints(seriesId);
  }

  async buildAnimeTranslationContextWithTrace(
    seriesId: string,
    batchText: string,
    speakerNames: string[],
    volumeTag?: string
  ): Promise<{ context: SeriesAnimeTranslationContext | null; ragTrace: LlmTraceRagInfo }> {
    return this.promptContext.buildAnimeTranslationContextWithTrace(
      seriesId, batchText, speakerNames, volumeTag
    );
  }

  async buildAnimeTranslationContext(
    seriesId: string,
    batchText: string,
    speakerNames: string[],
    volumeTag?: string
  ): Promise<SeriesAnimeTranslationContext | null> {
    return this.promptContext.buildAnimeTranslationContext(
      seriesId, batchText, speakerNames, volumeTag
    );
  }

  searchVisualCatalog(
    seriesId: string,
    queryTerms: string[],
    maxResults = 3,
    preferGroup?: 'portrait' | 'location' | 'scene'
  ): SeriesVisualCatalogHit[] {
    return this.wiki.searchVisualCatalog(seriesId, queryTerms, maxResults, preferGroup);
  }

  async buildMangaColorizeContext(
    seriesId: string,
    queryHint: string,
    existingChapterCharNames: string[] = [],
    volumeTag?: string,
    detectedScene?: MangaDetectedSceneHint | null,
    signal?: AbortSignal
  ): Promise<SeriesMangaContext | null> {
    return this.promptContext.buildMangaColorizeContext(
      seriesId, queryHint, existingChapterCharNames, volumeTag, detectedScene, signal
    );
  }

  getCachedEpisodeSharedContext(projectId: string): EpisodeSharedContext | null {
    return this.episode.getCachedEpisodeSharedContext(projectId);
  }

  clearCachedEpisodeSharedContext(projectId: string): boolean {
    return this.episode.clearCachedEpisodeSharedContext(projectId);
  }

  listWikiEpisodes(seriesId: string): WikiEpisodeBlueprint[] {
    return this.wiki.listWikiEpisodes(seriesId);
  }

  guessEpisodeKeyFromName(name: string): string | null {
    return this.episode.guessEpisodeKeyFromName(name);
  }

  async resolveEpisodeSharedContext(
    req: ResolveEpisodeContextRequest
  ): Promise<EpisodeSharedContext | null> {
    return this.episode.resolveEpisodeSharedContext(req);
  }
}
