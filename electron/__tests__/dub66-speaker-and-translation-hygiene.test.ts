import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import {
  collectPureClusterWinners,
  DiarizationService,
  finalizeEpisodeSpeakers,
  harmonizeClusterLines,
  type DiarizationDeps
} from '../modules/dubbing/diarization.service';
import { runPostTranslationQualityGate } from '../modules/dubbing/translation.service';
import { ConfigService } from '../services/config.service';

const speakerLine = (id: string, speaker: string, voice = 'echo') =>
  ({ id, speaker, voice, speakingStyle: 'calm' });
const linesFor = (speaker: string, count: number, voice = 'echo') =>
  Array.from({ length: count }, (_, index) => speakerLine(`${speaker}-${index}`, speaker, voice));

test('locks each speaker to the majority voice and uses the first voice to break a tie', () => {
  const lines = [
    speakerLine('one', 'Speaker A', 'fable'),
    speakerLine('two', 'Speaker A', 'echo'),
    speakerLine('three', 'speaker a', 'echo'),
    speakerLine('four', 'Speaker B', 'sage'),
    speakerLine('five', 'Speaker B', 'nova'),
    speakerLine('song', 'OP', 'alloy'),
    speakerLine('song2', 'OP', 'ash')
  ];
  const result = finalizeEpisodeSpeakers(lines, [], new Map());
  assert.deepEqual(result.map(({ speaker }) => speaker), [
    'Speaker A', 'Speaker A', 'Speaker A', 'Speaker B', 'Speaker B', 'OP', 'OP'
  ]);
  assert.deepEqual(result.map(({ voice }) => voice), [
    'echo', 'echo', 'echo', 'sage', 'sage', 'alloy', 'ash'
  ]);
  assert.equal(lines[0].voice, 'fable');
});

test('uses matching voiceprint votes first and ignores matches belonging to a different identity', () => {
  const lines = linesFor('Paul', 5);
  const meta = new Map([
    [lines[0].id, { matchedSpeaker: 'Paul Greyrat', matchedVoice: 'onyx' }],
    [lines[1].id, { matchedSpeaker: 'Paul', matchedVoice: 'onyx' }],
    [lines[2].id, { matchedSpeaker: 'Paul', matchedVoice: 'fable' }],
    [lines[3].id, { matchedSpeaker: 'Zenith Greyrat', matchedVoice: 'nova' }],
    [lines[4].id, { matchedSpeaker: 'Zenith Greyrat', matchedVoice: 'nova' }]
  ]);
  const result = finalizeEpisodeSpeakers(lines, [{ name: 'Paul Greyrat' }], meta);
  assert.deepEqual(new Set(result.map(({ voice }) => voice)), new Set(['onyx']));
});

test('expands unique names and aliases, and leaves ambiguous first names alone', () => {
  const cast = [
    { name: 'Paul Greyrat' }, { name: 'Zenith Greyrat' }, { name: 'Lilia Greyrat' },
    { name: 'Roxy Migurdia', aliases: ['Master Roxy'] }, { name: 'Roxy Migurdia' },
    { name: 'Alex Gray' }, { name: 'Alex Reed' }
  ];
  const lines = ['paul', 'Zenith', 'Lilia', 'Master Roxy', 'Alex', 'alex reed', 'Other']
    .map((name, index) => speakerLine(String(index), name));
  const result = finalizeEpisodeSpeakers(lines, cast, new Map());
  assert.deepEqual(result.map(({ speaker }) => speaker), [
    'Paul Greyrat', 'Zenith Greyrat', 'Lilia Greyrat', 'Roxy Migurdia', 'Alex', 'Alex Reed', 'Other'
  ]);
});

