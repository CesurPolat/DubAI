import { dialog, type WebContents } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../../services/config.service';
import { estimateLlmCostUsd, usageLedger } from '../../services/usage-ledger.service';
import { writeTextAtomically } from '../atomic-file';
import type { SeriesRegistry } from './series-registry';
import { EPUB_PDF_EXTRACT_PY } from './series-brain.types';
import { dotCosine, makeId, tokenizeText } from './series-brain.utils';
import type {
  SeriesDocumentMeta,
  SeriesProfile,
  SeriesRagChunk,
  SeriesRagHit
} from './series-brain.types';

const damagedIndexMessage = 'LN indeksi okunamadı. İndeksi yedekten geri yükleyin veya belgeleri yeni bir seriye yeniden ekleyin.';

function isEmbedding(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every(Number.isFinite);
}

function isRagChunk(chunk: SeriesRagChunk | null): chunk is SeriesRagChunk {
  return Boolean(chunk && typeof chunk.id === 'string' && typeof chunk.docId === 'string' &&
    typeof chunk.docTitle === 'string' && typeof chunk.text === 'string' && chunk.text.trim() &&
    Number.isInteger(chunk.chunkIndex) && (chunk.volumeTag === undefined || typeof chunk.volumeTag === 'string') &&
    (chunk.embedding === undefined || (Array.isArray(chunk.embedding) &&
      (chunk.embedding.length === 0 || isEmbedding(chunk.embedding)))));
}

export class LnRagService {
  constructor(
    private readonly registry: SeriesRegistry,
    private readonly webContents?: WebContents
  ) {}

  private getRagIndexPath(seriesId: string): string {
    return path.join(this.registry.getSeriesDir(seriesId), 'rag_index.json');
  }

  private emitProgress(stage: string, label: string, progress: number): void {
    try {
      this.webContents?.send('pipeline:progress', { stage, label, progress });
    } catch {
      // ignore
    }
  }

