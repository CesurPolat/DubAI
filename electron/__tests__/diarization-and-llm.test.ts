import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { LlmClientService } from '../modules/ai/llm-client.service';
import {
  buildEpisodeSeriesCast,
  filterReliableClusterHint,
  filterVoiceprintsForEpisode,
  isVoiceprintName,
  normalizeAnalyzedSpeakerLine,
  splitBimodalDualVoiceSpeakers,
  withEnergyHints
} from '../modules/dubbing/diarization.service';
import { parseWikiEpisodeCharacters, parseWikiGenderFromWikitext } from '../modules/series-brain/wiki.service';
import { resolveVoiceprintsPath } from '../modules/dubbing/dubbing-context';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

test('classifies loudness relative to the cluster median or the episode median', () => {
  const hints = withEnergyHints([
    { loudnessDb: -25, clusterId: 'A' },
    { loudnessDb: -20, clusterId: 'A' },
    { loudnessDb: -20, clusterId: 'A' },
    { loudnessDb: -15.5, clusterId: 'A' },
    ...Array.from({ length: 5 }, () => ({ loudnessDb: -24 })),
    { loudnessDb: -19 },
    { loudnessDb: -80, clusterId: 'A' },
    {}
  ]).map(({ energyHint }) => energyHint);
  assert.deepEqual(hints, [
    'quiet', 'normal', 'normal', 'loud',
    'normal', 'normal', 'normal', 'normal', 'normal',
    'loud', 'quiet', undefined
  ]);
});

test('DUB-39 classifies quiet UVR vocal baselines (-27 dB) relatively without false quiet flags', () => {
  const hints = withEnergyHints([
    { loudnessDb: -27 },
    { loudnessDb: -27.5 },
    { loudnessDb: -26.8 },
    { loudnessDb: -32.5 },
    { loudnessDb: -22.0 }
  ]).map(({ energyHint }) => energyHint);
  assert.deepEqual(hints, ['normal', 'normal', 'normal', 'quiet', 'loud']);
});

test('DUB-39 suppresses singleton and short (<1.6s) voiceCluster hints', () => {
  assert.equal(filterReliableClusterHint('SPK_36', 1, 2.5), undefined);
  assert.equal(filterReliableClusterHint('SPK_9', 8, 1.55), undefined);
  assert.equal(filterReliableClusterHint('SPK_2', 12, 1.6), 'SPK_2');
  assert.equal(filterReliableClusterHint(undefined, 12, 3.0), undefined);
});

test('DUB-39 narrows seriesCast to episode cast + knownCharacters and strips Wiki template artifacts', () => {
  const raw = [
    { name: 'Rudeus Greyrat |race= Human', aliases: ['Rudy', '|status= Alive'], gender: 'male' as const, ageGroup: 'child', personality: 'Smart {{cite}} |hair= Brown' },
    { name: 'Eris Greyrat', aliases: [], gender: 'female' as const, ageGroup: 'child' },
    { name: 'Adult Rudeus', aliases: [], gender: 'male' as const, ageGroup: 'adult' },
    ...Array.from({ length: 40 }, (_, i) => ({
      name: `Unrelated Char ${i + 1}`,
      aliases: [],
      gender: 'male' as const,
      ageGroup: 'adult'
    }))
  ];
  const narrowed = buildEpisodeSeriesCast(
    raw,
    [{ name: 'Eris Greyrat', gender: 'female' }, { name: 'Ruijerd Superdia', gender: 'male' }],
    [{ name: 'Adult Rudeus' }],
    15
  );
  assert.deepEqual(narrowed.map((c) => c.name), ['Eris Greyrat', 'Ruijerd Superdia', 'Adult Rudeus']);
  // Verify Wiki artifact stripping when Rudeus is in episode cast
  const cleaned = buildEpisodeSeriesCast(raw, [{ name: 'Rudeus Greyrat' }], [], 15);
  assert.equal(cleaned[0].name, 'Rudeus Greyrat');
  assert.deepEqual(cleaned[0].aliases, ['Rudy']);
  assert.equal(cleaned[0].personality, 'Smart');
});

