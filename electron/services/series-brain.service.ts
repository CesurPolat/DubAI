import { app, dialog, ipcMain, WebContents } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from './config.service';

export interface SeriesCharacterRelation {
  targetName: string;
  formality: 'sen' | 'siz';
  note?: string;
}

export interface SeriesCharacterVisual {
  hairColor?: string;
  eyeColor?: string;
  outfitColor?: string;
  skinTone?: string;
  auraColor?: string;
  notes?: string;
}

export interface SeriesCharacter {
  id: string;
  name: string;
  aliases: string[];
  gender: 'female' | 'male' | 'unknown';
  ageGroup: 'child' | 'young' | 'adult' | 'mature';
  personality?: string;
  speechStyle?: string;
  relations: SeriesCharacterRelation[];
  visual: SeriesCharacterVisual;
  preferredVoice?: string;
  refImagePaths: string[];
  volumeTag?: string;
}

export interface SeriesGlossaryItem {
  id: string;
  sourceTerm: string;
  targetTerm: string;
  category: 'skill' | 'place' | 'title' | 'item' | 'other';
  note?: string;
}

export interface SeriesLocation {
  id: string;
  name: string;
  visualAtmosphere: string;
  paletteNotes?: string;
  refImagePath?: string;
}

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

export interface SeriesBible {
  id: string;
  name: string;
  description?: string;
  createdAt: number;
  updatedAt: number;
  characters: SeriesCharacter[];
  glossary: SeriesGlossaryItem[];
  locations: SeriesLocation[];
  documents: SeriesDocumentMeta[];
  visualCatalog?: SeriesVisualCatalogConfig;
}

export interface SeriesSummary {
  id: string;
  name: string;
  description?: string;
  characterCount: number;
  glossaryCount: number;
  locationCount: number;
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
    speechStyle?: string;
    relations?: SeriesCharacterRelation[];
  }>;
  glossary: Array<{ sourceTerm: string; targetTerm: string; note?: string }>;
  ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }>;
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

export interface SeriesExtractResult {
  addedCharacters: number;
  updatedCharacters: number;
  addedGlossary: number;
  addedLocations: number;
  bible: SeriesBible;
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
      nodesByLowerTitle: Map<
        string,
        {
          title: string;
          isCharacter: boolean;
          isLocation: boolean;
          appearance: string;
          summary: string;
          relations: Array<{ targetTitle: string; relationLabel: string }>;
        }
      >;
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