test('collapses an isolated age label and a small minority without distinct median pitch', () => {
  const lines = [
    ...linesFor('Child Roxy', 30, 'nova'), ...linesFor('Adult Roxy Migurdia', 3, 'fable'),
    ...linesFor('Adult Paul', 2)
  ];
  const metadata = new Map(lines.map(({ id }) => [id, { pitchHz: 160 }]));
  const result = finalizeEpisodeSpeakers(lines, [{ name: 'Roxy Migurdia' }, { name: 'Paul Greyrat' }], metadata);
  assert.deepEqual(new Set(result.slice(0, 33).map(({ speaker, voice }) => `${speaker}/${voice}`)),
    new Set(['Roxy Migurdia/nova']));
  assert.deepEqual(result.slice(33).map(({ speaker }) => speaker), ['Paul Greyrat', 'Paul Greyrat']);
});

test('preserves substantial dual voices, the 10% boundary and sparse groups with distinct median pitch', () => {
  const lines = [
    ...linesFor('Child Rudeus', 44, 'nova'), ...linesFor('Adult Rudeus', 167),
    ...linesFor('Child Mara', 27), ...linesFor('Adult Mara', 3),
    ...linesFor('Child Lina', 32), ...linesFor('Adult Lina', 2)
  ];
  const meta = new Map(lines.filter(({ speaker }) => speaker.endsWith('Lina')).map(({ id, speaker }) =>
    [id, { pitchHz: speaker.startsWith('Child') ? 180 : 150 }] as const
  ));
  const cast = [{ name: 'Rudeus Greyrat' }, { name: 'Mara Pole' }, { name: 'Lina Gray' }];
  const result = finalizeEpisodeSpeakers(lines, cast, meta);
  assert.deepEqual(result, lines);
});

test('CAM++ keeps age labels for the same character available to the final pitch and count checks', () => {
  const lines = [speakerLine('adult', 'Adult Lina'), speakerLine('child', 'Child Lina', 'fable')];
  const meta = new Map(lines.map(({ id }) => [id, { clusterId: 'same', pitchHz: 145 }]));
  const harmonized = harmonizeClusterLines(
    lines, meta, new Map([['same', { name: 'Adult Lina', voice: 'echo', gender: 'male' }]]),
    new Map([['same', 145]]), false
  );
  assert.deepEqual(harmonized, lines);
});

test('CAM++ uses the majority voice in a pure cluster before applying the episode lock', () => {
  const lines = [
    speakerLine('first', 'Lina', 'fable'),
    ...linesFor('Lina', 3, 'echo')
  ];
  const meta = new Map(lines.map(({ id }) => [id, { clusterId: 'same', pitchHz: 140 }]));
  const winner = collectPureClusterWinners(lines, meta).get('same')!.winner;
  const harmonized = harmonizeClusterLines(
    lines, meta, new Map([['same', { name: winner.name, voice: winner.voice, gender: 'male' }]]),
    new Map(), false
  );
  const result = finalizeEpisodeSpeakers(harmonized, [{ name: 'Lina Gray' }], meta);
  assert.deepEqual(result.map(({ speaker, voice }) => [speaker, voice]), Array(4).fill(['Lina Gray', 'echo']));
});

test('analyzeCharacters emits the finalized Wiki names and majority voice to Studio', async (t) => {
  t.mock.method(ConfigService, 'get', () => undefined);
  const batches: unknown[] = [];
  const lines = [
    speakerLine('one', 'Roxy', 'fable'),
    speakerLine('two', 'Roxy Migurdia', 'nova'),
    speakerLine('three', 'Child Roxy', 'nova')
  ];
  const ctx = {
    beginJob: () => new AbortController(),
    endJob: () => {},
    cleanSubtitleText: (text: string) => text,
    emitProgress: () => {},
    emitAnalysisBatch: (batch: unknown) => batches.push(batch),
    waitIfPaused: async () => {},
    runWithRateLimitRetry: (operation: () => Promise<unknown>) => operation(),
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: true }),
      analyzeCharactersBatch: async () => ({ characters: [], lines })
    },
    seriesBrainService: {
      buildAnimeCastContext: () => [],
      buildAnimeTranslationContextWithTrace: async () => null,
      getSeries: () => undefined,
      resolveEpisodeSharedContext: async () => ({
        episodeCharacters: [{ name: 'Roxy Migurdia' }]
      })
    }
  } as unknown as DubbingContext;
  const result = await new DiarizationService(ctx, {} as DiarizationDeps).analyzeCharacters({
    seriesId: 'series',
    segments: lines.map(({ id }, index) => ({ id, start: index, end: index + 1, text: 'Line' }))
  });
  assert.deepEqual(result.map(({ speaker, voice }) => [speaker, voice]), Array(3).fill(['Roxy Migurdia', 'nova']));
  assert.deepEqual(batches.at(-1), result);
});

