import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../../services/config.service';
import { writeTextAtomically } from '../atomic-file';
import { makeId } from './series-brain.utils';
import {
  normalizeSeriesNotes,
  type SeriesProfile,
  type WikiNodeSummary,
  type SeriesSummary
} from './series-brain.types';

export class SeriesRegistry {
  constructor(private readonly invalidateWikiCaches: (seriesId: string) => void) {}

  private getVideosRoot(): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  getRootDir(): string {
    const dir = path.join(this.getVideosRoot(), '.dubai-work', '_series_brain');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private resolveSeriesDir(seriesId: string): string {
    return path.join(this.getRootDir(), seriesId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  }

  getSeriesDir(seriesId: string): string {
    const dir = this.resolveSeriesDir(seriesId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getSeriesPath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'series.json');
  }

  private normalizeSeriesProfile(raw: Partial<SeriesProfile>): SeriesProfile {
    const now = Date.now();
    const notes = normalizeSeriesNotes(raw.notes);
    return {
      id: raw.id || makeId('ser'),
      name: (raw.name || '').trim() || 'Yeni Seri',
      description: (raw.description || '').trim() || undefined,
      ...(notes ? { notes } : {}),
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || raw.createdAt || now,
      documents: Array.isArray(raw.documents) ? raw.documents.filter((doc) =>
        doc && typeof doc.id === 'string' && typeof doc.title === 'string' &&
        (doc.volumeTag === undefined || typeof doc.volumeTag === 'string')
      ) : [],
      ...(raw.visualCatalog && typeof raw.visualCatalog.rootDir === 'string' &&
        typeof raw.visualCatalog.manifestPath === 'string' &&
        (raw.visualCatalog.wikiJsonlPath === undefined || typeof raw.visualCatalog.wikiJsonlPath === 'string')
        ? { visualCatalog: raw.visualCatalog } : {})
    };
  }

  private readSeriesFromDir(dirPath: string): SeriesProfile | null {
    const seriesPath = path.join(dirPath, 'series.json');
    if (fs.existsSync(seriesPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(seriesPath, 'utf-8'));
        if (typeof raw?.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string') {
          throw new SyntaxError('Expected series ID and name');
        }
        return this.normalizeSeriesProfile(raw);
      } catch (error) {
        console.warn('[SeriesBrain] Could not load series profile', seriesPath, error);
        return null;
      }
    }
    const legacyPath = path.join(dirPath, 'bible.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const migrated = this.normalizeSeriesProfile(
          JSON.parse(fs.readFileSync(legacyPath, 'utf-8')) as Partial<SeriesProfile>
        );
        writeTextAtomically(seriesPath, JSON.stringify(migrated, null, 2));
        return migrated;
      } catch (error) {
        console.warn('[SeriesBrain] Could not migrate legacy series profile', legacyPath, error);
        return null;
      }
    }
    return null;
  }

  listSeries(loadWikiGraph: (series: SeriesProfile) => ReadonlyMap<string, WikiNodeSummary>): SeriesSummary[] {
    const root = this.getRootDir();
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const list: SeriesSummary[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const series = this.readSeriesFromDir(path.join(root, ent.name));
      if (!series) continue;
      try {
        const wikiNodes = loadWikiGraph(series);
        let wikiCharacterCount = 0;
        let wikiLocationCount = 0;
        for (const node of wikiNodes.values()) {
          if (node.isCharacter) wikiCharacterCount++;
          else if (node.isLocation) wikiLocationCount++;
        }
        const totalChunks = (series.documents || []).reduce((sum, d) => sum + (d.chunkCount || 0), 0);
        const embeddedChunks = (series.documents || []).reduce(
          (sum, d) => sum + (d.embeddedCount || 0),
          0
        );
        list.push({
          id: series.id,
          name: series.name,
          description: series.description,
          hasNotes: Boolean(series.notes),
          wikiCharacterCount,
          wikiLocationCount,
          hasWiki: Boolean(series.visualCatalog?.wikiJsonlPath && fs.existsSync(series.visualCatalog.wikiJsonlPath)),
          hasVisualCatalog: Boolean(
            series.visualCatalog?.manifestPath &&
              series.visualCatalog?.rootDir &&
              fs.existsSync(series.visualCatalog.manifestPath)
          ),
          documentCount: series.documents?.length || 0,
          totalChunks,
          embeddedChunks,
          updatedAt: series.updatedAt || series.createdAt || 0
        });
      } catch (error) {
        console.warn('[SeriesBrain] Could not summarize series', series.id, error);
      }
    }

    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSeries(seriesId: string): SeriesProfile | null {
    if (!seriesId) return null;
    const dir = this.resolveSeriesDir(seriesId);
    if (!fs.existsSync(dir)) return null;
    return this.readSeriesFromDir(dir);
  }

  createSeries(name: string, description?: string): SeriesProfile {
    const cleanName = (name || '').trim() || 'Yeni Seri';
    const now = Date.now();
    const series: SeriesProfile = {
      id: makeId('ser'),
      name: cleanName,
      description: (description || '').trim() || undefined,
      createdAt: now,
      updatedAt: now,
      documents: []
    };
    this.saveSeries(series);
    return series;
  }

  saveSeries(series: SeriesProfile): SeriesProfile {
    const next: SeriesProfile = {
      ...this.normalizeSeriesProfile(series),
      updatedAt: Date.now()
    };
    writeTextAtomically(this.getSeriesPath(next.id), JSON.stringify(next, null, 2));
    this.invalidateWikiCaches(next.id);
    return next;
  }

  deleteSeries(seriesId: string): boolean {
    if (!seriesId) return false;
    const dir = this.resolveSeriesDir(seriesId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.invalidateWikiCaches(seriesId);
      return true;
    }
    return false;
  }
}