test('DUB-39 normalizes Anatıcı/OP and applies acoustic-confirmed Child -> Adult guard safely', () => {
  assert.equal(normalizeAnalyzedSpeakerLine({ speaker: 'Anatıcı', voice: 'onyx' }).speaker, 'Anlatıcı');
  assert.equal(
    normalizeAnalyzedSpeakerLine({ speaker: 'Adult Rudeus', voice: 'echo', speakerReason: 'OP açılış başlık kartı' }).speaker,
    'OP'
  );

  const adultProfileByBaseName = new Map([['rudeus', { name: 'Adult Rudeus', voice: 'echo' }]]);
  const adultClusterByBaseName = new Map([['rudeus', 'SPK_2']]);

  // ep9 #280-283: baritone 90Hz + SPK_2 mislabeled as Child Rudeus -> corrected to Adult Rudeus
  const fixedAdult = normalizeAnalyzedSpeakerLine(
    { speaker: 'Child Rudeus', voice: 'fable' },
    { pitchHz: 90, clusterId: 'SPK_2', adultProfileByBaseName, adultClusterByBaseName }
  );
  assert.equal(fixedAdult.speaker, 'Adult Rudeus');
  assert.equal(fixedAdult.voice, 'echo');

  // ep9 #236 boundary: high-pitched 230Hz child voice must NEVER be overridden to Adult Rudeus
  const keptChild = normalizeAnalyzedSpeakerLine(
    { speaker: 'Child Rudeus', voice: 'fable' },
    { pitchHz: 230, clusterId: 'SPK_2', adultProfileByBaseName, adultClusterByBaseName }
  );
  assert.equal(keptChild.speaker, 'Child Rudeus');
  assert.equal(keptChild.voice, 'fable');
});

test('allows canonical voiceprint names and rejects generic labels and numbered clones', () => {
  for (const name of ['Child Rudeus', 'Man-God', ' Eris ']) {
    assert.equal(isVoiceprintName(name), true, name);
  }
  for (const name of ['Male Teenager 1', 'Female Student', 'Eris 2', 'SPK_4', 'Narrator', '', null]) {
    assert.equal(isVoiceprintName(name), false, String(name));
  }
});

function mockAnalysisResponse(t: TestContext, lines: Array<Record<string, string>>) {
  t.mock.method(ConfigService, 'get', (key: string) => key === 'gptToken' ? 'sk-test-only' : undefined);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  t.mock.method(llmTraceService, 'record', () => {});
  t.mock.method(usageLedger, 'record', () => {});
  return t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '```json\n' + JSON.stringify({ lines }) + '\n```' } }]
  }));
}

const items = [
  { id: 'short', text: 'Really?', start: 0, end: 1, needsStyle: true },
  { id: 'short-unstyled', text: 'Yes.', start: 1, end: 2, needsStyle: true },
  { id: 'long', text: 'I knew you would come back.', start: 2, end: 5 }
];

test('keeps selective speaking styles and speaker reasons from fenced analysis JSON', async (t) => {
  const fetchMock = mockAnalysisResponse(t, [
    { id: 'short', speaker: 'Eris', speakingStyle: '  Whisper in disbelief  ', speakerReason: ' CAM++   SPK_4 baskın ' },
    { id: 'short-unstyled', speaker: 'Eris', speakerReason: 'bir iki üç dört beş altı yedi sekiz dokuz on onbir oniki onüç ondört onbeş' },
    { id: 'long', speaker: 'Eris' }
  ]);
  const client = new LlmClientService(() => ({}));
  const { lines } = await client.analyzeCharactersBatch(items, [], undefined, undefined, {
    skipSpeakingStyle: true, includeSpeakerReason: true
  });

  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(lines.map(({ id, speakingStyle, speakerReason }) => [id, speakingStyle, speakerReason]), [
    ['short', 'Whisper in disbelief', 'CAM++ SPK_4 baskın'],
    ['short-unstyled', 'Speak naturally', 'bir iki üç dört beş altı yedi sekiz dokuz on onbir oniki onüç ondört'],
    ['long', '', undefined]
  ]);
});

test('omits disabled speaker reasons and supplies default style in regular mode', async (t) => {
  mockAnalysisResponse(t, [{ id: 'long', speaker: 'Eris', speakerReason: 'LN sahnesi' }]);
  const client = new LlmClientService(() => ({}));
  const { lines } = await client.analyzeCharactersBatch([items[2]], [], undefined, undefined, {
    includeSpeakerReason: false
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].speakingStyle, 'Speak naturally');
  assert.equal(Object.hasOwn(lines[0], 'speakerReason'), false);
});