const translationLine = (id: string, text: string, translatedText = text) =>
  ({ id, text, sourceText: text, translatedText, durationSec: 5, start: 0, end: 5 });

test('repairs remaining double dashes and marks only multi-word unintelligible source copies', async () => {
  const lines = [
    translationLine('dash', 'I heard it!', 'Yüksek sesle duydum--'),
    translationLine('dash-retry', 'Intermediate or higher', 'orta seviye---'),
    translationLine('fantasy', 'Epabuhia! Akunaja taku! La took!'),
    translationLine('translated', 'Vezanu! Maloko shivu! Shavo kepli!'),
    translationLine('identified-by-retry', 'Bala moro teva kesh'),
    translationLine('name', 'Rudy!'),
    translationLine('short-name', 'Paul?'),
    translationLine('long-name', 'Paul Winchester?'),
    translationLine('target', 'Bunu şimdi yap! Sonra geri gel!'),
    translationLine('commands', 'Run quickly! Hide downstairs! Stay quiet!'),
    translationLine('source', 'Wait there! I need to catch up!'),
    translationLine('original', 'Sometimes!', '[ORİJİNAL]')
  ];
  const result = await runPostTranslationQualityGate(lines, {
    sameLanguage: false,
    signal: new AbortController().signal,
    translateBatch: async () => ({
      'dash-retry': 'orta seviye--',
      'long-name': '[ORİJİNAL]',
      'identified-by-retry': '[ORİJİNAL]',
      translated: 'Yolumuzu açın!'
    })
  });
  assert.deepEqual(result, [
    { id: 'dash', translatedText: 'Yüksek sesle duydum...' },
    { id: 'dash-retry', translatedText: 'orta seviye...' },
    { id: 'fantasy', translatedText: '[ORİJİNAL]' },
    { id: 'translated', translatedText: 'Yolumuzu açın!' },
    { id: 'identified-by-retry', translatedText: '[ORİJİNAL]' }
  ]);
});

test('respects the keep-original preference and still cleans dashes when retry fails', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const result = await runPostTranslationQualityGate([
    translationLine('fantasy', 'Epabuhia! Akunaja taku! La took!'),
    translationLine('dash', 'I heard it!', '[whispers] Duydum--')
  ], {
    sameLanguage: false,
    keepUnintelligibleSpeech: false,
    signal: new AbortController().signal,
    translateBatch: async () => { throw new Error('Provider unavailable'); }
  });
  assert.deepEqual(result, [{ id: 'dash', translatedText: '[whispers] Duydum...' }]);
});

test('defaults new OpenRouter tasks to Luna and honors stored global and task models', (t) => {
  const values: Record<string, unknown> = {};
  t.mock.method(ConfigService, 'get', (key: string) => values[key]);
  assert.equal(ConfigService.resolveOpenRouterModel('analyze'), 'openai/gpt-5.6-luna');
  assert.equal(ConfigService.resolveOpenRouterModel('translate'), 'openai/gpt-5.6-luna');
  values.openRouterModel = 'openai/gpt-4o-mini';
  values.openRouterTaskModels = { analyze: ' custom/analysis ' };
  assert.equal(ConfigService.resolveOpenRouterModel('analyze'), 'custom/analysis');
  assert.equal(ConfigService.resolveOpenRouterModel('translate'), 'openai/gpt-4o-mini');
});
