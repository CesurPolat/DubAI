import type { SeriesRegistry } from './series-registry';
import type { SeriesWikiService } from './wiki.service';
import type { LnRagService } from './ln-rag.service';
import { tokenizeText } from './series-brain.utils';
import type { LlmTraceRagInfo } from '../../services/llm-trace.service';
import type {
  WikiNodeSummary,
  SeriesAnimeTranslationContext,
  MangaDetectedSceneHint,
  WikiGraphHopTrace,
  SeriesMangaContext
} from './series-brain.types';

export class SeriesPromptContextService {
  constructor(
    private readonly registry: SeriesRegistry,
    private readonly wiki: SeriesWikiService,
    private readonly rag: LnRagService
  ) {}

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
    const series = this.registry.getSeries(seriesId);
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
    const wikiNodes = this.wiki.loadWikiGraph(series);
    const lowerText = batchText.toLowerCase();
    const speakerSet = new Set(speakerNames.map((s) => s.trim().toLowerCase()).filter(Boolean));

    const matchedNodes: WikiNodeSummary[] = [];
    const seenTitles = new Set<string>();

    // First resolve explicit speakers via findWikiNode
    for (const sp of speakerNames) {
      const clean = (sp || '').trim();
      if (!clean) continue;
      const node = this.wiki.findWikiNode(wikiNodes, clean, 'character');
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

    const ragHits = await this.rag.queryRag(seriesId, queryText, 3, volumeTag);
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

    if (matchedChars.length === 0 && ragPassages.length === 0 && !series.notes) {
      return { context: null, ragTrace };
    }

    return {
      context: {
        seriesName: series.name,
        ...(series.notes ? { notes: series.notes } : {}),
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
    detectedScene?: MangaDetectedSceneHint | null,
    signal?: AbortSignal
  ): Promise<SeriesMangaContext | null> {
    const series = this.registry.getSeries(seriesId);
    if (!series) return null;

    const existingLower = new Set(existingChapterCharNames.map((n) => n.trim().toLowerCase()));
    const lowerHint = (queryHint || '').toLowerCase();

    const prioritizedChars: SeriesMangaContext['characters'] = [];
    const matchedLocations: SeriesMangaContext['locations'] = [];
    const sceneRefImages: Array<{ label: string; path: string }> = [];
    const wikiGraphHops: WikiGraphHopTrace[] = [];
    const usedRefPaths = new Set<string>();

    // --- WIKI-FIRST 2-HOP KNOWLEDGE GRAPH & VISUAL RESOLUTION ---
    const wikiNodes = this.wiki.loadWikiGraph(series);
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
        const node = this.wiki.findWikiNode(wikiNodes, rawChar, 'character');
        if (!node) continue;
        if (!matchedWikiCharNodes.some((n) => n.title.toLowerCase() === node.title.toLowerCase())) {
          matchedWikiCharNodes.push(node);
        }

        if (
          !includedCharNames.has(node.title.toLowerCase()) &&
          !existingLower.has(node.title.toLowerCase()) &&
          prioritizedChars.length < 6
        ) {
          const catHit = this.wiki.searchVisualCatalog(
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
        const locNode = this.wiki.findWikiNode(wikiNodes, rawLoc, 'location');
        if (locNode) {
          const locImgHit = this.wiki.searchVisualCatalog(seriesId, [locNode.title, rawLoc], 1, 'location')[0];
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
            if (!this.wiki.relationMatchesClue(rel.relationLabel, clueText)) continue;
            const relNode = this.wiki.findWikiNode(wikiNodes, rel.targetTitle, 'character');
            if (!relNode) continue;
            if (includedCharNames.has(relNode.title.toLowerCase())) continue;

            const catHit = this.wiki.searchVisualCatalog(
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

      const hits = this.wiki.searchVisualCatalog(seriesId, catalogTerms, 2, 'location');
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
      const rawHits = await this.rag.queryRag(seriesId, ragQuery, 3, targetVol, { signal });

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
    if (series.notes) {
      promptParts.push(
        `Series "${series.name}" User Notes (HIGHEST PRIORITY — ALWAYS OBEY):\n${series.notes}`
      );
    }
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
}