test('DUB-80 sends short-call F0 without a cluster or a stale voiceprint', async (t) => {
  const fetchMock = mockAnalysisResponse(t, [{ id: '101', speaker: 'Zenith', speakingStyle: 'Call out' }]);
  await new LlmClientService(() => ({})).analyzeCharactersBatch([{
    id: '101', text: 'Rudy!', start: 1, end: 1.5, pitchHz: 275.9, audioGenderHint: 'uncertain',
    clusterId: 'SPK_1', matchedSpeaker: 'Child Roxy'
  }], []);
  const [, init] = fetchMock.mock.calls[0].arguments as Parameters<typeof fetch>;
  const [line] = JSON.parse(JSON.parse(String(init?.body)).messages[1].content).lines;
  assert.equal(line.pitchHz, 276);
  assert.equal(line.genderHint, 'female or child');
  assert.equal(line.voiceCluster, undefined);
  assert.equal(line.matchedVoiceprint, undefined);
});

test('DUB-67 character-analysis prompt treats quiet radio dialogue as spoken delivery', async (t) => {
  const fetchMock = mockAnalysisResponse(t, [{ id: 'radio', speaker: 'Unknown Male', speakingStyle: 'Speak urgently' }]);
  const client = new LlmClientService(() => ({}));
  await client.analyzeCharactersBatch([
    { id: 'radio', text: 'Send backup!', start: 0, end: 1, energyHint: 'quiet' }
  ], []);
  const [, init] = fetchMock.mock.calls[0].arguments as Parameters<typeof fetch>;
  const { messages } = JSON.parse(String(init?.body));
  const prompt = messages.find(({ role }: { role: string }) => role === 'system').content;
  assert.match(prompt, /energyHint of "quiet" means low measured dB only/);
  assert.match(prompt, /"Whisper" or "Whisper softly" only when.*genuine close or secretive whisper/);
  assert.match(prompt, /quiet radio announcements, crowd speech or normal dialogue.*"Speak calmly" or "Speak urgently"/);
});

test('DUB-44 parseWikiGenderFromWikitext handles inline single-line Wiki infoboxes (ep10 Nokopara/Vizquel)', () => {
  assert.equal(
    parseWikiGenderFromWikitext('{{Character Infobox |Race = Demon |Gender = Male |Birth = K3XX}}'),
    'male'
  );
  assert.equal(
    parseWikiGenderFromWikitext('{{Character Infobox|Gender = Female|Race = Demon race}}'),
    'female'
  );
  assert.equal(
    parseWikiGenderFromWikitext('|kanji=|Died=|Gender=Male|Race=Demon'),
    'male'
  );
  assert.equal(parseWikiGenderFromWikitext('{{Character Infobox |Race = Human}}'), 'unknown');
});