  loadRagChunks(seriesId: string, requireHealthyIndex = false): SeriesRagChunk[] {
    const p = this.getRagIndexPath(seriesId);
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as { chunks?: SeriesRagChunk[] };
      if (!Array.isArray(parsed?.chunks)) throw new SyntaxError('Expected LN chunks');
      const chunks = parsed.chunks.filter(isRagChunk);
      if (chunks.length !== parsed.chunks.length) {
        if (requireHealthyIndex) throw new SyntaxError('Invalid LN chunks');
        console.warn('[SeriesBrain] Skipped damaged LN chunks', p);
      }
      return chunks;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      if (requireHealthyIndex) throw new Error(damagedIndexMessage, { cause: error });
      console.warn('[SeriesBrain] Could not read LN index', p, error);
      return [];
    }
  }

  private saveRagChunks(seriesId: string, chunks: SeriesRagChunk[]): void {
    const p = this.getRagIndexPath(seriesId);
    writeTextAtomically(p, JSON.stringify({ version: 1, updatedAt: Date.now(), chunks }));
  }

  private async extractDocumentText(filePath: string): Promise<string> {
    const ext = path.extname(filePath).toLowerCase();
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`"${path.basename(filePath)}" bulunamadı. Belgeyi yeniden seçin.`);
    }
    if (ext === '.txt' || ext === '.md') {
      return fs.readFileSync(filePath, 'utf-8');
    }
    if (ext !== '.epub' && ext !== '.pdf') throw new Error('EPUB, PDF, TXT veya Markdown belgesi seçin.');

    const scriptPath = path.join(this.registry.getRootDir(), 'extract_ln_doc.py');
    fs.writeFileSync(scriptPath, EPUB_PDF_EXTRACT_PY, 'utf-8');

    const payload = JSON.stringify({ filePath });
    const runPy = (cmd: string) =>
      new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(cmd, [scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: 120_000
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => (stdout += c.toString('utf-8')));
        child.stderr.on('data', (c) => (stderr += c.toString('utf-8')));
        child.on('error', (err) => resolve({ ok: false, stdout: '', stderr: err.message }));
        child.on('close', (code) =>
          resolve({ ok: code === 0 && stdout.trim().length > 0, stdout, stderr })
        );
        child.stdin.on('error', (err) => { stderr += `\n${err.message}`; });
        child.stdin.write(payload);
        child.stdin.end();
      });

    let res = await runPy('py');
    if (!res.ok) res = await runPy('python');
    if (!res.ok) {
      console.warn('[SeriesBrain] Document extraction failed', filePath, res.stderr.slice(-300));
      throw new Error(`"${path.basename(filePath)}" okunamadı. Belgenin açılabildiğini ve Ayarlar > Sistem ve Kurulum bölümünde Python’un hazır olduğunu kontrol edin.`);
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
    try {
      const parsed = JSON.parse(jsonPayload) as { text?: string };
      return typeof parsed?.text === 'string' ? parsed.text : '';
    } catch (error) {
      throw new Error('Belgeden okunabilir metin çıkarılamadı. Belgeyi yeniden kaydedin veya TXT olarak içe aktarın.', { cause: error });
    }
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
    if (!this.registry.getSeries(seriesId)) throw new Error('Seri profili bulunamadı veya okunamadı.');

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
    if (newChunks.length === 0) throw new Error(`"${fileName}" indekslemek için çok kısa. En az 40 karakter içeren bir belge seçin.`);
    const series = this.registry.getSeries(seriesId);
    if (!series) throw new Error('Seri profili bulunamadı veya okunamadı.');
    const existingChunks = this.loadRagChunks(seriesId, true);
    if (!existingChunks.length && series.documents.some((doc) => doc.chunkCount > 0)) throw new Error(damagedIndexMessage);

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

    this.saveRagChunks(seriesId, [...existingChunks, ...newChunks]);
    let saved: SeriesProfile;
    try {
      saved = this.registry.saveSeries({ ...series, documents: [...series.documents, docMeta] });
    } catch (error) {
      this.saveRagChunks(seriesId, existingChunks);
      throw error;
    }
    this.emitProgress(
      'series',
      `"${fileName}" indekslendi (${newChunks.length} parça hazır).`,
      100
    );
    return saved;
  }

  deleteDocument(seriesId: string, docId: string): SeriesProfile | null {
    const series = this.registry.getSeries(seriesId);
    if (!series) throw new Error('Seri profili bulunamadı veya okunamadı.');
    const chunks = this.loadRagChunks(seriesId, true);
    if (!chunks.length && series.documents.some((doc) => doc.chunkCount > 0 && doc.id !== docId)) throw new Error(damagedIndexMessage);
    series.documents = (series.documents || []).filter((d) => d.id !== docId);
    const remaining = chunks.filter((c) => c.docId !== docId);
    this.saveRagChunks(seriesId, remaining);
    try {
      return this.registry.saveSeries(series);
    } catch (error) {
      this.saveRagChunks(seriesId, chunks);
      throw error;
    }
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

  private async fetchEmbeddings(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const cfg = this.getEmbeddingConfig();
    if (!cfg) {
      throw new Error('Vektör indeksleme için Ayarlar’dan bir OpenAI veya OpenRouter API anahtarı ekleyin.');
    }
    const timeout = AbortSignal.timeout(60_000);
    const response = await fetch(cfg.endpoint, {
      method: 'POST',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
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
    const promptTokens = Number(data?.usage?.prompt_tokens || data?.usage?.total_tokens || 0);
    let costUsd = Number(data?.usage?.cost ?? NaN);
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
    const rows = Array.isArray(data?.data) ? data.data : [];
    const vectors = rows.map((row) => row?.embedding);
    if (rows.length !== texts.length || !vectors.every(isEmbedding) ||
      !vectors.every((vector) => vector.length === vectors[0].length)) {
      throw new Error('Vektör modeli eksik veya geçersiz veri döndürdü. Modeli kontrol edip indekslemeyi tekrar deneyin.');
    }
    if (rows.some((row) => row.index !== undefined)) {
      if (!rows.every((row) => Number.isInteger(row.index) && row.index! >= 0 && row.index! < rows.length) ||
          new Set(rows.map((row) => row.index)).size !== rows.length) {
        throw new Error('Vektör modeli geçersiz parça sırası döndürdü. Modeli kontrol edip indekslemeyi tekrar deneyin.');
      }
      rows.sort((a, b) => a.index! - b.index!);
    }
    return rows.map((row) => row.embedding!.map((v) => Math.round(v * 1e5) / 1e5));
  }

  async embedSeriesIndex(seriesId: string): Promise<SeriesProfile> {
    const series = this.registry.getSeries(seriesId);
    if (!series) throw new Error('Seri bulunamadı.');

    const chunks = this.loadRagChunks(seriesId, true);
    if (!chunks.length && series.documents.some((doc) => doc.chunkCount > 0)) throw new Error(damagedIndexMessage);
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

    const currentSeries = this.registry.getSeries(seriesId);
    if (!currentSeries) throw new Error('Seri profili bulunamadı veya okunamadı.');
    const embeddingsById = new Map(pending.map((chunk) => [chunk.id, chunk.embedding]));
    const currentChunks = this.loadRagChunks(seriesId, true).map((chunk) => {
      const embedding = embeddingsById.get(chunk.id);
      return embedding && !chunk.embedding?.length ? { ...chunk, embedding } : chunk;
    });
    if (!currentChunks.length && currentSeries.documents.some((doc) => doc.chunkCount > 0)) throw new Error(damagedIndexMessage);
    this.saveRagChunks(seriesId, currentChunks);

    // Update per-document embedded counts
    const countByDoc = new Map<string, number>();
    for (const c of currentChunks) {
      if (c.embedding?.length) {
        countByDoc.set(c.docId, (countByDoc.get(c.docId) || 0) + 1);
      }
    }
    currentSeries.documents = currentSeries.documents.map((d) => ({
      ...d,
      embeddedCount: countByDoc.get(d.id) || 0
    }));
    const saved = this.registry.saveSeries(currentSeries);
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
    volumeTag?: string,
    options: { requireHealthyIndex?: boolean; signal?: AbortSignal } = {}
  ): Promise<SeriesRagHit[]> {
    const { signal, requireHealthyIndex } = options;
    signal?.throwIfAborted();
    const allChunks = this.loadRagChunks(seriesId, requireHealthyIndex);
    if (requireHealthyIndex && !allChunks.length &&
      this.registry.getSeries(seriesId)?.documents.some((doc) => doc.chunkCount > 0)) {
      throw new Error(damagedIndexMessage);
    }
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
        const [qEmb] = await this.fetchEmbeddings([query.slice(0, 1500)], signal);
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
      } catch (error) {
        signal?.throwIfAborted();
        console.warn('[SeriesBrain] Semantic search unavailable. Using keyword search.', error);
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
}
