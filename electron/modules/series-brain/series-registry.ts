import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../../services/config.service';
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

  getSeriesDir(seriesId: string): string {
    const safe = seriesId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(this.getRootDir(), safe);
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
      documents: Array.isArray(raw.documents) ? raw.documents : [],
      ...(raw.visualCatalog ? { visualCatalog: raw.visualCatalog } : {})
    };
  }

  private readSeriesFromDir(dirPath: string): SeriesProfile | null {
    const seriesPath = path.join(dirPath, 'series.json');
    if (fs.existsSync(seriesPath)) {
      try {
        return this.normalizeSeriesProfile(
          JSON.parse(fs.readFileSync(seriesPath, 'utf-8')) as Partial<SeriesProfile>
        );
      } catch {
        return null;
      }
    }
    const legacyPath = path.join(dirPath, 'bible.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const migrated = this.normalizeSeriesProfile(
          JSON.parse(fs.readFileSync(legacyPath, 'utf-8')) as Partial<SeriesProfile>
        );
        fs.writeFileSync(seriesPath, JSON.stringify(migrated, null, 2), 'utf-8');
        return migrated;
      } catch {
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
      } catch {
        // skip corrupted entry
      }
    }

    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSeries(seriesId: string): SeriesProfile | null {
    if (!seriesId) return null;
    const dir = path.join(this.getRootDir(), seriesId.replace(/[^a-zA-Z0-9_-]/g, '_'));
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
    fs.writeFileSync(this.getSeriesPath(next.id), JSON.stringify(next, null, 2), 'utf-8');
    this.invalidateWikiCaches(next.id);
    return next;
  }

  deleteSeries(seriesId: string): boolean {
    if (!seriesId) return false;
    const dir = this.getSeriesDir(seriesId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.invalidateWikiCaches(seriesId);
      return true;
    }
    return false;
  }
}
