import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ConfigService } from '../../services/config.service';
import type { SeriesRegistry } from './series-registry';
import type { SeriesWikiService } from './wiki.service';
import type { LnRagService } from './ln-rag.service';
import type {
  SeriesRagChunk,
  WikiEpisodeChapterSpec,
  EpisodeLnSpan,
  EpisodeSharedContext,
  ResolveEpisodeContextRequest
} from './series-brain.types';

export const FULL_WIKI_CHAPTER_CONFIDENCE = 0.96;

type ChapterSlice = EpisodeLnSpan & { startOffset?: number; endOffset?: number };

export class EpisodeContextService {
  private lastReadContext?: {
    path: string;
    contents: string;
    context: EpisodeSharedContext;
  };

  constructor(
    private readonly registry: SeriesRegistry,
    private readonly wiki: SeriesWikiService,
    private readonly rag: LnRagService
  ) {}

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
      // Reuse the parsed context while keeping disk edits visible to callers.
      const contents = fs.readFileSync(p, 'utf-8');
      const cached = this.lastReadContext;
      if (cached?.path === p && cached.contents === contents) {
        return structuredClone(cached.context);
      }
      const parsed = JSON.parse(contents) as EpisodeSharedContext;
      if (parsed && parsed.version === 1 && parsed.seriesId) {
        this.lastReadContext = { path: p, contents, context: parsed };
        return structuredClone(parsed);
      }
    } catch {
      // ignore corrupted cache
    }
    return null;
  }

  clearCachedEpisodeSharedContext(projectId: string): boolean {
    try {
      const p = this.getEpisodeContextCachePath(projectId);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      if (this.lastReadContext?.path === p) this.lastReadContext = undefined;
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

  private getChunkOverlap(previous: SeriesRagChunk | undefined, current: SeriesRagChunk): number {
    if (!previous || previous.chunkIndex + 1 !== current.chunkIndex) return 0;
    // LN ingestion carries the previous chunk's last 180 characters into the next chunk.
    const tail = previous.text.slice(-180).trim();
    return current.text.startsWith(tail) ? tail.length : 0;
  }

  private extractTextChapterSpans(
    chunks: SeriesRagChunk[],
    specs: WikiEpisodeChapterSpec[]
  ): { spans: ChapterSlice[]; expectedCount: number } {
    const spans: ChapterSlice[] = [];
    const expected = new Set<string>();
    const matched = new Set<string>();

    for (const spec of specs) {
      const chapterKey = (chapter: WikiEpisodeChapterSpec['chapters'][number]) =>
        JSON.stringify([spec.volumeTagHint?.toLowerCase() ?? spec.volumeNum, chapter.type, chapter.num]);
      for (const chapter of spec.chapters) expected.add(chapterKey(chapter));
      if (!spec.volumeTagHint || spec.chapters.length === 0) continue;

      const byDoc = new Map<string, SeriesRagChunk[]>();
      for (const chunk of chunks) {
        if (chunk.volumeTag?.toLowerCase() !== spec.volumeTagHint.toLowerCase()) continue;
        const docChunks = byDoc.get(chunk.docId) ?? [];
        docChunks.push(chunk);
        byDoc.set(chunk.docId, docChunks);
      }

      for (const docChunks of byDoc.values()) {
        docChunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
        const minBodyIdx = docChunks.length < 10 ? 0 : Math.max(2, Math.floor(docChunks.length * 0.04));
        const headings: Array<{ pos: number; offset: number; label: string }> = [];
        const headingRegex =
          /(?:^|\n)[ \t]*(Prologue|Epilogue|Interlude|Side\s*Story|Extra\s+Chapter|Chapter\s+(\d+))\b/gim;
        for (let pos = minBodyIdx; pos < docChunks.length; pos++) {
          const overlap = pos > minBodyIdx ? this.getChunkOverlap(docChunks[pos - 1], docChunks[pos]) : 0;
          for (const match of docChunks[pos].text.matchAll(headingRegex)) {
            const offset = match.index + match[0].length - match[1].length;
            if (offset < overlap) continue;
            const label = match[1].toLowerCase();
            headings.push({
              pos,
              offset,
              label: match[2] ? `chapter ${Number(match[2])}` : label.replace(/\s/g, '')
            });
          }
        }
        for (let i = 0; i < headings.length; i++) {
          const heading = headings[i];
          const chapter = spec.chapters.find((wanted) => {
            const label = { side: 'sidestory', extra: 'extrachapter' };
            if (wanted.type === 'chapter') return heading.label === `chapter ${wanted.num}`;
            if (wanted.type === 'side' || wanted.type === 'extra') return heading.label === label[wanted.type];
            return heading.label === wanted.type;
          });
          if (!chapter) continue;
          const key = chapterKey(chapter);
          if (matched.has(key)) continue;
          matched.add(key);

          const next = headings[i + 1];
          const endPos = next?.pos ?? docChunks.length - 1;
          const first = docChunks[heading.pos];
          spans.push({
            docId: first.docId,
            docTitle: first.docTitle,
            volumeTag: first.volumeTag,
            startChunk: first.chunkIndex,
            endChunk: docChunks[endPos].chunkIndex,
            startOffset: heading.offset,
            endOffset: next?.offset,
            chunkCount: endPos - heading.pos + 1,
            hitCount: 1,
            avgScore: 1,
            kind: 'wiki-chapter'
          });
        }
      }
    }

    return { spans, expectedCount: expected.size };
  }

  private mergeChunkTextsWithCap(
    allChunks: SeriesRagChunk[],
    spans: ChapterSlice[],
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

    for (const { startOffset, endOffset, ...span } of spans) {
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
        const start = idx === span.startChunk
          ? startOffset ?? 0
          : span.kind === 'wiki-chapter'
            ? this.getChunkOverlap(docMap.get(idx - 1), chunk)
            : includedCount > 0 && chunk.text.length > 220 ? 160 : 0;
        const end = idx === span.endChunk ? endOffset : undefined;
        const body = chunk.text.slice(start, end);
        if (!body.trim()) continue;
        const remaining = maxChars - usedChars - header.length - 1;
        if (remaining <= 0 || (body.length > remaining && includedCount > 0)) break;
        const excerpt = body.slice(0, remaining);
        chunkTexts.push(excerpt);
        usedChars += excerpt.length + 1;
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
    const series = this.registry.getSeries(req.seriesId);
    if (!series) return null;
    if (req.episodeKey === 'off') return null;

    const cleanLines = (req.originalLines || [])
      .map((l) => (l || '').trim())
      .filter((l) => l.length > 2);

    const episodes = this.wiki.listWikiEpisodes(req.seriesId);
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
        `${req.seriesId}|${blueprint?.key || desiredKey || ''}|${req.volumeTag || ''}|${series.notes || ''}|${sampleSig}${tuningSig}|chapter-slices-v2|wiki-cast:${JSON.stringify(blueprint?.characters ?? [])}`
      )
      .digest('hex')
      .slice(0, 16);

    if (!req.wikiOnly && !req.forceRefresh) {
      const cached = this.getCachedEpisodeSharedContext(req.projectId);
      if (cached && cached.fingerprint === fingerprint) {
        return cached;
      }
    }

    const wikiNodes = this.wiki.loadWikiGraph(series);
    const episodeCharacters: EpisodeSharedContext['episodeCharacters'] = [];
    const seenChar = new Set<string>();
    if (blueprint && blueprint.characters.length > 0) {
      for (const name of blueprint.characters) {
        const node = this.wiki.findWikiNode(wikiNodes, name, 'character');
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

    const allChunks = req.wikiOnly ? [] : this.rag.loadRagChunks(req.seriesId);
    const lnChunks = allChunks.filter((c) => (c.volumeTag || '').toLowerCase() !== 'wiki');

    let spans: ChapterSlice[] = [];
    let expectedChapterCount = 0;
    let mode: EpisodeSharedContext['mode'] = 'no-hit';
    let confidence = 0;
    let probeCount = 0;
    let probeHits = 0;

    if (blueprint && blueprint.chapterSpecs.length > 0) {
      const chapters = this.extractTextChapterSpans(lnChunks, blueprint.chapterSpecs);
      spans = chapters.spans;
      expectedChapterCount = chapters.expectedCount;
      if (spans.length > 0) {
        mode = 'wiki-chapter';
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
          const hits = await this.rag.queryRag(req.seriesId, probes[pIdx], 3, vol);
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

    if (mode === 'wiki-chapter') {
      const includedChapters = merged.finalSpans.length;
      confidence = includedChapters === expectedChapterCount
        ? FULL_WIKI_CHAPTER_CONFIDENCE
        : (FULL_WIKI_CHAPTER_CONFIDENCE * includedChapters) / expectedChapterCount;
    }

    const result: EpisodeSharedContext = {
      version: 1,
      createdAt: Date.now(),
      seriesId: series.id,
      seriesName: series.name,
      ...(series.notes ? { seriesNotes: series.notes } : {}),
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

    if (!req.wikiOnly) this.saveCachedEpisodeSharedContext(result);
    return result;
  }
}