  private getBiblePath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'bible.json');
  }

  private getRagIndexPath(seriesId: string): string {
    return path.join(this.getSeriesDir(seriesId), 'rag_index.json');
  }

  private getRefsDir(seriesId: string): string {
    const dir = path.join(this.getSeriesDir(seriesId), 'refs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private emitProgress(stage: string, label: string, progress: number): void {
    try {
      this.webContents?.send('pipeline:progress', { stage, label, progress });
    } catch {
      // ignore
    }
  }

  private initListeners(): void {
    ipcMain.handle('seriesList', () => this.listSeries());
    ipcMain.handle('seriesGet', (_e, seriesId: string) => this.getSeries(seriesId));
    ipcMain.handle('seriesCreate', (_e, name: string, description?: string) =>
      this.createSeries(name, description)
    );
    ipcMain.handle('seriesUpdate', (_e, bible: SeriesBible) => this.saveSeries(bible));
    ipcMain.handle('seriesDelete', (_e, seriesId: string) => this.deleteSeries(seriesId));
    ipcMain.handle('seriesImportRefImage', (_e, seriesId: string) =>
      this.importRefImage(seriesId)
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
      'seriesExtractBibleFromLn',
      (_e, seriesId: string, docId?: string) => this.extractBibleFromLn(seriesId, docId)
    );
    ipcMain.handle(
      'seriesQueryRag',
      (_e, seriesId: string, query: string, topK?: number, volumeTag?: string) =>
        this.queryRag(seriesId, query, topK ?? 5, volumeTag)
    );
  }

  listSeries(): SeriesSummary[] {
    const root = this.getRootDir();
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const list: SeriesSummary[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const biblePath = path.join(root, ent.name, 'bible.json');
      if (!fs.existsSync(biblePath)) continue;
      try {
        const bible = JSON.parse(fs.readFileSync(biblePath, 'utf-8')) as SeriesBible;
        const totalChunks = (bible.documents || []).reduce((sum, d) => sum + (d.chunkCount || 0), 0);
        const embeddedChunks = (bible.documents || []).reduce(
          (sum, d) => sum + (d.embeddedCount || 0),
          0
        );
        list.push({
          id: bible.id,
          name: bible.name,
          description: bible.description,
          characterCount: bible.characters?.length || 0,
          glossaryCount: bible.glossary?.length || 0,
          locationCount: bible.locations?.length || 0,
          documentCount: bible.documents?.length || 0,
          totalChunks,
          embeddedChunks,
          updatedAt: bible.updatedAt || bible.createdAt || 0
        });
      } catch {
        // skip corrupted entry
      }
    }

    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSeries(seriesId: string): SeriesBible | null {
    if (!seriesId) return null;
    const biblePath = this.getBiblePath(seriesId);
    if (!fs.existsSync(biblePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(biblePath, 'utf-8')) as SeriesBible;
    } catch {
      return null;
    }
  }

  createSeries(name: string, description?: string): SeriesBible {
    const cleanName = (name || '').trim() || 'Yeni Seri';
    const now = Date.now();
    const bible: SeriesBible = {
      id: makeId('ser'),
      name: cleanName,
      description: (description || '').trim(),
      createdAt: now,
      updatedAt: now,
      characters: [],
      glossary: [],
      locations: [],
      documents: []
    };
    this.saveSeries(bible);
    return bible;
  }

  saveSeries(bible: SeriesBible): SeriesBible {
    const next: SeriesBible = {
      ...bible,
      updatedAt: Date.now(),
      characters: Array.isArray(bible.characters) ? bible.characters : [],
      glossary: Array.isArray(bible.glossary) ? bible.glossary : [],
      locations: Array.isArray(bible.locations) ? bible.locations : [],
      documents: Array.isArray(bible.documents) ? bible.documents : []
    };
    fs.writeFileSync(this.getBiblePath(next.id), JSON.stringify(next, null, 2), 'utf-8');
    return next;
  }

  deleteSeries(seriesId: string): boolean {
    if (!seriesId) return false;
    const dir = this.getSeriesDir(seriesId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    }
    return false;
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

  async importRefImage(seriesId: string): Promise<string | null> {
    const res = await dialog.showOpenDialog({
      title: 'Karakter / Mekan Referans Görseli Seç',
      properties: ['openFile'],
      filters: [{ name: 'Görseller', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
    });
    if (res.canceled || !res.filePaths[0]) return null;

    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase() || '.png';
    const base = path.basename(src, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
    const dst = path.join(this.getRefsDir(seriesId), `${base}_${Date.now()}${ext}`);
    fs.copyFileSync(src, dst);
    return dst;
  }

  saveRefImageBuffer(seriesId: string, baseName: string, ext: string, buffer: Buffer): string {
    const safeExt = /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.jpg';
    const base = (baseName || 'ref').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'ref';
    const dst = path.join(this.getRefsDir(seriesId), `${base}_${Date.now()}${safeExt}`);
    fs.writeFileSync(dst, buffer);
    return dst;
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
  ): Promise<SeriesBible | null> {
    const bible = this.getSeries(seriesId);
    if (!bible) throw new Error('Seri bulunamadı.');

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

    bible.documents = [...(bible.documents || []), docMeta];
    const saved = this.saveSeries(bible);
    this.emitProgress(
      'series',
      `"${fileName}" indekslendi (${newChunks.length} parça hazır).`,
      100
    );
    return saved;
  }

  deleteDocument(seriesId: string, docId: string): SeriesBible | null {
    const bible = this.getSeries(seriesId);
    if (!bible) return null;
    bible.documents = (bible.documents || []).filter((d) => d.id !== docId);
    const remaining = this.loadRagChunks(seriesId).filter((c) => c.docId !== docId);
    this.saveRagChunks(seriesId, remaining);
    return this.saveSeries(bible);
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
        model: 'openai/text-embedding-3-small',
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
        model: 'text-embedding-3-small',
        extraHeaders: {}
      };
    }
    if (openRouterKey) {
      return {
        endpoint: 'https://openrouter.ai/api/v1/embeddings',
        apiKey: openRouterKey,
        model: 'openai/text-embedding-3-small',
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
    };
    const rows = (data.data || []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return rows.map((r) => (r.embedding || []).map((v) => Math.round(v * 1e5) / 1e5));
  }

  async embedSeriesIndex(seriesId: string): Promise<SeriesBible> {
    const bible = this.getSeries(seriesId);
    if (!bible) throw new Error('Seri bulunamadı.');

    const chunks = this.loadRagChunks(seriesId);
    const pending = chunks.filter((c) => !c.embedding || c.embedding.length === 0);
    if (pending.length === 0) {
      this.emitProgress('series', 'Tüm LN parçalarının vektör indeksi zaten güncel.', 100);
      return bible;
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
    bible.documents = (bible.documents || []).map((d) => ({
      ...d,
      embeddedCount: countByDoc.get(d.id) || 0
    }));
    const saved = this.saveSeries(bible);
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

  private getLlmConfig(): {
    provider: 'openai' | 'openrouter';
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } {
    const provider = ConfigService.get('aiProvider') || 'openai';
    if (provider === 'openrouter') {
      const apiKey = (ConfigService.get('openRouterToken') || '').trim();
      if (!apiKey) throw new Error('OpenRouter API anahtarı tanımlı değil.');
      return {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey,
        model: (ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini').trim(),
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio'
        }
      };
    }
    const apiKey = (ConfigService.get('gptToken') || '').trim();
    if (!apiKey) throw new Error('OpenAI API anahtarı tanımlı değil.');
    return {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey,
      model: 'gpt-4o-mini',
      extraHeaders: {}
    };
  }

  /**
   * Uses the active LLM to automatically extract structured character profiles (colors, personality,
   * speech style, sen/siz relations), glossary terms, and locations from uploaded Light Novel chunks,
   * merging non-destructively into bible.json.
   */
  async extractBibleFromLn(seriesId: string, docId?: string): Promise<SeriesExtractResult> {
    const bible = this.getSeries(seriesId);
    if (!bible) throw new Error('Seri bulunamadı.');

    const allChunks = this.loadRagChunks(seriesId);
    const targetChunks = docId ? allChunks.filter((c) => c.docId === docId) : allChunks;
    if (targetChunks.length === 0) {
      throw new Error('Önce bu seriye en az bir Light Novel (.epub / .txt / .pdf) belgesi yükleyin.');
    }

    // Sample up to 20 representative chunks evenly across the document (~20k chars)
    const maxSamples = 20;
    const sampled: SeriesRagChunk[] = [];
    if (targetChunks.length <= maxSamples) {
      sampled.push(...targetChunks);
    } else {
      for (let i = 0; i < maxSamples; i++) {
        const idx = Math.floor((i * (targetChunks.length - 1)) / (maxSamples - 1));
        sampled.push(targetChunks[idx]);
      }
    }

    const excerptText = sampled
      .map((c, i) => `--- EXCERPT ${i + 1} (${c.docTitle}${c.volumeTag ? ' / ' + c.volumeTag : ''}) ---\n${c.text}`)
      .join('\n\n')
      .slice(0, 24000);

    this.emitProgress('series', 'Light Novel analiz ediliyor: karakterler, renkler ve sözlük çıkarılıyor...', 35);

    const cfg = this.getLlmConfig();
    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            `You are an expert anime/manga localization director and visual art bible builder. ` +
            `Analyze the provided Light Novel excerpts for the series "${bible.name}" and extract a structured Series Bible in Turkish (for notes/descriptions/targetTerm) + English/original names. ` +
            `Extract ONLY facts clearly supported by the text (do not invent random colors if not mentioned). ` +
            `Return ONLY raw valid JSON (no markdown fences) in this exact schema: ` +
            `{` +
            `"characters":[{"name":"...","aliases":["..."],"gender":"female|male|unknown","ageGroup":"child|young|adult|mature","personality":"kısa kişilik","speechStyle":"konuşma tarzı (ör. kibar, alaycı, soğukkanlı)","relations":[{"targetName":"...","formality":"sen|siz","note":"..."}],"visual":{"hairColor":"...","eyeColor":"...","outfitColor":"...","skinTone":"...","auraColor":"...","notes":"..."}}],` +
            `"glossary":[{"sourceTerm":"...","targetTerm":"Türkçe karşılık","category":"skill|place|title|item|other","note":"..."}],` +
            `"locations":[{"name":"...","visualAtmosphere":"ışık/atmosfer tarifi","paletteNotes":"renk tonları"}]` +
            `}`
        },
        {
          role: 'user',
          content: excerptText
        }
      ]
    };
    if (cfg.provider === 'openai') {
      body['response_format'] = { type: 'json_object' };
    }

    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`LN analiz hatası (${response.status}): ${errText.slice(0, 220)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = (data.choices?.[0]?.message?.content || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    const jsonStr = firstBrace !== -1 && lastBrace > firstBrace ? raw.slice(firstBrace, lastBrace + 1) : raw;
    const parsed = JSON.parse(jsonStr) as {
      characters?: Array<Partial<SeriesCharacter>>;
      glossary?: Array<Partial<SeriesGlossaryItem>>;
      locations?: Array<Partial<SeriesLocation>>;
    };

    let addedCharacters = 0;
    let updatedCharacters = 0;
    let addedGlossary = 0;
    let addedLocations = 0;

    // Non-destructive merge for characters
    for (const c of parsed.characters || []) {
      const name = (c.name || '').trim();
      if (!name) continue;
      const existing = bible.characters.find(
        (x) =>
          x.name.toLowerCase() === name.toLowerCase() ||
          x.aliases.some((a) => a.toLowerCase() === name.toLowerCase())
      );

      if (existing) {
        let changed = false;
        if (!existing.personality && c.personality) {
          existing.personality = c.personality;
          changed = true;
        }
        if (!existing.speechStyle && c.speechStyle) {
          existing.speechStyle = c.speechStyle;
          changed = true;
        }
        if (c.visual) {
          existing.visual = {
            hairColor: existing.visual.hairColor || c.visual.hairColor,
            eyeColor: existing.visual.eyeColor || c.visual.eyeColor,
            outfitColor: existing.visual.outfitColor || c.visual.outfitColor,
            skinTone: existing.visual.skinTone || c.visual.skinTone,
            auraColor: existing.visual.auraColor || c.visual.auraColor,
            notes: existing.visual.notes || c.visual.notes
          };
          changed = true;
        }
        if (changed) updatedCharacters++;
      } else {
        bible.characters.push({
          id: makeId('chr'),
          name,
          aliases: Array.isArray(c.aliases) ? c.aliases.filter((a) => typeof a === 'string' && a.trim()) : [],
          gender: c.gender === 'female' || c.gender === 'male' ? c.gender : 'unknown',
          ageGroup:
            c.ageGroup === 'child' || c.ageGroup === 'young' || c.ageGroup === 'mature'
              ? c.ageGroup
              : 'adult',
          personality: (c.personality || '').trim() || undefined,
          speechStyle: (c.speechStyle || '').trim() || undefined,
          relations: Array.isArray(c.relations)
            ? c.relations
                .filter((r) => r && r.targetName)
                .map((r) => ({
                  targetName: String(r.targetName).trim(),
                  formality: r.formality === 'siz' ? 'siz' : 'sen',
                  note: r.note ? String(r.note).trim() : undefined
                }))
            : [],
          visual: {
            hairColor: c.visual?.hairColor || undefined,
            eyeColor: c.visual?.eyeColor || undefined,
            outfitColor: c.visual?.outfitColor || undefined,
            skinTone: c.visual?.skinTone || undefined,
            auraColor: c.visual?.auraColor || undefined,
            notes: c.visual?.notes || undefined
          },
          refImagePaths: []
        });
        addedCharacters++;
      }
    }

    // Non-destructive merge for glossary
    for (const g of parsed.glossary || []) {
      const src = (g.sourceTerm || '').trim();
      const tgt = (g.targetTerm || '').trim();
      if (!src || !tgt) continue;
      if (bible.glossary.some((x) => x.sourceTerm.toLowerCase() === src.toLowerCase())) continue;
      bible.glossary.push({
        id: makeId('gls'),
        sourceTerm: src,
        targetTerm: tgt,
        category:
          g.category === 'skill' ||
          g.category === 'place' ||
          g.category === 'title' ||
          g.category === 'item'
            ? g.category
            : 'other',
        note: (g.note || '').trim() || undefined
      });
      addedGlossary++;
    }

    // Non-destructive merge for locations
    for (const loc of parsed.locations || []) {
      const name = (loc.name || '').trim();
      if (!name) continue;
      if (bible.locations.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
      bible.locations.push({
        id: makeId('loc'),
        name,
        visualAtmosphere: (loc.visualAtmosphere || '').trim(),
        paletteNotes: (loc.paletteNotes || '').trim() || undefined
      });
      addedLocations++;
    }

    const saved = this.saveSeries(bible);
    this.emitProgress(
      'series',
      `LN analizi tamamlandı: +${addedCharacters} karakter, +${addedGlossary} terim, +${addedLocations} mekan.`,
      100
    );
    return {
      addedCharacters,
      updatedCharacters,
      addedGlossary,
      addedLocations,
      bible: saved
    };
  }

  /**
   * Builds canonical cast list for Anime character analysis (analyzeCharacters).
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
    const bible = this.getSeries(seriesId);
    if (!bible) return [];
    return bible.characters.map((c) => ({
      name: c.name,
      aliases: c.aliases,
      gender: c.gender,
      ageGroup: c.ageGroup,
      personality: c.personality,
      speechStyle: c.speechStyle,
      preferredVoice: c.preferredVoice
    }));
  }

  /**
   * Builds a compact, token-budgeted Series Context for a single Anime translation batch:
   * - Only active speakers/mentioned characters' speech styles & sen/siz relations
   * - Only glossary terms appearing in the batch text (plus top terms)
   * - Top-3 LN RAG passages matching the batch dialogue
   */
  async buildAnimeTranslationContext(
    seriesId: string,
    batchText: string,
    speakerNames: string[],
    volumeTag?: string
  ): Promise<SeriesAnimeTranslationContext | null> {
    const bible = this.getSeries(seriesId);
    if (!bible) return null;

    const lowerText = batchText.toLowerCase();
    const speakerSet = new Set(speakerNames.map((s) => s.trim().toLowerCase()).filter(Boolean));

    const matchedChars = bible.characters
      .filter((c) => {
        const names = [c.name, ...c.aliases].map((n) => n.toLowerCase());
        return names.some((n) => speakerSet.has(n) || (n.length >= 3 && lowerText.includes(n)));
      })
      .slice(0, 10)
      .map((c) => ({
        name: c.name,
        gender: c.gender,
        ...(c.personality ? { personality: c.personality } : {}),
        ...(c.speechStyle ? { speechStyle: c.speechStyle } : {}),
        ...(c.relations.length > 0 ? { relations: c.relations.slice(0, 6) } : {})
      }));

    const matchedGlossary = bible.glossary
      .filter((g) => lowerText.includes(g.sourceTerm.toLowerCase()))
      .slice(0, 20)
      .map((g) => ({
        sourceTerm: g.sourceTerm,
        targetTerm: g.targetTerm,
        ...(g.note ? { note: g.note } : {})
      }));

    const ragHits = await this.queryRag(seriesId, batchText.slice(0, 1200), 3, volumeTag);
    const ragPassages = ragHits.map((h) => ({
      docTitle: h.docTitle,
      ...(h.volumeTag ? { volumeTag: h.volumeTag } : {}),
      text: h.text.slice(0, 600)
    }));

    if (matchedChars.length === 0 && matchedGlossary.length === 0 && ragPassages.length === 0) {
      return null;
    }

    return {
      seriesName: bible.name,
      characters: matchedChars,
      glossary: matchedGlossary,
      ragPassages
    };
  }

  private loadVisualCatalogEntries(bible: SeriesBible): Array<{
    name: string;
    group: string;
    relPath: string;
    wikiPages: string[];
    searchHaystack: string;
  }> {
    const cfg = bible.visualCatalog;
    if (!cfg?.manifestPath || !cfg?.rootDir || !fs.existsSync(cfg.manifestPath)) {
      return [];
    }
    const cached = this.visualCatalogCache.get(bible.id);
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

      this.visualCatalogCache.set(bible.id, {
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
    const bible = this.getSeries(seriesId);
    if (!bible?.visualCatalog) return [];
    const entries = this.loadVisualCatalogEntries(bible);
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

      const fullPath = path.join(bible.visualCatalog.rootDir, ent.relPath);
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

  private loadWikiGraph(bible: SeriesBible): Map<
    string,
    {
      title: string;
      isCharacter: boolean;
      isLocation: boolean;
      appearance: string;
      summary: string;
      relations: Array<{ targetTitle: string; relationLabel: string }>;
    }
  > {
    const wikiPath = bible.visualCatalog?.wikiJsonlPath;
    if (!wikiPath || !fs.existsSync(wikiPath)) {
      return new Map();
    }
    const cached = this.wikiGraphCache.get(bible.id);
    if (cached && cached.wikiJsonlPath === wikiPath) {
      return cached.nodesByLowerTitle;
    }

    const nodes = new Map<
      string,
      {
        title: string;
        isCharacter: boolean;
        isLocation: boolean;
        appearance: string;
        summary: string;
        relations: Array<{ targetTitle: string; relationLabel: string }>;
      }
    >();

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

        // Extract Appearance section
        const appMatch = wt.match(/==\s*Appearance\s*==([\s\S]*?)(?=\n==[^=]|$)/i);
        const appearance = appMatch ? this.cleanWikiText(appMatch[1]).slice(0, 480) : '';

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
          isCharacter,
          isLocation,
          appearance,
          summary,
          relations
        });
      }

      this.wikiGraphCache.set(bible.id, { wikiJsonlPath: wikiPath, nodesByLowerTitle: nodes });
    } catch {
      // ignore malformed wiki file
    }
    return nodes;
  }

  private findWikiNode(
    nodes: Map<
      string,
      {
        title: string;
        isCharacter: boolean;
        isLocation: boolean;
        appearance: string;
        summary: string;
        relations: Array<{ targetTitle: string; relationLabel: string }>;
      }
    >,
    query: string,
    preferType?: 'character' | 'location'
  ) {
    const q = (query || '').trim().toLowerCase();
    if (q.length < 2) return null;
    const exact = nodes.get(q);
    if (exact) return exact;

    let best: {
      node: {
        title: string;
        isCharacter: boolean;
        isLocation: boolean;
        appearance: string;
        summary: string;
        relations: Array<{ targetTitle: string; relationLabel: string }>;
      };
      score: number;
    } | null = null;

    const qTokens = tokenizeText(q).filter((t) => t.length >= 3);
    for (const [lt, node] of nodes.entries()) {
      let score = 0;
      if (lt.startsWith(q + ' ') || lt.endsWith(' ' + q)) score += 12;
      else if (lt.includes(q)) score += 8;
      else if (q.includes(lt) && lt.length >= 4) score += 7;
      else if (qTokens.length > 0) {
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
   * and LN/Wiki visual/atmosphere excerpts for Manga Colorization.
   * Dynamically prioritizes characters & locations detected on the page (via VLM scene analysis
   * or user customPrompt) instead of blindly taking the first N characters.
   */
  async buildMangaColorizeContext(
    seriesId: string,
    queryHint: string,
    existingChapterCharNames: string[] = [],
    volumeTag?: string,
    detectedScene?: MangaDetectedSceneHint | null
  ): Promise<SeriesMangaContext | null> {
    const bible = this.getSeries(seriesId);
    if (!bible) return null;

    const existingLower = new Set(existingChapterCharNames.map((n) => n.trim().toLowerCase()));
    const lowerHint = (queryHint || '').toLowerCase();
    const detectedCharTerms = (detectedScene?.characters || [])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const detectedLocLower = (detectedScene?.location || '').trim().toLowerCase();
    const visualKeywords = (detectedScene?.visualKeywords || [])
      .map((s) => s.trim())
      .filter(Boolean);

    // Score and strictly filter characters matching detectedScene or queryHint.
    // NEVER pad with unrelated priority=0 characters!
    const scoredChars = bible.characters
      .filter((c) => !existingLower.has(c.name.toLowerCase()))
      .map((c, idx) => {
        const allNames = [c.name, ...c.aliases]
          .map((n) => n.trim().toLowerCase())
          .filter((n) => n.length >= 2);
        const firstWord = c.name.trim().toLowerCase().split(/\s+/)[0];

        let priority = 0;
        for (const dt of detectedCharTerms) {
          if (allNames.some((n) => n === dt)) {
            priority += 20;
          } else if (allNames.some((n) => n.includes(dt) || dt.includes(n))) {
            priority += 12;
          } else if (firstWord.length >= 3 && (dt === firstWord || dt.includes(firstWord))) {
            priority += 8;
          }
        }
        if (lowerHint && allNames.some((n) => n.length >= 3 && lowerHint.includes(n))) {
          priority += 10;
        }
        return { c, idx, priority };
      })
      .filter((x) => x.priority > 0)
      .sort((a, b) => b.priority - a.priority || a.idx - b.idx);

    const prioritizedChars: SeriesMangaContext['characters'] = scoredChars.slice(0, 6).map(({ c }) => {
      let validRef = c.refImagePaths.find((p) => p && fs.existsSync(p));
      if (!validRef && bible.visualCatalog) {
        const catHit = this.searchVisualCatalog(
          seriesId,
          [c.name, ...c.aliases.slice(0, 2)],
          1,
          'portrait'
        )[0];
        if (catHit) validRef = catHit.path;
      }
      const extraNotes = [
        c.visual.auraColor ? `Aura/Magic: ${c.visual.auraColor}` : '',
        c.visual.notes || ''
      ]
        .filter(Boolean)
        .join('; ');
      return {
        name: c.name,
        hairColor: c.visual.hairColor,
        eyeColor: c.visual.eyeColor,
        outfitColor: c.visual.outfitColor,
        skinTone: c.visual.skinTone,
        notes: extraNotes || undefined,
        referenceImagePath: validRef
      };
    });

    // Strictly match locations against detectedScene.location + queryHint.
    // NEVER send unrelated fallback locations!
    const locHaystack = `${detectedLocLower} ${lowerHint}`.trim();
    const scoredLocations = bible.locations
      .map((l, idx) => {
        const ln = l.name.toLowerCase();
        const locTokens = tokenizeText(ln).filter((t) => t.length >= 4);
        let score = 0;
        if (locHaystack) {
          if (locHaystack.includes(ln)) score += 15;
          for (const t of locTokens) {
            if (locHaystack.includes(t)) score += 4;
          }
        }
        return { l, idx, score };
      })
      .filter((x) => x.score >= 4)
      .sort((a, b) => b.score - a.score || a.idx - b.idx);

    const matchedLocations = scoredLocations.slice(0, 2).map(({ l }) => ({
      name: l.name,
      visualAtmosphere: l.visualAtmosphere,
      paletteNotes: l.paletteNotes,
      refImagePath: l.refImagePath && fs.existsSync(l.refImagePath) ? l.refImagePath : undefined
    }));

    // Collect color scene/location reference images ONLY if a location was actually matched
    const sceneRefImages: Array<{ label: string; path: string }> = [];
    const wikiGraphHops: WikiGraphHopTrace[] = [];
    const usedRefPaths = new Set(
      prioritizedChars.map((c) => c.referenceImagePath).filter((p): p is string => !!p)
    );

    // --- 2-HOP WIKI KNOWLEDGE GRAPH & VISUAL RESOLUTION ---
    // Don't limit to bible.json! Directly resolve any detected character, location,
    // or character's parents/family from the full Wiki JSONL + 3,006-image catalog.
    const wikiNodes = this.loadWikiGraph(bible);
    if (wikiNodes.size > 0) {
      const includedCharNames = new Set(prioritizedChars.map((c) => c.name.toLowerCase()));
      const matchedWikiCharNodes: Array<{
        title: string;
        isCharacter: boolean;
        isLocation: boolean;
        appearance: string;
        summary: string;
        relations: Array<{ targetTitle: string; relationLabel: string }>;
      }> = [];

      // Hop 1A: Resolve ALL detected characters directly in the full Wiki
      for (const rawChar of detectedScene?.characters || []) {
        const node = this.findWikiNode(wikiNodes, rawChar, 'character');
        if (!node) continue;
        matchedWikiCharNodes.push(node);

        if (!includedCharNames.has(node.title.toLowerCase()) && !existingLower.has(node.title.toLowerCase())) {
          const catHit = this.searchVisualCatalog(seriesId, [node.title], 1, 'portrait')[0];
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

      // Hop 1B: Resolve detected location directly in the full Wiki (even if not in bible.locations!)
      const rawLoc = (detectedScene?.location || '').trim();
      if (rawLoc) {
        const locNode = this.findWikiNode(wikiNodes, rawLoc, 'location');
        if (locNode) {
          const alreadyHasLoc = matchedLocations.some(
            (l) => l.name.toLowerCase().includes(locNode.title.toLowerCase()) || locNode.title.toLowerCase().includes(l.name.toLowerCase())
          );
          const locImgHit = this.searchVisualCatalog(seriesId, [locNode.title, rawLoc], 1, 'location')[0];
          const locRefPath = locImgHit && !usedRefPaths.has(locImgHit.path) ? locImgHit.path : undefined;
          if (!alreadyHasLoc) {
            matchedLocations.unshift({
              name: locNode.title,
              visualAtmosphere: (locNode.appearance || locNode.summary).slice(0, 260) || locNode.title,
              paletteNotes: undefined,
              refImagePath: locRefPath
            });
          } else if (locRefPath && !matchedLocations[0].refImagePath) {
            matchedLocations[0].refImagePath = locRefPath;
          }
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

      if (clueText && matchedWikiCharNodes.length > 0) {
        for (const baseNode of matchedWikiCharNodes.slice(0, 2)) {
          for (const rel of baseNode.relations) {
            if (!this.relationMatchesClue(rel.relationLabel, clueText)) continue;
            const relNode = this.findWikiNode(wikiNodes, rel.targetTitle, 'character');
            if (!relNode) continue;
            if (includedCharNames.has(relNode.title.toLowerCase())) continue;

            // Check if bible has this relative first, else pull directly from Wiki + visual catalog
            const bibleMatch = bible.characters.find(
              (c) => c.name.toLowerCase() === relNode.title.toLowerCase()
            );
            let refPath = bibleMatch?.refImagePaths.find((p) => p && fs.existsSync(p));
            if (!refPath) {
              const catHit = this.searchVisualCatalog(seriesId, [relNode.title], 1, 'portrait')[0];
              if (catHit) refPath = catHit.path;
            }
            if (refPath && usedRefPaths.has(refPath)) refPath = undefined;
            if (refPath) usedRefPaths.add(refPath);

            prioritizedChars.push({
              name: relNode.title,
              hairColor: bibleMatch?.visual.hairColor,
              eyeColor: bibleMatch?.visual.eyeColor,
              outfitColor: bibleMatch?.visual.outfitColor,
              skinTone: bibleMatch?.visual.skinTone,
              notes: (bibleMatch?.visual.notes || relNode.appearance || relNode.summary).slice(0, 240) || undefined,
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

    if (bible.visualCatalog && sceneRefImages.length === 0 && (detectedScene?.location || matchedLocations.length > 0)) {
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
    // Prefer the structured Wiki lore document (visual/appearance entries) over random LN dialogue.
    const ragQueryTerms = [
      ...prioritizedChars.slice(0, 3).map((c) => c.name),
      ...(detectedScene?.location ? [detectedScene.location] : []),
      ...matchedLocations.map((l) => l.name),
      ...(queryHint.trim() ? [queryHint.trim()] : [])
    ].filter(Boolean);

    let ragPassages: Array<{ docTitle: string; volumeTag?: string; text: string }> = [];
    if (ragQueryTerms.length > 0) {
      const hasWikiDoc = (bible.documents || []).some(
        (d) => (d.volumeTag || '').toLowerCase() === 'wiki'
      );
      const targetVol = volumeTag || (hasWikiDoc ? 'Wiki' : undefined);
      const ragQuery = `${ragQueryTerms.join(' ')} appearance hair eyes outfit color`;
      const rawHits = await this.queryRag(seriesId, ragQuery, 3, targetVol);

      // Verify hit actually mentions at least one matched character/location token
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
        `Series "${bible.name}" Location & Lighting Reference: ` +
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
      seriesName: bible.name,
      characters: prioritizedChars,
      locations: matchedLocations,
      sceneRefImages,
      wikiGraphHops,
      ragPassages,
      promptBlock: promptParts.join('\n')
    };
  }
}