test('DUB-44 splitBimodalDualVoiceSpeakers splits merged Child/Adult protagonist when opted in', () => {
  const lines = [
    { id: 'r1', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r2', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r3', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r4', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r5', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r6', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'r7', speaker: 'Rudeus Greyrat', voice: 'echo' },
    { id: 'e1', speaker: 'Eris Greyrat', voice: 'nova' },
    { id: 'e2', speaker: 'Eris Greyrat', voice: 'nova' },
    { id: 'e3', speaker: 'Eris Greyrat', voice: 'nova' }
  ];
  const meta = new Map([
    ['r1', { pitchHz: 250, clusterId: 'SPK_1' }],
    ['r2', { pitchHz: 286, clusterId: 'SPK_1' }],
    ['r3', { pitchHz: 238, clusterId: 'SPK_1' }],
    ['r4', { pitchHz: 121, clusterId: 'SPK_3' }],
    ['r5', { pitchHz: 106, clusterId: 'SPK_3' }],
    ['r6', { pitchHz: 89, clusterId: 'SPK_3' }],
    ['r7', { pitchHz: 162, clusterId: 'SPK_3' }],
    ['e1', { pitchHz: 290, clusterId: 'SPK_5' }],
    ['e2', { pitchHz: 260, clusterId: 'SPK_5' }],
    ['e3', { pitchHz: 310, clusterId: 'SPK_5' }]
  ]);

  const res = splitBimodalDualVoiceSpeakers(lines, meta);
  assert.equal(res.changed.length, 7);
  assert.deepEqual(
    res.lines.map((l) => [l.id, l.speaker, l.voice]),
    [
      ['r1', 'Child Rudeus', 'fable'],
      ['r2', 'Child Rudeus', 'fable'],
      ['r3', 'Child Rudeus', 'fable'],
      ['r4', 'Adult Rudeus', 'echo'],
      ['r5', 'Adult Rudeus', 'echo'],
      ['r6', 'Adult Rudeus', 'echo'],
      ['r7', 'Adult Rudeus', 'echo'],
      ['e1', 'Eris Greyrat', 'nova'],
      ['e2', 'Eris Greyrat', 'nova'],
      ['e3', 'Eris Greyrat', 'nova']
    ]
  );
});

test('DUB-44 resolveVoiceprintsPath isolates voiceprints per episode/project even when seriesId is set', () => {
  const ep9Path = resolveVoiceprintsPath('/videos', 'ser_mt', 'proj-ep9');
  const ep10Path = resolveVoiceprintsPath('/videos', 'ser_mt', 'proj-ep10');
  assert.ok(ep9Path && ep10Path);
  assert.notEqual(ep9Path, ep10Path);
  assert.match(ep9Path.replace(/\\/g, '/'), /\/\.dubai-work\/projects\/proj-ep9\/voiceprints\.json$/);
  assert.match(ep10Path.replace(/\\/g, '/'), /\/\.dubai-work\/projects\/proj-ep10\/voiceprints\.json$/);

  const seriesFallback = resolveVoiceprintsPath('/videos', 'ser_mt');
  assert.ok(seriesFallback);
  assert.match(seriesFallback.replace(/\\/g, '/'), /\/\.dubai-work\/_series_brain\/ser_mt\/voiceprints\.json$/);
});

test('DUB-21 Wiki episode cast skips non-speaking appearances and preserves link names', () => {
  const excluded = [
    'cameo', 'silent', 'no dialogue', 'unvoiced', 'non-speaking',
    'mentioned', 'mentioned only', 'pictured', 'portrait', 'corpse', 'statue',
    'flashback, Silent', 'flashback; cameo'
  ];
  const section = [
    ...excluded.map((marker, i) => '* [[Excluded ' + i + ']] (' + marker + ')'),
    '* [[Rudeus Greyrat|Rudeus]]',
    '* [[rudeus greyrat]]',
    '* [[Characters#Sylphiette]] (flashback)',
    '* [[Characters#Voice|Orsted]] (voice)',
    '* [[Paul Greyrat|Paul (cameo)]]',
    '* (silent) [[No Speaking Role]]'
  ].join('\r\n');

  assert.deepEqual(parseWikiEpisodeCharacters(section), [
    'Rudeus Greyrat', 'Sylphiette', 'Orsted', 'Paul Greyrat'
  ]);
});

test('DUB-21 voiceprint paths use scope precedence and fallbacks', () => {
  const root = '/videos';
  const project = join(root, '.dubai-work', 'projects', 'proj_9', 'voiceprints.json');
  const series = join(root, '.dubai-work', '_series_brain', 'ser_mt', 'voiceprints.json');
  assert.equal(resolveVoiceprintsPath(root, 'ser mt', 'proj/9', 'project'), project);
  assert.equal(resolveVoiceprintsPath(root, 'ser mt', 'proj/9', 'series'), series);
  assert.equal(resolveVoiceprintsPath(root, 'ser mt', '   ', 'project'), series);
  assert.equal(resolveVoiceprintsPath(root, undefined, 'proj/9', 'series'), project);
  assert.equal(resolveVoiceprintsPath(root, undefined, undefined, 'series'), join(root, 'voiceprints.json'));
  assert.equal(resolveVoiceprintsPath(root, 'ser mt', 'proj/9', 'off'), null);
});

test('DUB-21 episode voiceprints apply scope, name hygiene, age variants and cast aliases', () => {
  const episodeNames = [
    'Rudeus Greyrat', 'Child Rudeus', 'Adult Rudeus', 'Child Rudeus Greyrat',
    'Adult Rudeus Greyrat', 'Rudeus', 'Ruijerd Superdia', 'Ruijerd', 'Dead End'
  ];
  const offEpisodeNames = ['Paul Greyrat', 'Zenith Greyrat', 'Lilia', 'Zen'];
  const voiceprints = [...episodeNames, ...offEpisodeNames, '', 'SPK_2', 'Rudeus 2'].map((name) => ({ name }));
  const context = {
    episodeCharacters: [{ name: 'Rudeus Greyrat' }, { name: 'Dead End' }],
    seriesCast: [
      { name: 'Ruijerd Superdia', aliases: ['Ruijerd', 'Dead End'] },
      { name: 'Zenith Greyrat', aliases: ['Zen'] }
    ]
  };
  const filteredNames = (scope: 'project' | 'series' | 'off', episodeCharacters = context.episodeCharacters) =>
    filterVoiceprintsForEpisode(voiceprints, { ...context, scope, episodeCharacters }).map((vp) => vp.name);

  assert.deepEqual(filteredNames('off'), []);
  assert.deepEqual(filteredNames('project'), [...episodeNames, ...offEpisodeNames]);
  assert.deepEqual(filteredNames('series'), episodeNames);
  assert.deepEqual(filteredNames('series', []), [...episodeNames, ...offEpisodeNames]);
});
