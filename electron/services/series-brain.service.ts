import { app, dialog, ipcMain, WebContents } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from './config.service';
import { estimateLlmCostUsd, usageLedger } from './usage-ledger.service';
import type { LlmTraceRagInfo } from './llm-trace.service';

export interface SeriesDocumentMeta {
  id: string;
  fileName: string;
  title: string;
  volumeTag?: string;
  ext: string;
  charCount: number;
  chunkCount: number;
  embeddedCount: number;
  addedAt: number;
}

export interface SeriesVisualCatalogConfig {
  rootDir: string;
  manifestPath: string;
  wikiJsonlPath?: string;
}

export interface SeriesProfile {
  id: string;
  name: string;
  description?: string;
  createdAt: number;
  updatedAt: number;
  documents: SeriesDocumentMeta[];
  visualCatalog?: SeriesVisualCatalogConfig;
}

export interface WikiNodeSummary {
  title: string;
  aliases: string[];
  gender: 'female' | 'male' | 'unknown';
  isCharacter: boolean;
  isLocation: boolean;
  appearance: string;
  personality: string;
  summary: string;
  relations: Array<{ targetTitle: string; relationLabel: string }>;
}

export interface WikiSearchHit {
  title: string;
  aliases: string[];
  gender: 'female' | 'male' | 'unknown';
  type: 'character' | 'location' | 'other';
  appearance: string;
  personality: string;
  summary: string;
  relations: Array<{ targetTitle: string; relationLabel: string }>;
  refImagePath?: string;
}

export interface SeriesSummary {
  id: string;
  name: string;
  description?: string;
  wikiCharacterCount: number;
  wikiLocationCount: number;
  hasWiki: boolean;
  hasVisualCatalog: boolean;
  documentCount: number;
  totalChunks: number;
  embeddedChunks: number;
  updatedAt: number;
}

export interface SeriesRagChunk {
  id: string;
  docId: string;
  docTitle: string;
  volumeTag?: string;
  chunkIndex: number;
  text: string;
  embedding?: number[];
}

export interface SeriesRagHit {
  chunkId: string;
  docId: string;
  docTitle: string;
  volumeTag?: string;
  text: string;
  score: number;
  mode: 'hybrid' | 'bm25';
}

export interface SeriesAnimeTranslationContext {
  seriesName: string;
  characters: Array<{
    name: string;
    gender: string;
    personality?: string;
    summary?: string;
    relations?: Array<{ targetName: string; relation: string }>;
  }>;
  ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }>;
}

export interface WikiEpisodeChapterSpec {
  volumeNum?: number;
  volumeTagHint?: string;
  chapters: Array<{
    type: 'prologue' | 'chapter' | 'side' | 'extra' | 'interlude' | 'epilogue';
    num?: number;
    label: string;
  }>;
}

export interface WikiEpisodeBlueprint {
  key: string;
  season: number;
  episode: number;
  title: string;
  adaptationRaw: string;
  volumeTags: string[];
  chapterSpecs: WikiEpisodeChapterSpec[];
  plot: string;
  characters: string[];
}

export interface EpisodeLnSpan {
  docId: string;
  docTitle: string;
  volumeTag?: string;
  startChunk: number;
  endChunk: number;
  chunkCount: number;
  hitCount: number;
  avgScore: number;
  kind: 'wiki-chapter' | 'primary-span' | 'secondary-span';
}

export interface EpisodeSharedContext {
  version: 1;
  createdAt: number;
  seriesId: string;
  seriesName: string;
  projectId: string;
  episodeKey?: string;
  episodeTitle?: string;
  volumeTag?: string;
  mode: 'wiki-chapter' | 'episode-span' | 'no-hit';
  confidence: number;
  adaptationRaw?: string;
  plot?: string;
  episodeCharacters: Array<{
    name: string;
    gender: string;
    personality?: string;
    summary?: string;
    relations?: Array<{ targetName: string; relation: string }>;
  }>;
  lnSpans: EpisodeLnSpan[];
  lnContextText: string;
  estimatedTokens: number;
  probeCount: number;
  probeHits: number;
  fingerprint: string;
}

export interface ResolveEpisodeContextRequest {
  projectId: string;
  projectName?: string;
  seriesId: string;
  episodeKey?: string;
  volumeTag?: string;
  originalLines: string[];
  forceRefresh?: boolean;
  episodeTokenBudget?: number;
  clusterMaxGapChunks?: number;
  clusterMinProbeVotes?: number;
}

export interface MangaDetectedSceneHint {
  characters?: string[];
  relationClues?: string[];
  location?: string;
  visualKeywords?: string[];
  summary?: string;
}

export interface WikiGraphHopTrace {
  source: string;
  target: string;
  relation: string;
  hasImage: boolean;
  excerpt?: string;
}

export interface SeriesVisualCatalogHit {
  path: string;
  label: string;
  group: string;
  score: number;
}

export interface SeriesMangaContext {
  seriesName: string;
  characters: Array<{
    name: string;
    hairColor?: string;
    eyeColor?: string;
    outfitColor?: string;
    skinTone?: string;
    notes?: string;
    referenceImagePath?: string;
  }>;
  locations: Array<{
    name: string;
    visualAtmosphere: string;
    paletteNotes?: string;
    refImagePath?: string;
  }>;
  sceneRefImages: Array<{ label: string; path: string }>;
  wikiGraphHops: WikiGraphHopTrace[];
  ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }>;
  promptBlock: string;
}

