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

export const SERIES_NOTES_MAX_CHARS = 2500;

export function normalizeSeriesNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, SERIES_NOTES_MAX_CHARS);
}

export interface SeriesProfile {
  id: string;
  name: string;
  description?: string;
  notes?: string;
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
  hasNotes?: boolean;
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
  notes?: string;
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
  seriesNotes?: string;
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
  wikiOnly?: boolean;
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

export const EPUB_PDF_EXTRACT_PY = String.raw`import sys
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
