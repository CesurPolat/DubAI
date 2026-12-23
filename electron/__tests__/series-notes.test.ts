import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSharedContextPrefixBlock,
  formatSeriesNotesBlock
} from '../modules/ai/llm-client.service';
import {
  normalizeSeriesNotes,
  SERIES_NOTES_MAX_CHARS,
  type EpisodeSharedContext,
  type SeriesProfile
} from '../modules/series-brain/series-brain.types';
import { SeriesPromptContextService } from '../modules/series-brain/series-prompt-context.service';
import type { SeriesRegistry } from '../modules/series-brain/series-registry';
import type { SeriesWikiService } from '../modules/series-brain/wiki.service';
import type { LnRagService } from '../modules/series-brain/ln-rag.service';

test('DUB-43 normalizeSeriesNotes trims, clears blank notes, and enforces max length', () => {
  assert.equal(normalizeSeriesNotes(undefined), undefined);
  assert.equal(normalizeSeriesNotes('   \n\t  '), undefined);
  assert.equal(
    normalizeSeriesNotes('  Master = Ustam  \n  Dead End = çevirme  '),
    'Master = Ustam  \n  Dead End = çevirme'
  );

  const oversized = 'a'.repeat(SERIES_NOTES_MAX_CHARS + 300);
  const normalized = normalizeSeriesNotes(oversized);
  assert.equal(normalized?.length, SERIES_NOTES_MAX_CHARS);
});

test('DUB-43 formatSeriesNotesBlock and buildSharedContextPrefixBlock inject notes with and without episodeContext', () => {
  assert.equal(formatSeriesNotesBlock(''), '');
  assert.equal(buildSharedContextPrefixBlock(null, '   '), '');

  // Works even when episodeContext is null (e.g., RAG is off)
  const notesOnly = buildSharedContextPrefixBlock(
    null,
    'Master = Ustam (asla Üstam değil)\nDead End = çevirme'
  );
  assert.match(notesOnly, /SERIES USER NOTES \(HIGHEST PRIORITY/);
  assert.match(notesOnly, /Master = Ustam/);

  // Deduplicates when both ep.seriesNotes and explicitSeriesNotes are present
  const ep: EpisodeSharedContext = {
    version: 1,
    createdAt: Date.now(),
    seriesId: 'ser_1',
    seriesName: 'Mushoku Tensei',
    seriesNotes: 'Eski not',
    projectId: 'proj_1',
    episodeKey: 'S1E09',
    episodeTitle: 'A Chance Encounter',
    mode: 'wiki-chapter',
    confidence: 0.96,
    plot: 'Rudeus meets Hitogami.',
    episodeCharacters: [],
    lnSpans: [],
    lnContextText: 'LN excerpt',
    estimatedTokens: 100,
    probeCount: 0,
    probeHits: 0,
    fingerprint: 'abc123'
  };

  const merged = buildSharedContextPrefixBlock(ep, 'Güncel not: Man-God = Hitogami');
  const headerMatches = merged.match(/SERIES USER NOTES \(HIGHEST PRIORITY/g) || [];
  assert.equal(headerMatches.length, 1);
  assert.ok(merged.startsWith('SERIES USER NOTES (HIGHEST PRIORITY'));
  assert.match(merged, /Güncel not: Man-God = Hitogami/);
  assert.doesNotMatch(merged, /Eski not/);
  assert.match(merged, /EPISODE BLUEPRINT \(Mushoku Tensei · S1E09/);

  // Falls back to ep.seriesNotes when explicit notes are omitted
  const fromEpisodeOnly = buildSharedContextPrefixBlock(ep);
  assert.match(fromEpisodeOnly, /Eski not/);
});

test('DUB-43 SeriesPromptContextService includes series.notes in anime and manga contexts even with zero wiki/RAG hits', async () => {
  const fakeSeries: SeriesProfile = {
    id: 'ser_mt',
    name: 'Mushoku Tensei',
    notes: 'Man-God = Hitogami\nRudeus -> Roxy "Ustam"',
    createdAt: 1,
    updatedAt: 1,
    documents: []
  };

  const fakeRegistry = {
    getSeries: (id: string) => (id === 'ser_mt' ? fakeSeries : null)
  } as unknown as SeriesRegistry;
  const fakeWiki = {
    loadWikiGraph: () => new Map(),
    findWikiNode: () => null,
    searchVisualCatalog: () => []
  } as unknown as SeriesWikiService;
  const fakeRag = {
    queryRag: async () => []
  } as unknown as LnRagService;

  const svc = new SeriesPromptContextService(fakeRegistry, fakeWiki, fakeRag);

  const animeRes = await svc.buildAnimeTranslationContextWithTrace('ser_mt', 'Hello', []);
  assert.ok(animeRes.context);
  assert.equal(animeRes.context?.notes, fakeSeries.notes);

  const mangaRes = await svc.buildMangaColorizeContext('ser_mt', '', []);
  assert.ok(mangaRes);
  assert.match(mangaRes?.promptBlock || '', /User Notes \(HIGHEST PRIORITY/);
  assert.match(mangaRes?.promptBlock || '', /Man-God = Hitogami/);
});