const EPUB_PDF_EXTRACT_PY = String.raw`import sys
import os
import json
import zipfile
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self._skip = False

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in ("script", "style"):
            self._skip = True
        elif t in ("p", "div", "br", "h1", "h2", "h3", "h4", "li"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in ("script", "style"):
            self._skip = False
        elif t in ("p", "div", "h1", "h2", "h3", "h4", "li"):
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skip and data:
            self.parts.append(data)

    def get_text(self):
        raw = "".join(self.parts)
        lines = [ln.strip() for ln in raw.splitlines()]
        return "\n".join(ln for ln in lines if ln)

def extract_epub(file_path):
    texts = []
    with zipfile.ZipFile(file_path, "r") as zf:
        names = zf.namelist()
        ordered = []
        opf_files = [n for n in names if n.lower().endswith(".opf")]
        if opf_files:
            try:
                opf_path = opf_files[0]
                opf_dir = os.path.dirname(opf_path)
                root = ET.fromstring(zf.read(opf_path))
                ns = {"opf": "http://www.idpf.org/2007/opf"}
                manifest = {}
                for item in root.findall(".//opf:manifest/opf:item", ns) or root.findall(".//{*}item"):
                    iid = item.attrib.get("id")
                    href = item.attrib.get("href")
                    if iid and href:
                        full = os.path.normpath(os.path.join(opf_dir, href)).replace("\\", "/")
                        manifest[iid] = full
                for ref in root.findall(".//opf:spine/opf:itemref", ns) or root.findall(".//{*}itemref"):
                    idref = ref.attrib.get("idref")
                    if idref in manifest and manifest[idref] in names:
                        ordered.append(manifest[idref])
            except Exception:
                ordered = []
        if not ordered:
            ordered = sorted(
                [n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")) and "nav" not in n.lower()]
            )
        for member in ordered:
            try:
                html_str = zf.read(member).decode("utf-8", errors="ignore")
                parser = TextExtractor()
                parser.feed(html_str)
                txt = parser.get_text()
                if txt:
                    texts.append(txt)
            except Exception:
                continue
    return "\n\n".join(texts)

def extract_pdf(file_path):
    try:
        import fitz
        try:
            fitz.TOOLS.mupdf_display_errors(False)
            fitz.TOOLS.mupdf_display_warnings(False)
        except Exception:
            pass
        doc = fitz.open(file_path)
        pages = [page.get_text("text") for page in doc]
        return "\n\n".join(p.strip() for p in pages if p and p.strip())
    except Exception:
        pass
    try:
        from pypdf import PdfReader
        reader = PdfReader(file_path)
        pages = [page.extract_text() or "" for page in reader.pages]
        return "\n\n".join(p.strip() for p in pages if p and p.strip())
    except Exception:
        pass
    raise RuntimeError("PDF okuma için Python'da 'pypdf' veya 'pymupdf' kurulu olmalıdır (veya .epub / .txt yükleyin).")

def main():
    req = json.loads(sys.stdin.read())
    fpath = req["filePath"]
    ext = os.path.splitext(fpath)[1].lower()
    if ext == ".epub":
        text = extract_epub(fpath)
    elif ext == ".pdf":
        text = extract_pdf(fpath)
    else:
        with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
            text = f.read()
    sys.stdout.write("\n__DUBAI_JSON_START__" + json.dumps({"text": text}) + "__DUBAI_JSON_END__\n")
    sys.stdout.flush()

if __name__ == "__main__":
    main()
`;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function tokenizeText(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function dotCosine(a: number[], b: number[]): number {
  if (!a?.length || a.length !== b?.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-8 ? dot / denom : 0;
}

export class SeriesBrainService {
  private readonly webContents?: WebContents;
  private readonly visualCatalogCache = new Map<
    string,
    {
      manifestPath: string;
      rootDir: string;
      entries: Array<{
        name: string;
        group: string;
        relPath: string;
        wikiPages: string[];
        searchHaystack: string;
      }>;
    }
  >();
  private readonly wikiGraphCache = new Map<
    string,
    {
      wikiJsonlPath: string;
      nodesByLowerTitle: Map<string, WikiNodeSummary>;
    }
  >();

  constructor(webContents?: WebContents) {
    this.webContents = webContents;
    this.initListeners();
  }

  private getVideosRoot(): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  private getRootDir(): string {
    const dir = path.join(this.getVideosRoot(), '.dubai-work', '_series_brain');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getSeriesDir(seriesId: string): string {
    const safe = seriesId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(this.getRootDir(), safe);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getSeriesPath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'series.json');
  }

  private getLegacyBiblePath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'bible.json');
  }

  private getRagIndexPath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'rag_index.json');
  }

  private emitProgress(stage: string, label: string, progress: number): void {
    try {
      this.webContents?.send('pipeline:progress', { stage, label, progress });
    } catch {
      // ignore
    }
  }

  private wikiEpisodesCache = new Map<string, { path: string; episodes: WikiEpisodeBlueprint[] }>();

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

  private normalizeSeriesProfile(raw: Partial<SeriesProfile>): SeriesProfile {
    const now = Date.now();
    return {
      id: raw.id || makeId('ser'),
      name: (raw.name || '').trim() || 'Yeni Seri',
      description: (raw.description || '').trim() || undefined,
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

  listSeries(): SeriesSummary[] {
    const root = this.getRootDir();
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const list: SeriesSummary[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const series = this.readSeriesFromDir(path.join(root, ent.name));
      if (!series) continue;
      try {
        const wikiNodes = this.loadWikiGraph(series);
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
    this.wikiGraphCache.delete(next.id);
    this.visualCatalogCache.delete(next.id);
    return next;
  }

  deleteSeries(seriesId: string): boolean {
    if (!seriesId) return false;
    const dir = this.getSeriesDir(seriesId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.wikiGraphCache.delete(seriesId);
      this.visualCatalogCache.delete(seriesId);
      return true;
    }
    return false;
  }

  async selectWikiFile(seriesId: string): Promise<SeriesProfile | null> {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    const res = await dialog.showOpenDialog({
      title: 'Wiki JSONL Dosyası Seç (.jsonl)',
      properties: ['openFile'],
      filters: [{ name: 'Wiki JSONL', extensions: ['jsonl', 'json'] }]
    });
    if (res.canceled || !res.filePaths[0]) return null;
    series.visualCatalog = {
      rootDir: series.visualCatalog?.rootDir || '',
      manifestPath: series.visualCatalog?.manifestPath || '',
      wikiJsonlPath: res.filePaths[0]
    };
    return this.saveSeries(series);
  }

  async selectVisualCatalogDir(seriesId: string): Promise<SeriesProfile | null> {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    const res = await dialog.showOpenDialog({
      title: 'Görsel Katalog Klasörünü Seç',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const rootDir = res.filePaths[0];
    const candidates = ['indirme-kaydi.json', 'manifest.json', 'catalog.json'];
    let manifestPath = '';
    for (const c of candidates) {
      const p = path.join(rootDir, c);
      if (fs.existsSync(p)) {
        manifestPath = p;
        break;
      }
    }
    series.visualCatalog = {
      rootDir,
      manifestPath,
      wikiJsonlPath: series.visualCatalog?.wikiJsonlPath
    };
    return this.saveSeries(series);
  }

  searchWiki(
    seriesId: string,
    query = '',
    type: 'all' | 'character' | 'location' = 'all',
    limit = 24
  ): WikiSearchHit[] {
    const series = this.getSeries(seriesId);
    if (!series) return [];
    const nodes = this.loadWikiGraph(series);
    if (nodes.size === 0) return [];

    const q = (query || '').trim().toLowerCase();
    const scored: Array<{ node: WikiNodeSummary; score: number }> = [];

    for (const node of nodes.values()) {
      if (type === 'character' && !node.isCharacter) continue;
      if (type === 'location' && !node.isLocation) continue;

      let score = 0;
      if (!q) {
        score =
          (node.isCharacter ? 10 : node.isLocation ? 6 : 2) +
          (node.appearance ? 5 : 0) +
          (node.personality ? 4 : 0) +
          Math.min(node.relations.length, 6);
      } else {
        const lt = node.title.toLowerCase();
        const aliasHit = node.aliases.some((a) => a.toLowerCase().includes(q));
        if (lt === q) score += 30;
        else if (lt.startsWith(q)) score += 20;
        else if (lt.includes(q)) score += 14;
        else if (aliasHit) score += 12;
        else if (node.summary.toLowerCase().includes(q) || node.appearance.toLowerCase().includes(q)) {
          score += 5;
        }
      }
      if (score <= 0) continue;
      scored.push({ node, score });
    }

    scored.sort((a, b) => b.score - a.score || a.node.title.localeCompare(b.node.title));

    return scored.slice(0, limit).map(({ node }) => {
      const kind = node.isLocation && !node.isCharacter ? 'location' : 'portrait';
      const catHit = this.searchVisualCatalog(seriesId, [node.title, ...node.aliases.slice(0, 2)], 1, kind)[0];
      return {
        title: node.title,
        aliases: node.aliases,
        gender: node.gender,
        type: node.isCharacter ? 'character' : node.isLocation ? 'location' : 'other',
        appearance: node.appearance,
        personality: node.personality,
        summary: node.summary,
        relations: node.relations.slice(0, 8),
        refImagePath: catHit?.path
      };
    });
  }

  private loadRagChunks(seriesId: string): SeriesRagChunk[] {
    const p = this.getRagIndexPath(seriesId);
    if (!fs.existsSync(p)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as { chunks?: SeriesRagChunk[] };
      return Array.isArray(parsed?.chunks) ? parsed.chunks : [];
    } catch {
      return [];
    }
  }

  private saveRagChunks(seriesId: string, chunks: SeriesRagChunk[]): void {
    const p = this.getRagIndexPath(seriesId);
    fs.writeFileSync(p, JSON.stringify({ version: 1, updatedAt: Date.now(), chunks }), 'utf-8');
  }

  private async extractDocumentText(filePath: string): Promise<string> {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.txt' || ext === '.md') {
      return fs.readFileSync(filePath, 'utf-8');
    }

    const scriptPath = path.join(this.getRootDir(), 'extract_ln_doc.py');
    fs.writeFileSync(scriptPath, EPUB_PDF_EXTRACT_PY, 'utf-8');

    const payload = JSON.stringify({ filePath });
    const runPy = (cmd: string) =>
      new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(cmd, [scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => (stdout += c.toString('utf-8')));
        child.stderr.on('data', (c) => (stderr += c.toString('utf-8')));
        child.on('error', (err) => resolve({ ok: false, stdout: '', stderr: err.message }));
        child.on('close', (code) =>
          resolve({ ok: code === 0 && stdout.trim().length > 0, stdout, stderr })
        );
        child.stdin.write(payload);
        child.stdin.end();
      });

    let res = await runPy('py');
    if (!res.ok) res = await runPy('python');
    if (!res.ok) {
      throw new Error(`Belge okunamadı (${ext}): ${res.stderr.slice(-300)}`);
    }
    const startMarker = '__DUBAI_JSON_START__';
    const endMarker = '__DUBAI_JSON_END__';
    const startIdx = res.stdout.lastIndexOf(startMarker);
    const endIdx = res.stdout.lastIndexOf(endMarker);
    let jsonPayload = res.stdout.trim();
    if (startIdx !== -1 && endIdx > startIdx) {
      jsonPayload = res.stdout.slice(startIdx + startMarker.length, endIdx).trim();
    } else {
      const braceIdx = res.stdout.lastIndexOf('{"text":');
      if (braceIdx !== -1) {
        jsonPayload = res.stdout.slice(braceIdx).trim();
      }
    }
    const parsed = JSON.parse(jsonPayload) as { text?: string };
    return parsed?.text || '';
  }

  private chunkDocumentText(
    text: string,
    docId: string,
    docTitle: string,
    volumeTag?: string
  ): SeriesRagChunk[] {
    const normalized = text.replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const paragraphs = normalized
      .split(/\n{2,}/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter((p) => p.length > 0);

    const chunks: SeriesRagChunk[] = [];
    const targetLen = 1050;
    const overlapLen = 180;
    let buf = '';

    const flush = () => {
      const trimmed = buf.trim();
      if (trimmed.length >= 40) {
        chunks.push({
          id: `${docId}_c${chunks.length}`,
          docId,
          docTitle,
          volumeTag: volumeTag || undefined,
          chunkIndex: chunks.length,
          text: trimmed
        });
      }
    };

    for (const para of paragraphs) {
      if (buf.length + para.length + 2 <= targetLen) {
        buf = buf ? `${buf}\n\n${para}` : para;
      } else {
        if (buf.length > 0) {
          flush();
          const tail = buf.slice(-overlapLen).trim();
          buf = tail ? `${tail}\n\n${para}` : para;
        } else {
          // Single giant paragraph fallback: hard split
          let pos = 0;
          while (pos < para.length) {
            const slice = para.slice(pos, pos + targetLen);
            buf = slice;
            flush();
            pos += targetLen - overlapLen;
          }
          buf = '';
        }
      }
    }
    if (buf.trim().length > 0) {
      flush();
    }
    return chunks;
  }

  async importDocument(
    seriesId: string,
    volumeTag?: string,
    providedPath?: string
  ): Promise<SeriesProfile | null> {
    const series = this.getSeries(seriesId);
    if (!series) throw new Error('Seri bulunamadı.');

    let filePath = providedPath;
    if (!filePath) {
      const res = await dialog.showOpenDialog({
        title: 'Light Novel / Lore Belgesi Seç (.epub, .txt, .pdf, .md)',
        properties: ['openFile'],
        filters: [{ name: 'Belgeler', extensions: ['epub', 'txt', 'pdf', 'md'] }]
      });
      if (res.canceled || !res.filePaths[0]) return null;
      filePath = res.filePaths[0];
    }

    const fileName = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const title = path.basename(filePath, ext);
    const cleanVol = (volumeTag || '').trim() || undefined;

    this.emitProgress('series', `"${fileName}" okunuyor ve parçalara ayrılıyor...`, 25);
    const text = await this.extractDocumentText(filePath);
    if (!text.trim()) {
      throw new Error(`"${fileName}" içinden metin çıkarılamadı.`);
    }

    const docId = makeId('doc');
    const newChunks = this.chunkDocumentText(text, docId, title, cleanVol);
    const existingChunks = this.loadRagChunks(seriesId);
    this.saveRagChunks(seriesId, [...existingChunks, ...newChunks]);

    const docMeta: SeriesDocumentMeta = {
      id: docId,
      fileName,
      title,
      volumeTag: cleanVol,
      ext,
      charCount: text.length,
      chunkCount: newChunks.length,
      embeddedCount: 0,
      addedAt: Date.now()
    };

    series.documents = [...(series.documents || []), docMeta];
    const saved = this.saveSeries(series);
    this.emitProgress(
      'series',
      `"${fileName}" indekslendi (${newChunks.length} parça hazır).`,
      100
    );
    return saved;
  }

  deleteDocument(seriesId: string, docId: string): SeriesProfile | null {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    series.documents = (series.documents || []).filter((d) => d.id !== docId);
    const remaining = this.loadRagChunks(seriesId).filter((c) => c.docId !== docId);
    this.saveRagChunks(seriesId, remaining);
    return this.saveSeries(series);
  }

  private getEmbeddingConfig(): {
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } | null {
    const provider = ConfigService.get('aiProvider') || 'openai';
    const openAiKey = (ConfigService.get('gptToken') || '').trim();
    const openRouterKey = (ConfigService.get('openRouterToken') || '').trim();

    if (provider === 'openrouter' && openRouterKey) {
      return {
        endpoint: 'https://openrouter.ai/api/v1/embeddings',
        apiKey: openRouterKey,
        model: ConfigService.resolveEmbeddingModel(true),
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio'
        }
      };
    }
    if (openAiKey) {
      return {
        endpoint: 'https://api.openai.com/v1/embeddings',
        apiKey: openAiKey,
        model: ConfigService.resolveEmbeddingModel(false),
        extraHeaders: {}
      };
    }
    if (openRouterKey) {
      return {
        endpoint: 'https://openrouter.ai/api/v1/embeddings',
        apiKey: openRouterKey,
        model: ConfigService.resolveEmbeddingModel(true),
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio'
        }
      };
    }
    return null;
  }

  private async fetchEmbeddings(texts: string[]): Promise<number[][]> {
    const cfg = this.getEmbeddingConfig();
    if (!cfg) {
      throw new Error('Embedding için geçerli bir OpenAI veya OpenRouter API anahtarı bulunamadı.');
    }
    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify({
        model: cfg.model,
        input: texts
      })
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`Embedding API hatası (${response.status}): ${errText.slice(0, 200)}`);
    }
    const data = (await response.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
      usage?: { prompt_tokens?: number; total_tokens?: number; cost?: number };
    };
    const promptTokens = Number(data.usage?.prompt_tokens || data.usage?.total_tokens || 0);
    let costUsd = Number(data.usage?.cost ?? NaN);
    let isEstimated = false;
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      const est = estimateLlmCostUsd(cfg.model, promptTokens, 0);
      costUsd = est.costUsd;
      isEstimated = est.isEstimated;
    }
    usageLedger.record({
      area: 'series-brain',
      op: 'embedding',
      provider: cfg.endpoint.includes('openrouter.ai') ? 'openrouter' : 'openai',
      model: cfg.model,
      promptTokens,
      completionTokens: 0,
      totalTokens: promptTokens,
      units: texts.length,
      unitLabel: 'chunk',
      costUsd,
      isEstimated
    });
    const rows = (data.data || []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return rows.map((r) => (r.embedding || []).map((v) => Math.round(v * 1e5) / 1e5));
  }

  async embedSeriesIndex(seriesId: string): Promise<SeriesProfile> {
    const series = this.getSeries(seriesId);
    if (!series) throw new Error('Seri bulunamadı.');

    const chunks = this.loadRagChunks(seriesId);
    const pending = chunks.filter((c) => !c.embedding || c.embedding.length === 0);
    if (pending.length === 0) {
      this.emitProgress('series', 'Tüm LN parçalarının vektör indeksi zaten güncel.', 100);
      return series;
    }

    const batchSize = 32;
    let done = 0;
    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize);
      const pct = Math.min(95, Math.round((done / pending.length) * 90) + 5);
      this.emitProgress(
        'series',
        `LN vektör indeksi oluşturuluyor (${done}/${pending.length})...`,
        pct
      );
      const vecs = await this.fetchEmbeddings(batch.map((b) => b.text));
      for (let j = 0; j < batch.length; j++) {
        if (vecs[j]?.length) {
          batch[j].embedding = vecs[j];
        }
      }
      done += batch.length;
    }

    this.saveRagChunks(seriesId, chunks);

    // Update per-document embedded counts
    const countByDoc = new Map<string, number>();
    for (const c of chunks) {
      if (c.embedding?.length) {
        countByDoc.set(c.docId, (countByDoc.get(c.docId) || 0) + 1);
      }
    }
    series.documents = (series.documents || []).map((d) => ({
      ...d,
      embeddedCount: countByDoc.get(d.id) || 0
    }));
    const saved = this.saveSeries(series);
    this.emitProgress('series', `Vektör indeksi hazır (${done} yeni parça eklendi).`, 100);
    return saved;
  }

  /**
   * Hybrid BM25 + Cosine Vector Retrieval (Reciprocal Rank Fusion).
   * Always works offline via BM25; upgrades seamlessly to hybrid when chunk embeddings exist.
   */
  async queryRag(
    seriesId: string,
    query: string,
    topK = 4,
    volumeTag?: string
  ): Promise<SeriesRagHit[]> {
    const allChunks = this.loadRagChunks(seriesId);
    if (allChunks.length === 0 || !query.trim()) return [];

    const cleanVol = (volumeTag || '').trim().toLowerCase();
    const pool = cleanVol
      ? allChunks.filter((c) => !c.volumeTag || c.volumeTag.toLowerCase() === cleanVol)
      : allChunks;
    const chunks = pool.length > 0 ? pool : allChunks;

    const queryTokens = Array.from(new Set(tokenizeText(query)));
    if (queryTokens.length === 0) return [];

    // 1. BM25 lexical scoring
    const docFreq = new Map<string, number>();
    const docTokens: string[][] = chunks.map((c) => {
      const toks = tokenizeText(c.text);
      const seen = new Set(toks);
      for (const t of seen) {
        docFreq.set(t, (docFreq.get(t) || 0) + 1);
      }
      return toks;
    });

    const N = chunks.length;
    const avgDl = docTokens.reduce((sum, t) => sum + t.length, 0) / Math.max(1, N);
    const k1 = 1.5;
    const b = 0.75;

    const bm25Scores = chunks.map((chunk, idx) => {
      const toks = docTokens[idx];
      const dl = toks.length;
      const tfMap = new Map<string, number>();
      for (const t of toks) tfMap.set(t, (tfMap.get(t) || 0) + 1);

      let score = 0;
      for (const qt of queryTokens) {
        const tf = tfMap.get(qt) || 0;
        if (tf === 0) continue;
        const df = docFreq.get(qt) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / Math.max(1, avgDl)))));
      }
      return { idx, score };
    });

    const bm25Ranked = [...bm25Scores]
      .filter((x) => x.score > 0)
      .sort((a, b2) => b2.score - a.score);

    // 2. Optional dense semantic scoring if chunks have embeddings
    const hasEmbeddings = chunks.some((c) => c.embedding && c.embedding.length > 0);
    let vecRanked: Array<{ idx: number; score: number }> = [];
    let isHybrid = false;

    if (hasEmbeddings && this.getEmbeddingConfig()) {
      try {
        const [qEmb] = await this.fetchEmbeddings([query.slice(0, 1500)]);
        if (qEmb?.length) {
          isHybrid = true;
          vecRanked = chunks
            .map((c, idx) => ({
              idx,
              score: c.embedding?.length ? dotCosine(qEmb, c.embedding) : -1
            }))
            .filter((x) => x.score > 0.15)
            .sort((a, b2) => b2.score - a.score);
        }
      } catch {
        // Gracefully fall back to BM25-only
      }
    }

    // 3. Combine via Reciprocal Rank Fusion (RRF)
    const rrf = new Map<number, number>();
    const rrfK = 60;
    bm25Ranked.slice(0, 40).forEach((item, rank) => {
      rrf.set(item.idx, (rrf.get(item.idx) || 0) + 1 / (rrfK + rank + 1));
    });
    if (isHybrid) {
      vecRanked.slice(0, 40).forEach((item, rank) => {
        rrf.set(item.idx, (rrf.get(item.idx) || 0) + 1.15 / (rrfK + rank + 1));
      });
    }

    const merged = Array.from(rrf.entries())
      .sort((a, b2) => b2[1] - a[1])
      .slice(0, topK);

    return merged.map(([idx, score]) => {
      const c = chunks[idx];
      return {
        chunkId: c.id,
        docId: c.docId,
        docTitle: c.docTitle,
        volumeTag: c.volumeTag,
        text: c.text,
        score: Math.round(score * 10000) / 10000,
        mode: isHybrid ? 'hybrid' : 'bm25'
      };
    });
  }

  /**
   * Builds canonical cast list directly from Wiki characters for Anime character analysis.
   */
  buildAnimeCastContext(seriesId: string): Array<{
    name: string;
    aliases: string[];
    gender: 'female' | 'male' | 'unknown';
    ageGroup: string;
    personality?: string;
    speechStyle?: string;
    preferredVoice?: string;
  }> {
    const series = this.getSeries(seriesId);
    if (!series) return [];
    const wikiNodes = this.loadWikiGraph(series);
    if (wikiNodes.size === 0) return [];

    const chars = Array.from(wikiNodes.values())
      .filter((n) => n.isCharacter)
      .map((n) => ({
        node: n,
        richness:
          (n.appearance ? 3 : 0) +
          (n.personality ? 3 : 0) +
          (n.gender !== 'unknown' ? 2 : 0) +
          Math.min(n.relations.length, 6) +
          Math.min(n.aliases.length, 4)
      }))
      .sort((a, b) => b.richness - a.richness || a.node.title.localeCompare(b.node.title))
      .slice(0, 60);

    return chars.map(({ node }) => ({
      name: node.title,
      aliases: node.aliases,
      gender: node.gender,
      ageGroup: 'adult',
      ...(node.personality ? { personality: node.personality } : {})
    }));
  }

  /**
   * Builds compact cast + location hints directly from Wiki for Manga VLM scene analyzer.
   */
  buildMangaSceneHints(seriesId: string): {
    seriesName: string;
    castList: string;
    locList: string;
  } | null {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    const wikiNodes = this.loadWikiGraph(series);

    const topChars = Array.from(wikiNodes.values())
      .filter((n) => n.isCharacter)
      .map((n) => ({
        node: n,
        richness:
          (n.appearance ? 5 : 0) +
          (n.gender !== 'unknown' ? 2 : 0) +
          Math.min(n.relations.length, 6) +
          Math.min(n.aliases.length, 4)
      }))
      .sort((a, b) => b.richness - a.richness || a.node.title.localeCompare(b.node.title))
      .slice(0, 35);

    const castList = topChars
      .map(({ node }) => {
        const aliasPart = node.aliases.length > 0 ? ` [${node.aliases.slice(0, 2).join('/')}]` : '';
        const traits = [
          node.gender !== 'unknown' ? node.gender : '',
          node.appearance ? node.appearance.slice(0, 90) : node.summary.slice(0, 70)
        ]
          .filter(Boolean)
          .join(', ');
        return `- ${node.title}${aliasPart}${traits ? `: ${traits}` : ''}`;
      })
      .join('\n');

    const topLocs = Array.from(wikiNodes.values())
      .filter((n) => n.isLocation && !n.isCharacter)
      .sort((a, b) => b.summary.length - a.summary.length)
      .slice(0, 20)
      .map((n) => n.title)
      .join(', ');

    return {
      seriesName: series.name,
      castList,
      locList: topLocs
    };
  }

  /**
   * Builds a compact, token-budgeted Wiki-First Series Context for a single Anime translation batch:
   * - Active speakers / mentioned characters resolved directly from Wiki (gender, personality, relations)
   * - Top-3 LN RAG passages matching the batch dialogue
   */
  async buildAnimeTranslationContextWithTrace(
    seriesId: string,
    batchText: string,
    speakerNames: string[],
    volumeTag?: string
  ): Promise<{ context: SeriesAnimeTranslationContext | null; ragTrace: LlmTraceRagInfo }> {
    const queryText = batchText.slice(0, 1200);
    const series = this.getSeries(seriesId);
    if (!series) {
      return {
        context: null,
        ragTrace: {
          seriesId,
          volumeTag,
          query: queryText,
          mode: 'disabled',
          hitCount: 0,
          hits: [],
          sentPassages: [],
          wikiCharacters: []
        }
      };
    }

    const startedAt = Date.now();
    const wikiNodes = this.loadWikiGraph(series);
    const lowerText = batchText.toLowerCase();
    const speakerSet = new Set(speakerNames.map((s) => s.trim().toLowerCase()).filter(Boolean));

    const matchedNodes: WikiNodeSummary[] = [];
    const seenTitles = new Set<string>();

    // First resolve explicit speakers via findWikiNode
    for (const sp of speakerNames) {
      const clean = (sp || '').trim();
      if (!clean) continue;
      const node = this.findWikiNode(wikiNodes, clean, 'character');
      if (node && node.isCharacter && !seenTitles.has(node.title.toLowerCase())) {
        seenTitles.add(node.title.toLowerCase());
        matchedNodes.push(node);
      }
    }

    // Then match any Wiki characters mentioned in the dialogue batch
    if (matchedNodes.length < 10 && wikiNodes.size > 0) {
      for (const node of wikiNodes.values()) {
        if (!node.isCharacter) continue;
        const lt = node.title.toLowerCase();
        if (seenTitles.has(lt)) continue;
        const firstWord = lt.split(/\s+/)[0];
        const names = [lt, ...(firstWord.length >= 4 ? [firstWord] : []), ...node.aliases.map((a) => a.toLowerCase())];
        const hit = names.some((n) => n.length >= 3 && (speakerSet.has(n) || lowerText.includes(n)));
        if (hit) {
          seenTitles.add(lt);
          matchedNodes.push(node);
          if (matchedNodes.length >= 10) break;
        }
      }
    }

    const matchedChars = matchedNodes.slice(0, 10).map((n) => ({
      name: n.title,
      gender: n.gender,
      ...(n.personality ? { personality: n.personality.slice(0, 220) } : {}),
      ...(!n.personality && n.summary ? { summary: n.summary.slice(0, 200) } : {}),
      ...(n.relations.length > 0
        ? {
            relations: n.relations.slice(0, 6).map((r) => ({
              targetName: r.targetTitle,
              relation: r.relationLabel
            }))
          }
        : {})
    }));

    const ragHits = await this.queryRag(seriesId, queryText, 3, volumeTag);
    const ragPassages = ragHits.map((h) => ({
      docTitle: h.docTitle,
      ...(h.volumeTag ? { volumeTag: h.volumeTag } : {}),
      text: h.text.slice(0, 600)
    }));

    const ragMode = ragHits.length > 0 ? ragHits[0].mode : 'no-hit';
    const ragTrace: LlmTraceRagInfo = {
      seriesId: series.id,
      seriesName: series.name,
      ...(volumeTag ? { volumeTag } : {}),
      query: queryText,
      mode: ragMode,
      hitCount: ragHits.length,
      hits: ragHits.map((h) => ({
        chunkId: h.chunkId,
        docTitle: h.docTitle,
        ...(h.volumeTag ? { volumeTag: h.volumeTag } : {}),
        score: h.score,
        mode: h.mode,
        snippet: h.text.slice(0, 400)
      })),
      sentPassages: ragPassages,
      wikiCharacters: matchedChars.map((c) => c.name),
      latencyMs: Date.now() - startedAt
    };

    if (matchedChars.length === 0 && ragPassages.length === 0) {
      return { context: null, ragTrace };
    }

    return {
      context: {
        seriesName: series.name,
        characters: matchedChars,
        ragPassages
      },
      ragTrace
    };
  }

  async buildAnimeTranslationContext(
    seriesId: string,
    batchText: string,
    speakerNames: string[],
    volumeTag?: string
  ): Promise<SeriesAnimeTranslationContext | null> {
    const res = await this.buildAnimeTranslationContextWithTrace(
      seriesId,
      batchText,
      speakerNames,
      volumeTag
    );
    return res.context;
  }

  private loadVisualCatalogEntries(series: SeriesProfile): Array<{
    name: string;
    group: string;
    relPath: string;
    wikiPages: string[];
    searchHaystack: string;
  }> {
    const cfg = series.visualCatalog;
    if (!cfg?.manifestPath || !cfg?.rootDir || !fs.existsSync(cfg.manifestPath)) {
      return [];
    }
    const cached = this.visualCatalogCache.get(series.id);
    if (cached && cached.manifestPath === cfg.manifestPath && cached.rootDir === cfg.rootDir) {
      return cached.entries;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf-8')) as Array<{
        name?: string;
        group?: string;
        path?: string;
        status?: string;
        wiki_pages?: string[];
      }>;
      if (!Array.isArray(raw)) return [];

      const entries: Array<{
        name: string;
        group: string;
        relPath: string;
        wikiPages: string[];
        searchHaystack: string;
      }> = [];

      for (const item of raw) {
        if (item.status && item.status !== 'verified') continue;
        const relPath = (item.path || '').trim();
        if (!relPath) continue;
        const lowerPath = relPath.toLowerCase();
        // Only static color images (skip GIFs and B&W manga panels)
        if (!/\.(png|jpe?g|webp)$/i.test(lowerPath)) continue;
        const group = (item.group || '').trim();
        const lowerGroup = group.toLowerCase();
        if (
          lowerGroup.includes('gif') ||
          lowerGroup.includes('manga') ||
          lowerPath.startsWith('07-gif') ||
          lowerPath.startsWith('09-manga') ||
          lowerPath.startsWith('01-haritalar') ||
          lowerPath.startsWith('02-amblemler')
        ) {
          continue;
        }
        const name = (item.name || path.basename(relPath)).trim();
        const wikiPages = Array.isArray(item.wiki_pages)
          ? item.wiki_pages.filter((w): w is string => typeof w === 'string')
          : [];
        const searchHaystack = `${name} ${wikiPages.join(' ')} ${group}`.toLowerCase();
        entries.push({ name, group, relPath, wikiPages, searchHaystack });
      }

      this.visualCatalogCache.set(series.id, {
        manifestPath: cfg.manifestPath,
        rootDir: cfg.rootDir,
        entries
      });
      return entries;
    } catch {
      return [];
    }
  }

  /**
   * Searches the series' linked color visual catalog (e.g. anime frames, character portraits,
   * location art, LN color illustrations) by character/location/keyword terms.
   */
  searchVisualCatalog(
    seriesId: string,
    queryTerms: string[],
    maxResults = 3,
    preferGroup?: 'portrait' | 'location' | 'scene'
  ): SeriesVisualCatalogHit[] {
    const series = this.getSeries(seriesId);
    if (!series?.visualCatalog) return [];
    const entries = this.loadVisualCatalogEntries(series);
    if (entries.length === 0) return [];

    const cleanedTerms = Array.from(
      new Set(
        queryTerms
          .map((t) => (t || '').trim().toLowerCase())
          .filter((t) => t.length >= 2)
      )
    );
    if (cleanedTerms.length === 0) return [];

    const tokens = Array.from(new Set(tokenizeText(cleanedTerms.join(' '))));
    const scored: SeriesVisualCatalogHit[] = [];

    for (const ent of entries) {
      let score = 0;
      const lowerPages = ent.wikiPages.map((p) => p.toLowerCase());
      const lowerName = ent.name.toLowerCase();
      const lowerGroup = ent.group.toLowerCase();

      for (const term of cleanedTerms) {
        if (lowerPages.some((p) => p === term)) {
          score += 8;
        } else if (lowerPages.some((p) => p.includes(term) || term.includes(p))) {
          score += 4.5;
        }
        if (lowerName.includes(term.replace(/\s+/g, '_')) || lowerName.includes(term.replace(/\s+/g, '-'))) {
          score += 5;
        } else if (lowerName.includes(term)) {
          score += 3.5;
        }
      }

      for (const tok of tokens) {
        if (tok.length >= 3 && ent.searchHaystack.includes(tok)) {
          score += 1;
        }
      }

      if (score < 4.5) continue;

      // Group priority weighting for color consistency
      if (preferGroup === 'portrait') {
        if (lowerGroup.includes('portre')) score += 4;
        else if (lowerGroup.includes('anime')) score += 2.5;
        else if (lowerGroup.includes('light novel')) score += 1.5;
      } else if (preferGroup === 'location') {
        if (lowerGroup.includes('konum')) score += 5;
        else if (lowerGroup.includes('anime')) score += 2;
      } else {
        if (lowerGroup.includes('anime')) score += 3;
        else if (lowerGroup.includes('konum')) score += 2.5;
        else if (lowerGroup.includes('portre')) score += 2;
        else if (lowerGroup.includes('light novel')) score += 1.5;
      }

      const fullPath = path.join(series.visualCatalog.rootDir, ent.relPath);
      if (!fs.existsSync(fullPath)) continue;

      scored.push({
        path: fullPath,
        label: ent.wikiPages[0] ? `${ent.wikiPages[0]} (${ent.group})` : `${ent.name} (${ent.group})`,
        group: ent.group,
        score
      });
    }

    scored.sort((a, b) => b.score - a.score);
    const deduped: SeriesVisualCatalogHit[] = [];
    const seen = new Set<string>();
    for (const hit of scored) {
      if (seen.has(hit.path)) continue;
      seen.add(hit.path);
      deduped.push(hit);
      if (deduped.length >= maxResults) break;
    }
    return deduped;
  }

  private cleanWikiText(raw: string): string {
    if (!raw) return '';
    return raw
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
      .replace(/<ref[^/>]*\/>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\{\{Sidenote\|([^}]+)\}\}/gi, '($1)')
      .replace(/\{\{Hidden\|[^|]*\|([^}]+)\}\}/gi, '')
      .replace(/\{\{[^{}]*\}\}/g, '')
      .replace(/\[\[(?:File|Image|Category):[^\]]+\]\]/gi, '')
      .replace(/\[\[[^|\]]+\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/'{2,3}/g, '')
      .replace(/<br\s*\/?>/gi, ', ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private parseWikiAliases(wt: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const fieldMatches = wt.matchAll(
      /^\|\s*(?:nickname|epithet|alias|aliases)\s*=\s*([\s\S]*?)(?=\n\||\n\}\}|$)/gim
    );
    for (const fm of fieldMatches) {
      const cleaned = this.cleanWikiText(fm[1]);
      for (const rawPart of cleaned.split(/,|;|\/|\n/)) {
        const part = rawPart.replace(/\([^)]*\)/g, '').trim();
        if (part.length < 2 || part.length > 42) continue;
        const lower = part.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(part);
        if (out.length >= 8) return out;
      }
    }
    return out;
  }

  private parseWikiGender(wt: string): 'female' | 'male' | 'unknown' {
    const m = wt.match(/^\|\s*gender\s*=\s*([^\n|]+)/im);
    if (!m) return 'unknown';
    const val = this.cleanWikiText(m[1]).toLowerCase();
    if (/\bfemale\b/.test(val)) return 'female';
    if (/\bmale\b/.test(val)) return 'male';
    return 'unknown';
  }

  private loadWikiGraph(series: SeriesProfile): Map<string, WikiNodeSummary> {
    const wikiPath = series.visualCatalog?.wikiJsonlPath;
    if (!wikiPath || !fs.existsSync(wikiPath)) {
      return new Map();
    }
    const cached = this.wikiGraphCache.get(series.id);
    if (cached && cached.wikiJsonlPath === wikiPath) {
      return cached.nodesByLowerTitle;
    }

    const nodes = new Map<string, WikiNodeSummary>();

    try {
      const lines = fs.readFileSync(wikiPath, 'utf-8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec: { title?: string; is_redirect?: boolean; wikitext?: string };
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.is_redirect) continue;
        const title = (rec.title || '').trim();
        const wt = rec.wikitext || '';
        if (!title || title.includes('/') || wt.length < 80) continue;

        const cats = Array.from(wt.matchAll(/\[\[Category:([^|\]]+)/gi)).map((m) =>
          m[1].trim().toLowerCase()
        );
        const isCharacter =
          cats.includes('characters') ||
          /\{\{\s*(?:Infobox[ _]Character|Character[ _]Infobox)/i.test(wt);
        const isLocation =
          cats.includes('locations') ||
          cats.includes('continents') ||
          cats.includes('countries') ||
          cats.includes('cities') ||
          cats.includes('villages');

        const aliases = isCharacter ? this.parseWikiAliases(wt) : [];
        const gender = isCharacter ? this.parseWikiGender(wt) : 'unknown';

        // Extract Appearance section
        const appMatch = wt.match(/==\s*Appearance\s*==([\s\S]*?)(?=\n==[^=]|$)/i);
        const appearance = appMatch ? this.cleanWikiText(appMatch[1]).slice(0, 480) : '';

        // Extract Personality section
        const persMatch = wt.match(/==\s*Personality\s*==([\s\S]*?)(?=\n==[^=]|$)/i);
        const personality = persMatch ? this.cleanWikiText(persMatch[1]).slice(0, 420) : '';

        // Extract intro summary
        const introRaw = wt.split(/\n==/)[0] || '';
        const summary = this.cleanWikiText(introRaw).slice(0, 360);

        // Extract family/relation links from | family ... = lines
        const relations: Array<{ targetTitle: string; relationLabel: string }> = [];
        const famMatches = wt.matchAll(
          /^\|\s*family(?:\s*\d+)?\s*=\s*([\s\S]*?)(?=\n\||\n\}\}|$)/gim
        );
        for (const fm of famMatches) {
          const block = fm[1];
          const relLines = block.split(/\r?\n/);
          for (const rl of relLines) {
            const linkMatch = rl.match(/\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/);
            if (!linkMatch) continue;
            const targetTitle = linkMatch[1].trim();
            const labelMatch = rl.match(/\(([^)]+)\)/);
            const relationLabel = labelMatch ? this.cleanWikiText(labelMatch[1]).slice(0, 40) : 'Family';
            if (targetTitle && !relations.some((r) => r.targetTitle.toLowerCase() === targetTitle.toLowerCase())) {
              relations.push({ targetTitle, relationLabel });
            }
          }
        }

        nodes.set(title.toLowerCase(), {
          title,
          aliases,
          gender,
          isCharacter,
          isLocation,
          appearance,
          personality,
          summary,
          relations
        });
      }

      this.wikiGraphCache.set(series.id, { wikiJsonlPath: wikiPath, nodesByLowerTitle: nodes });
    } catch {
      // ignore malformed wiki file
    }
    return nodes;
  }

  private findWikiNode(
    nodes: Map<string, WikiNodeSummary>,
    query: string,
    preferType?: 'character' | 'location'
  ): WikiNodeSummary | null {
    const q = (query || '').trim().toLowerCase();
    if (q.length < 2) return null;
    const exact = nodes.get(q);
    if (exact) return exact;

    let best: { node: WikiNodeSummary; score: number } | null = null;

    const qTokens = tokenizeText(q).filter((t) => t.length >= 3);
    for (const [lt, node] of nodes.entries()) {
      let score = 0;
      if (lt.startsWith(q + ' ') || lt.endsWith(' ' + q)) score += 12;
      else if (lt.includes(q)) score += 8;
      else if (q.includes(lt) && lt.length >= 4) score += 7;
      else if (node.aliases.some((a) => a.toLowerCase() === q)) score += 11;
      else if (node.aliases.some((a) => a.toLowerCase().includes(q) || (a.length >= 4 && q.includes(a.toLowerCase())))) {
        score += 7;
      } else if (qTokens.length > 0) {
        const hits = qTokens.filter((t) => lt.includes(t)).length;
        if (hits === qTokens.length) score += 6;
        else if (hits > 0 && hits / qTokens.length >= 0.6) score += 3.5;
      }
      if (score <= 0) continue;
      if (preferType === 'character' && node.isCharacter) score += 3;
      if (preferType === 'location' && node.isLocation) score += 3;
      if (!best || score > best.score) {
        best = { node, score };
      }
    }
    return best && best.score >= 6 ? best.node : null;
  }

  private relationMatchesClue(relationLabel: string, clueText: string): boolean {
    const r = relationLabel.toLowerCase();
    const c = clueText.toLowerCase();
    const groups: Array<[RegExp, RegExp]> = [
      [/father|dad/, /father|dad|baba|parent|ebeveyn|anne.?baba|family|aile/],
      [/mother|mom|stepmother/, /mother|mom|anne|parent|ebeveyn|anne.?baba|family|aile/],
      [/grandfather/, /grandfather|grandpa|dede|büyükbaba|family|aile/],
      [/grandmother/, /grandmother|grandma|büyükanne|nine|family|aile/],
      [/sister/, /sister|kız kardeş|abla|kardeş|family|aile/],
      [/brother/, /brother|abi|erkek kardeş|kardeş|family|aile/],
      [/wife|spouse/, /wife|spouse|eş|karı/],
      [/husband/, /husband|spouse|eş|koca/],
      [/son|child/, /son|oğul|çocuk|child/],
      [/daughter|child/, /daughter|kız|çocuk|child/]
    ];
    for (const [relRx, clueRx] of groups) {
      if (relRx.test(r) && clueRx.test(c)) return true;
    }
    return false;
  }

  /**
   * Builds visual character specs, ref image paths, locations, color visual catalog refs,
   * and LN/Wiki visual/atmosphere excerpts for Manga Colorization (100% Wiki-First).
   * Dynamically resolves detected characters, locations, and 2-hop Wiki relations from
   * the linked Wiki JSONL + Visual Catalog + LN RAG.
   */
  async buildMangaColorizeContext(
    seriesId: string,
    queryHint: string,
    existingChapterCharNames: string[] = [],
    volumeTag?: string,
    detectedScene?: MangaDetectedSceneHint | null
  ): Promise<SeriesMangaContext | null> {
    const series = this.getSeries(seriesId);
    if (!series) return null;

    const existingLower = new Set(existingChapterCharNames.map((n) => n.trim().toLowerCase()));
    const lowerHint = (queryHint || '').toLowerCase();

    const prioritizedChars: SeriesMangaContext['characters'] = [];
    const matchedLocations: SeriesMangaContext['locations'] = [];
    const sceneRefImages: Array<{ label: string; path: string }> = [];
    const wikiGraphHops: WikiGraphHopTrace[] = [];
    const usedRefPaths = new Set<string>();

    // --- WIKI-FIRST 2-HOP KNOWLEDGE GRAPH & VISUAL RESOLUTION ---
    const wikiNodes = this.loadWikiGraph(series);
    if (wikiNodes.size > 0) {
      const includedCharNames = new Set<string>();
      const matchedWikiCharNodes: WikiNodeSummary[] = [];

      const candidateCharTerms = [...(detectedScene?.characters || [])];
      if (lowerHint) {
        for (const node of wikiNodes.values()) {
          if (!node.isCharacter) continue;
          const lt = node.title.toLowerCase();
          if (
            (lt.length >= 4 && lowerHint.includes(lt)) ||
            node.aliases.some((a) => a.length >= 4 && lowerHint.includes(a.toLowerCase()))
          ) {
            candidateCharTerms.push(node.title);
          }
        }
      }

      // Hop 1A: Resolve ALL detected / hinted characters directly in the full Wiki
      for (const rawChar of candidateCharTerms) {
        const node = this.findWikiNode(wikiNodes, rawChar, 'character');
        if (!node) continue;
        if (!matchedWikiCharNodes.some((n) => n.title.toLowerCase() === node.title.toLowerCase())) {
          matchedWikiCharNodes.push(node);
        }

        if (
          !includedCharNames.has(node.title.toLowerCase()) &&
          !existingLower.has(node.title.toLowerCase()) &&
          prioritizedChars.length < 6
        ) {
          const catHit = this.searchVisualCatalog(
            seriesId,
            [node.title, ...node.aliases.slice(0, 2)],
            1,
            'portrait'
          )[0];
          const refPath = catHit && !usedRefPaths.has(catHit.path) ? catHit.path : undefined;
          if (refPath) usedRefPaths.add(refPath);
          prioritizedChars.push({
            name: node.title,
            notes: (node.appearance || node.summary).slice(0, 260) || undefined,
            referenceImagePath: refPath
          });
          includedCharNames.add(node.title.toLowerCase());
          wikiGraphHops.push({
            source: rawChar,
            target: node.title,
            relation: 'Wiki Karakter',
            hasImage: !!refPath,
            excerpt: (node.appearance || node.summary).slice(0, 160)
          });
        }
      }

      // Hop 1B: Resolve detected location directly in the full Wiki
      const rawLoc = (detectedScene?.location || '').trim();
      if (rawLoc) {
        const locNode = this.findWikiNode(wikiNodes, rawLoc, 'location');
        if (locNode) {
          const locImgHit = this.searchVisualCatalog(seriesId, [locNode.title, rawLoc], 1, 'location')[0];
          const locRefPath = locImgHit && !usedRefPaths.has(locImgHit.path) ? locImgHit.path : undefined;
          matchedLocations.push({
            name: locNode.title,
            visualAtmosphere: (locNode.appearance || locNode.summary).slice(0, 260) || locNode.title,
            paletteNotes: undefined,
            refImagePath: locRefPath
          });
          wikiGraphHops.push({
            source: rawLoc,
            target: locNode.title,
            relation: 'Wiki Mekan',
            hasImage: !!locRefPath,
            excerpt: (locNode.appearance || locNode.summary).slice(0, 160)
          });
        }
      }

      // Hop 2: Follow Wiki family/parent edges when relationClues or prompt mentions parents/family!
      const clueText = [
        ...(detectedScene?.relationClues || []),
        detectedScene?.summary || '',
        queryHint || ''
      ]
        .join(' ')
        .trim();

      if (clueText && matchedWikiCharNodes.length > 0 && prioritizedChars.length < 6) {
        for (const baseNode of matchedWikiCharNodes.slice(0, 2)) {
          for (const rel of baseNode.relations) {
            if (!this.relationMatchesClue(rel.relationLabel, clueText)) continue;
            const relNode = this.findWikiNode(wikiNodes, rel.targetTitle, 'character');
            if (!relNode) continue;
            if (includedCharNames.has(relNode.title.toLowerCase())) continue;

            const catHit = this.searchVisualCatalog(
              seriesId,
              [relNode.title, ...relNode.aliases.slice(0, 2)],
              1,
              'portrait'
            )[0];
            let refPath: string | undefined = catHit?.path;
            if (refPath && usedRefPaths.has(refPath)) refPath = undefined;
            if (refPath) usedRefPaths.add(refPath);

            prioritizedChars.push({
              name: relNode.title,
              notes: (relNode.appearance || relNode.summary).slice(0, 240) || undefined,
              referenceImagePath: refPath
            });
            includedCharNames.add(relNode.title.toLowerCase());
            wikiGraphHops.push({
              source: baseNode.title,
              target: relNode.title,
              relation: rel.relationLabel,
              hasImage: !!refPath,
              excerpt: (relNode.appearance || relNode.summary).slice(0, 160)
            });
            if (prioritizedChars.length >= 6) break;
          }
          if (prioritizedChars.length >= 6) break;
        }
      }
    }

    for (const loc of matchedLocations) {
      if (loc.refImagePath && !usedRefPaths.has(loc.refImagePath)) {
        sceneRefImages.push({ label: `Location: ${loc.name}`, path: loc.refImagePath });
        usedRefPaths.add(loc.refImagePath);
        break;
      }
    }

    if (series.visualCatalog && sceneRefImages.length === 0 && (detectedScene?.location || matchedLocations.length > 0)) {
      const catalogTerms = [
        ...(detectedScene?.location ? [detectedScene.location] : []),
        ...matchedLocations.map((l) => l.name)
      ].filter(Boolean);

      const hits = this.searchVisualCatalog(seriesId, catalogTerms, 2, 'location');
      for (const hit of hits) {
        if (!usedRefPaths.has(hit.path)) {
          sceneRefImages.push({ label: hit.label, path: hit.path });
          usedRefPaths.add(hit.path);
          break;
        }
      }
    }

    // Query RAG ONLY when we actually have matched characters, location, or explicit user prompt.
    const ragQueryTerms = [
      ...prioritizedChars.slice(0, 3).map((c) => c.name),
      ...(detectedScene?.location ? [detectedScene.location] : []),
      ...matchedLocations.map((l) => l.name),
      ...(queryHint.trim() ? [queryHint.trim()] : [])
    ].filter(Boolean);

    let ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }> = [];
    if (ragQueryTerms.length > 0) {
      const hasWikiDoc = (series.documents || []).some(
        (d) => (d.volumeTag || '').toLowerCase() === 'wiki'
      );
      const targetVol = volumeTag || (hasWikiDoc ? 'Wiki' : undefined);
      const ragQuery = `${ragQueryTerms.join(' ')} appearance hair eyes outfit color`;
      const rawHits = await this.queryRag(seriesId, ragQuery, 3, targetVol);

      const verifyTokens = tokenizeText(ragQueryTerms.join(' ')).filter((t) => t.length >= 3);
      const filteredHits = rawHits.filter((h) => {
        const lt = h.text.toLowerCase();
        return verifyTokens.some((t) => lt.includes(t));
      });
      ragPassages = filteredHits.slice(0, 2).map((h) => ({
        docTitle: h.docTitle,
        ...(h.volumeTag ? { volumeTag: h.volumeTag } : {}),
        text: h.text.slice(0, 480)
      }));
    }

    const promptParts: string[] = [];
    if (detectedScene?.summary) {
      promptParts.push(`Auto-Detected Page Scene: ${detectedScene.summary}`);
    }
    if (matchedLocations.length > 0) {
      promptParts.push(
        `Series "${series.name}" Location & Lighting Reference: ` +
          matchedLocations
            .map(
              (l) =>
                `${l.name}: ${l.visualAtmosphere}${l.paletteNotes ? ` (Palette: ${l.paletteNotes})` : ''}`
            )
            .join(' | ')
      );
    }
    if (ragPassages.length > 0) {
      promptParts.push(
        `Series Light Novel & Wiki Visual/Atmosphere Lore (follow mentioned hair/eye/outfit/magic colors and lighting): ` +
          ragPassages.map((p) => `[${p.docTitle}] ${p.text}`).join(' || ')
      );
    }

    return {
      seriesName: series.name,
      characters: prioritizedChars,
      locations: matchedLocations,
      sceneRefImages,
      wikiGraphHops,
      ragPassages,
      promptBlock: promptParts.join('\n')
    };
  }

  // ==================== Episode Blueprint & Shared LN Context (DUB-17) ====================

  private getEpisodeContextCachePath(projectId: string): string {
    const videosDir = (ConfigService.getVideosDirectory() || '').trim();
    const baseDir = videosDir
      ? path.join(videosDir, '.dubai-work', 'episode-contexts')
      : path.join(app.getPath('userData'), 'episode-contexts');
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    const safe = (projectId || '_global').trim().replace(/[^a-zA-Z0-9._-]+/g, '_') || '_global';
    return path.join(baseDir, `${safe}.json`);
  }

  getCachedEpisodeSharedContext(projectId: string): EpisodeSharedContext | null {
    try {
      const p = this.getEpisodeContextCachePath(projectId);
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as EpisodeSharedContext;
      if (parsed && parsed.version === 1 && parsed.seriesId) return parsed;
    } catch {
      // ignore corrupted cache
    }
    return null;
  }

  clearCachedEpisodeSharedContext(projectId: string): boolean {
    try {
      const p = this.getEpisodeContextCachePath(projectId);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      return true;
    } catch {
      return false;
    }
  }

  private saveCachedEpisodeSharedContext(ctx: EpisodeSharedContext): void {
    try {
      const p = this.getEpisodeContextCachePath(ctx.projectId);
      fs.writeFileSync(p, JSON.stringify(ctx), 'utf-8');
    } catch (err) {
      console.warn('[SeriesBrain] Failed to save episode context cache:', err);
    }
  }

  private cleanWikiMarkup(raw: string): string {
    return (raw || '')
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ')
      .replace(/<ref[^>]*\/>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/'''?/g, '')
      .replace(/\{\{[^}]+\}\}/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private parseAdaptationSpecs(
    adaptationRaw: string,
    availableVolumeTags: string[]
  ): { volumeTags: string[]; chapterSpecs: WikiEpisodeChapterSpec[] } {
    const cleaned = (adaptationRaw || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
      .trim();
    if (!cleaned || /anime\s*original|filler|none|n\/a/i.test(cleaned)) {
      return { volumeTags: [], chapterSpecs: [] };
    }

    const resolveMatchingVolTag = (volNum: number): string | undefined => {
      const patterns = [
        new RegExp(`^vol(?:ume)?\\.?\\s*0*${volNum}$`, 'i'),
        new RegExp(`\\bvol(?:ume)?\\.?\\s*0*${volNum}\\b`, 'i')
      ];
      for (const pat of patterns) {
        const hit = availableVolumeTags.find((t) => pat.test(t.trim()));
        if (hit) return hit;
      }
      return `Vol ${volNum}`;
    };

    const volumeTags: string[] = [];
    const chapterSpecs: WikiEpisodeChapterSpec[] = [];
    const lines = cleaned.split(/\n+/).map((l) => l.trim()).filter(Boolean);

    for (const line of lines) {
      const volMatch = line.match(/(?:Light\s+Novel\s+)?Vol(?:ume)?\.?\s*(\d+)/i);
      const volumeNum = volMatch ? Number(volMatch[1]) : undefined;
      const volumeTagHint = volumeNum !== undefined ? resolveMatchingVolTag(volumeNum) : undefined;
      if (volumeTagHint && !volumeTags.includes(volumeTagHint)) {
        volumeTags.push(volumeTagHint);
      }

      const chapters: WikiEpisodeChapterSpec['chapters'] = [];
      if (/\bprologue\b/i.test(line)) {
        chapters.push({ type: 'prologue', label: 'Prologue' });
      }
      if (/\bside[\s-]*story\b/i.test(line)) {
        chapters.push({ type: 'side', label: 'Side Story' });
      }
      if (/\bextra\s+chapter\b/i.test(line)) {
        chapters.push({ type: 'extra', label: 'Extra Chapter' });
      }
      if (/\binterlude\b/i.test(line)) {
        chapters.push({ type: 'interlude', label: 'Interlude' });
      }
      if (/\bepilogue\b/i.test(line)) {
        chapters.push({ type: 'epilogue', label: 'Epilogue' });
      }

      const rangeMatches = Array.from(line.matchAll(/chapters?\s*(\d+)\s*(?:[-–—to]+\s*(\d+))?/gi));
      for (const m of rangeMatches) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : start;
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 15) {
          for (let n = start; n <= end; n++) {
            chapters.push({ type: 'chapter', num: n, label: `Chapter ${n}` });
          }
        }
      }

      if (volumeNum !== undefined || chapters.length > 0) {
        chapterSpecs.push({ volumeNum, volumeTagHint, chapters });
      }
    }

    return { volumeTags, chapterSpecs };
  }

  listWikiEpisodes(seriesId: string): WikiEpisodeBlueprint[] {
    const series = this.getSeries(seriesId);
    if (!series) return [];
    const wikiPath = (series.visualCatalog?.wikiJsonlPath || '').trim();
    if (!wikiPath || !fs.existsSync(wikiPath)) return [];

    const cached = this.wikiEpisodesCache.get(series.id);
    if (cached && cached.path === wikiPath) {
      return cached.episodes;
    }

    const availableVolumeTags = Array.from(
      new Set((series.documents || []).map((d) => (d.volumeTag || '').trim()).filter(Boolean))
    );

    const episodes: WikiEpisodeBlueprint[] = [];
    try {
      const raw = fs.readFileSync(wikiPath, 'utf-8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let obj: { title?: string; wikitext?: string };
        try {
          obj = JSON.parse(line) as { title?: string; wikitext?: string };
        } catch {
          continue;
        }
        const wt = obj.wikitext || '';
        const title = (obj.title || '').trim();
        if (!title || !/\{\{Infobox Anime Episode/i.test(wt)) continue;

        const infoboxStart = wt.search(/\{\{Infobox Anime Episode/i);
        const infoboxSlice = wt.slice(infoboxStart, infoboxStart + 2500);
        const seasonMatch = infoboxSlice.match(/\|\s*season\s*=\s*(\d+)/i);
        const episodeMatch = infoboxSlice.match(/\|\s*episode\s*=\s*(\d+)/i);
        if (!seasonMatch || !episodeMatch) continue;

        const season = Number(seasonMatch[1]);
        const episode = Number(episodeMatch[1]);
        if (!Number.isFinite(season) || !Number.isFinite(episode)) continue;

        const adaptMatch = infoboxSlice.match(/\|\s*adaptation\s*=\s*([^\n}]+)/i);
        const adaptationRaw = adaptMatch ? adaptMatch[1].trim() : '';

        const plotMatch =
          wt.match(/==\s*Plot\s*==([\s\S]*?)(?:\n==[^=]|$)/i) ||
          wt.match(/==\s*Synopsis\s*==([\s\S]*?)(?:\n==[^=]|$)/i);
        const plot = plotMatch ? this.cleanWikiMarkup(plotMatch[1]).slice(0, 1200) : '';

        const charsMatch = wt.match(/==\s*Characters\s*==([\s\S]*?)(?:\n==[^=]|$)/i);
        const characters: string[] = [];
        if (charsMatch) {
          const seen = new Set<string>();
          for (const cLine of charsMatch[1].split(/\r?\n/)) {
            if (!/^\s*\*/.test(cLine)) continue;
            const linkMatches = Array.from(cLine.matchAll(/\[\[([^\]]+)\]\]/g));
            if (linkMatches.length === 0) continue;
            const rawLink = linkMatches[0][1];
            let name = rawLink;
            if (rawLink.includes('|')) {
              const [target, display] = rawLink.split('|');
              name = target.includes('#') ? display : target;
            } else if (rawLink.includes('#')) {
              name = rawLink.split('#').pop() || rawLink;
            }
            const cleanName = name.trim();
            if (cleanName && !seen.has(cleanName.toLowerCase())) {
              seen.add(cleanName.toLowerCase());
              characters.push(cleanName);
            }
          }
        }

        const { volumeTags, chapterSpecs } = this.parseAdaptationSpecs(
          adaptationRaw,
          availableVolumeTags
        );
        const key = `S${season}E${String(episode).padStart(2, '0')}`;
        episodes.push({
          key,
          season,
          episode,
          title,
          adaptationRaw: this.cleanWikiMarkup(adaptationRaw),
          volumeTags,
          chapterSpecs,
          plot,
          characters
        });
      }
    } catch (err) {
      console.warn('[SeriesBrain] Failed to parse wiki episodes:', err);
    }

    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    this.wikiEpisodesCache.set(series.id, { path: wikiPath, episodes });
    return episodes;
  }

  guessEpisodeKeyFromName(name: string): string | null {
    const s = (name || '').trim();
    if (!s) return null;
    const se =
      s.match(/\bS0*(\d+)\s*[._-]?\s*E0*(\d+)\b/i) ||
      s.match(/season\s*0*(\d+)\D+ep(?:isode)?\s*0*(\d+)/i);
    if (se) {
      return `S${Number(se[1])}E${String(Number(se[2])).padStart(2, '0')}`;
    }
    const epOnly = s.match(/\b(?:ep(?:isode)?|b[öo]l[üu]m)\s*[-_.]?\s*0*(\d{1,3})\b/i);
    if (epOnly) {
      return `S1E${String(Number(epOnly[1])).padStart(2, '0')}`;
    }
    return null;
  }

  private extractTextChapterSpans(
    chunks: SeriesRagChunk[],
    specs: WikiEpisodeChapterSpec[]
  ): EpisodeLnSpan[] {
    if (chunks.length === 0 || specs.length === 0) return [];
    const spans: EpisodeLnSpan[] = [];

    for (const spec of specs) {
      if (!spec.volumeTagHint || spec.chapters.length === 0) continue;
      const volChunks = chunks
        .filter((c) => (c.volumeTag || '').toLowerCase() === spec.volumeTagHint!.toLowerCase())
        .sort((a, b) => a.chunkIndex - b.chunkIndex);
      if (volChunks.length < 10) continue;

      const minBodyIdx = Math.max(2, Math.floor(volChunks.length * 0.04));

      const headingPositions: Array<{
        pos: number;
        chunkIndex: number;
        label: string;
        type: string;
        num?: number;
      }> = [];
      const headingRegex =
        /(?:^|\n)\s*(Prologue|Epilogue|Interlude|Side\s*Story|Extra\s+Chapter|Chapter\s+(\d+))\b/gim;
      for (let i = minBodyIdx; i < volChunks.length; i++) {
        const text = volChunks[i].text;
        headingRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = headingRegex.exec(text)) !== null) {
          const full = m[1].trim();
          const num = m[2] ? Number(m[2]) : undefined;
          const low = full.toLowerCase();
          const type = low.startsWith('chapter')
            ? 'chapter'
            : low.startsWith('prologue')
              ? 'prologue'
              : low.startsWith('epilogue')
                ? 'epilogue'
                : low.startsWith('interlude')
                  ? 'interlude'
                  : low.startsWith('side')
                    ? 'side'
                    : 'extra';
          headingPositions.push({ pos: i, chunkIndex: volChunks[i].chunkIndex, label: full, type, num });
        }
      }

      if (headingPositions.length < 3) continue;

      let matchedStartPos = -1;
      let matchedEndPos = -1;
      for (const wanted of spec.chapters) {
        const hIdx = headingPositions.findIndex((h) =>
          wanted.type === 'chapter'
            ? h.type === 'chapter' && h.num === wanted.num
            : h.type === wanted.type
        );
        if (hIdx < 0) continue;
        const startPos = headingPositions[hIdx].pos;
        const endPos =
          hIdx + 1 < headingPositions.length
            ? Math.max(startPos, headingPositions[hIdx + 1].pos - 1)
            : volChunks.length - 1;
        if (matchedStartPos < 0 || startPos < matchedStartPos) matchedStartPos = startPos;
        if (endPos > matchedEndPos) matchedEndPos = endPos;
      }

      if (matchedStartPos >= 0 && matchedEndPos >= matchedStartPos) {
        const first = volChunks[matchedStartPos];
        const last = volChunks[matchedEndPos];
        spans.push({
          docId: first.docId,
          docTitle: first.docTitle,
          volumeTag: first.volumeTag,
          startChunk: first.chunkIndex,
          endChunk: last.chunkIndex,
          chunkCount: matchedEndPos - matchedStartPos + 1,
          hitCount: spec.chapters.length,
          avgScore: 1,
          kind: 'wiki-chapter'
        });
      }
    }

    return spans;
  }

  private mergeChunkTextsWithCap(
    allChunks: SeriesRagChunk[],
    spans: EpisodeLnSpan[],
    maxChars = 76_000
  ): { text: string; finalSpans: EpisodeLnSpan[]; estimatedTokens: number } {
    const byDoc = new Map<string, Map<number, SeriesRagChunk>>();
    for (const c of allChunks) {
      let map = byDoc.get(c.docId);
      if (!map) {
        map = new Map();
        byDoc.set(c.docId, map);
      }
      map.set(c.chunkIndex, c);
    }

    const parts: string[] = [];
    const finalSpans: EpisodeLnSpan[] = [];
    let usedChars = 0;

    for (const span of spans) {
      if (usedChars >= maxChars) break;
      const docMap = byDoc.get(span.docId);
      if (!docMap) continue;

      const header = `\n=== [${span.docTitle}${span.volumeTag ? ` · ${span.volumeTag}` : ''} · Chunks ${span.startChunk}–${span.endChunk}] ===\n`;
      const chunkTexts: string[] = [];
      let actualEnd = span.startChunk;
      let includedCount = 0;

      for (let idx = span.startChunk; idx <= span.endChunk; idx++) {
        const chunk = docMap.get(idx);
        if (!chunk) continue;
        const body = includedCount > 0 && chunk.text.length > 220 ? chunk.text.slice(160) : chunk.text;
        if (usedChars + header.length + body.length > maxChars && includedCount > 0) {
          break;
        }
        chunkTexts.push(body);
        usedChars += body.length + 1;
        actualEnd = idx;
        includedCount++;
      }

      if (includedCount > 0) {
        parts.push(header + chunkTexts.join('\n'));
        usedChars += header.length;
        finalSpans.push({
          ...span,
          endChunk: actualEnd,
          chunkCount: includedCount
        });
      }
    }

    const text = parts.join('\n').trim();
    const estimatedTokens = Math.ceil(text.length / 4);
    return { text, finalSpans, estimatedTokens };
  }

  async resolveEpisodeSharedContext(
    req: ResolveEpisodeContextRequest
  ): Promise<EpisodeSharedContext | null> {
    const series = this.getSeries(req.seriesId);
    if (!series) return null;
    if (req.episodeKey === 'off') return null;

    const cleanLines = (req.originalLines || [])
      .map((l) => (l || '').trim())
      .filter((l) => l.length > 2);

    const episodes = this.listWikiEpisodes(req.seriesId);
    const desiredKey =
      (req.episodeKey && req.episodeKey !== 'auto' ? req.episodeKey : null) ||
      this.guessEpisodeKeyFromName(req.projectName || '');
    const blueprint = desiredKey
      ? episodes.find((e) => e.key.toLowerCase() === desiredKey.toLowerCase()) || null
      : null;

    const ragSettings = ConfigService.getStudioSettings().rag;
    const tokenBudget = req.episodeTokenBudget ?? ragSettings.episodeTokenBudget;
    const gapLimit = req.clusterMaxGapChunks ?? ragSettings.clusterMaxGapChunks;
    const minProbeVotes = req.clusterMinProbeVotes ?? ragSettings.clusterMinProbeVotes;

    const sampleSig = [
      cleanLines.length,
      cleanLines[0]?.slice(0, 30) || '',
      cleanLines[Math.floor(cleanLines.length / 2)]?.slice(0, 30) || '',
      cleanLines[cleanLines.length - 1]?.slice(0, 30) || ''
    ].join('|');
    const tuningSig =
      tokenBudget === 19000 && gapLimit === 15 && minProbeVotes === 2
        ? ''
        : `|b${tokenBudget}|g${gapLimit}|v${minProbeVotes}`;
    const fingerprint = crypto
      .createHash('sha1')
      .update(
        `${req.seriesId}|${blueprint?.key || desiredKey || ''}|${req.volumeTag || ''}|${sampleSig}${tuningSig}`
      )
      .digest('hex')
      .slice(0, 16);

    if (!req.forceRefresh) {
      const cached = this.getCachedEpisodeSharedContext(req.projectId);
      if (cached && cached.fingerprint === fingerprint) {
        return cached;
      }
    }

    const wikiNodes = this.loadWikiGraph(series);
    const episodeCharacters: EpisodeSharedContext['episodeCharacters'] = [];
    const seenChar = new Set<string>();
    if (blueprint && blueprint.characters.length > 0) {
      for (const name of blueprint.characters) {
        const node = this.findWikiNode(wikiNodes, name, 'character');
        if (node && !seenChar.has(node.title.toLowerCase())) {
          seenChar.add(node.title.toLowerCase());
          episodeCharacters.push({
            name: node.title,
            gender: node.gender,
            ...(node.personality ? { personality: node.personality.slice(0, 220) } : {}),
            ...(!node.personality && node.summary ? { summary: node.summary.slice(0, 200) } : {}),
            ...(node.relations.length > 0
              ? {
                  relations: node.relations.slice(0, 6).map((r) => ({
                    targetName: r.targetTitle,
                    relation: r.relationLabel
                  }))
                }
              : {})
          });
        } else if (!seenChar.has(name.toLowerCase())) {
          seenChar.add(name.toLowerCase());
          episodeCharacters.push({ name, gender: 'unknown' });
        }
      }
    }

    const allChunks = this.loadRagChunks(req.seriesId);
    const lnChunks = allChunks.filter((c) => (c.volumeTag || '').toLowerCase() !== 'wiki');

    let spans: EpisodeLnSpan[] = [];
    let mode: EpisodeSharedContext['mode'] = 'no-hit';
    let confidence = 0;
    let probeCount = 0;
    let probeHits = 0;

    if (blueprint && blueprint.chapterSpecs.length > 0) {
      spans = this.extractTextChapterSpans(lnChunks, blueprint.chapterSpecs);
      if (spans.length > 0) {
        mode = 'wiki-chapter';
        confidence = 0.96;
      }
    }

    if (spans.length === 0 && lnChunks.length > 0 && cleanLines.length > 0) {
      const targetVolumes =
        blueprint && blueprint.volumeTags.length > 0
          ? blueprint.volumeTags
          : req.volumeTag
            ? [req.volumeTag]
            : [];

      const desiredProbes = Math.min(8, Math.max(3, Math.ceil(cleanLines.length / 35)));
      const probes: string[] = [];
      for (let i = 0; i < desiredProbes; i++) {
        const start = Math.floor((i * cleanLines.length) / desiredProbes);
        const end = Math.min(cleanLines.length, start + 14);
        const text = cleanLines.slice(start, end).join(' ').slice(0, 900).trim();
        if (text.length >= 25) probes.push(text);
      }
      if (blueprint?.plot && blueprint.plot.length >= 40) {
        probes.push(blueprint.plot.slice(0, 900));
      }
      probeCount = probes.length;

      const chunkById = new Map(lnChunks.map((c) => [c.id, c]));
      type HitVote = {
        docId: string;
        docTitle: string;
        volumeTag?: string;
        chunkIndex: number;
        score: number;
        probeIdx: number;
      };
      const votes: HitVote[] = [];

      const searchVols = targetVolumes.length > 0 ? targetVolumes : [undefined];
      for (let pIdx = 0; pIdx < probes.length; pIdx++) {
        for (const vol of searchVols) {
          const hits = await this.queryRag(req.seriesId, probes[pIdx], 3, vol);
          for (const h of hits) {
            const c = chunkById.get(h.chunkId);
            if (!c) continue;
            if ((c.volumeTag || '').toLowerCase() === 'wiki') continue;
            votes.push({
              docId: c.docId,
              docTitle: c.docTitle,
              volumeTag: c.volumeTag,
              chunkIndex: c.chunkIndex,
              score: h.score,
              probeIdx: pIdx
            });
          }
        }
      }

      probeHits = new Set(votes.map((v) => v.probeIdx)).size;

      const byDocVotes = new Map<string, HitVote[]>();
      for (const v of votes) {
        const arr = byDocVotes.get(v.docId) || [];
        arr.push(v);
        byDocVotes.set(v.docId, arr);
      }

      const rawClusters: Array<{
        docId: string;
        docTitle: string;
        volumeTag?: string;
        startChunk: number;
        endChunk: number;
        distinctProbes: number;
        hitCount: number;
        avgScore: number;
      }> = [];

      const GAP_LIMIT = gapLimit;
      for (const [docId, docVotes] of byDocVotes.entries()) {
        const sorted = [...docVotes].sort((a, b) => a.chunkIndex - b.chunkIndex);
        let cur: HitVote[] = [sorted[0]];
        const flushCluster = () => {
          const distinctProbes = new Set(cur.map((v) => v.probeIdx)).size;
          if (distinctProbes >= minProbeVotes) {
            const avgScore = cur.reduce((s, v) => s + v.score, 0) / cur.length;
            rawClusters.push({
              docId,
              docTitle: cur[0].docTitle,
              volumeTag: cur[0].volumeTag,
              startChunk: Math.max(0, cur[0].chunkIndex - 2),
              endChunk: cur[cur.length - 1].chunkIndex + 2,
              distinctProbes,
              hitCount: cur.length,
              avgScore: Math.round(avgScore * 10000) / 10000
            });
          }
        };

        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i].chunkIndex - sorted[i - 1].chunkIndex <= GAP_LIMIT) {
            cur.push(sorted[i]);
          } else {
            flushCluster();
            cur = [sorted[i]];
          }
        }
        flushCluster();
      }

      rawClusters.sort(
        (a, b) =>
          b.distinctProbes - a.distinctProbes || b.hitCount - a.hitCount || b.avgScore - a.avgScore
      );
      const selected = rawClusters.slice(0, 3);

      const minPrimaryProbes =
        targetVolumes.length > 0 ? minProbeVotes : Math.min(5, minProbeVotes + 1);
      if (selected.length > 0 && selected[0].distinctProbes >= minPrimaryProbes) {
        spans = selected.map((c, idx) => ({
          docId: c.docId,
          docTitle: c.docTitle,
          volumeTag: c.volumeTag,
          startChunk: c.startChunk,
          endChunk: c.endChunk,
          chunkCount: c.endChunk - c.startChunk + 1,
          hitCount: c.hitCount,
          avgScore: c.avgScore,
          kind: idx === 0 ? 'primary-span' : 'secondary-span'
        }));
        mode = 'episode-span';
        confidence = Math.min(
          0.95,
          Math.round((selected[0].distinctProbes / Math.max(1, probeCount)) * 100) / 100
        );
      }
    }

    const merged =
      spans.length > 0
        ? this.mergeChunkTextsWithCap(lnChunks, spans, tokenBudget * 4)
        : { text: '', finalSpans: [], estimatedTokens: 0 };

    const result: EpisodeSharedContext = {
      version: 1,
      createdAt: Date.now(),
      seriesId: series.id,
      seriesName: series.name,
      projectId: req.projectId,
      ...(blueprint?.key ? { episodeKey: blueprint.key } : desiredKey ? { episodeKey: desiredKey } : {}),
      ...(blueprint?.title ? { episodeTitle: blueprint.title } : {}),
      ...(req.volumeTag
        ? { volumeTag: req.volumeTag }
        : blueprint?.volumeTags[0]
          ? { volumeTag: blueprint.volumeTags[0] }
          : {}),
      mode: merged.text ? mode : 'no-hit',
      confidence: merged.text ? confidence : 0,
      ...(blueprint?.adaptationRaw ? { adaptationRaw: blueprint.adaptationRaw } : {}),
      ...(blueprint?.plot ? { plot: blueprint.plot } : {}),
      episodeCharacters,
      lnSpans: merged.finalSpans,
      lnContextText: merged.text,
      estimatedTokens: merged.estimatedTokens,
      probeCount,
      probeHits,
      fingerprint
    };

    this.saveCachedEpisodeSharedContext(result);
    return result;
  }
}
