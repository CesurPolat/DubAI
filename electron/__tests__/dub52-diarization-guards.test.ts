import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyzeBatchWithMissingRetry,
  collectPureClusterWinners,
  computeOverlapVolumes,
  harmonizeClusterLines,
  isNonDialogueMetaLine
} from '../modules/dubbing/diarization.service';
import { findOverlappingSegmentGroups } from '../modules/dubbing/overlap-separation.service';
import type { AnalyzedLineResult } from '../services/gpt.service';

const adult = { name: 'Adult Rudeus', voice: 'echo', gender: 'male' } as const;
const lilia = { name: 'Lilia', voice: 'nova', gender: 'female' } as const;
const clusterId = 'SPK_1';

function analyzed(id: string, speaker = 'Adult Rudeus', voice = 'echo'): AnalyzedLineResult {
  return { id, speaker, voice, speakingStyle: '' };
}

function clusterSegments(lines: readonly AnalyzedLineResult[], pitches: readonly number[] = []) {
  return new Map(lines.map(({ id }, index) => [id, {
    clusterId,
    pitchHz: pitches[index] ?? 130,
    voiceprintEligible: true
  }]));
}

test('mixed CAM++ clusters preserve LLM lines and have no voiceprint candidate', () => {
  const lines = [
    analyzed('1'), analyzed('2'), analyzed('3'),
    analyzed('4', 'Paul'), analyzed('5', 'Paul')
  ];
  const segments = clusterSegments(lines);
  const winners = collectPureClusterWinners(lines, segments);
  assert.equal(winners.size, 0);
  const identities = new Map([...winners.keys()].map((id) => [id, adult]));
  assert.deepEqual(harmonizeClusterLines(lines, segments, identities, new Map([[clusterId, 130]]), true), lines);
});

test('CAM++ accepts 65% purity and excludes meta labels, reasons and markers from voting and overrides', () => {
  const dialogue = Array.from({ length: 20 }, (_, index) =>
    analyzed(String(index), index < 13 ? adult.name : 'Paul'));
  const titles = [
    analyzed('title-1', 'Ekran Başlığı'),
    { ...analyzed('title-2', 'Zenith', 'nova'), speakerReason: 'Ekran başlığı' },
    { ...analyzed('title-3', 'Paul'), text: '[ORIGINAL]' }
  ];
  const lines = [...dialogue, ...titles];
  const segments = clusterSegments(lines);
  assert.deepEqual(collectPureClusterWinners(lines, segments).get(clusterId), {
    winner: { name: adult.name, voice: adult.voice, count: 13, voiceprintVotes: 13 },
    canRegisterVoiceprint: true
  });
  const pitches = new Map([[clusterId, 130]]);
  assert.deepEqual(harmonizeClusterLines(lines, segments, new Map([[clusterId, adult]]), pitches, true).slice(-3), titles);
  const meta = { name: 'Title Card', voice: 'echo', gender: 'male' } as const;
  assert.deepEqual(harmonizeClusterLines(lines, segments, new Map([[clusterId, meta]]), pitches, true), lines);
});

test('CAM++ protects high-pitched lines from a baritone winner and blocks 85 Hz divergence', () => {
  const lines = [
    analyzed('1', 'Lilia', 'nova'),
    analyzed('2', 'Zenith', 'nova'),
    analyzed('3', 'Roxy', 'nova'),
    analyzed('4', 'Paul')
  ];
  const segments = clusterSegments(lines, [258, 242, 320, 210]);
  assert.deepEqual(
    harmonizeClusterLines(lines, segments, new Map([[clusterId, adult]]), new Map([[clusterId, 260]]), true),
    lines
  );
  const divergent = [analyzed('5', 'Ruijerd')];
  assert.deepEqual(harmonizeClusterLines(
    divergent, clusterSegments(divergent, [200]), new Map([[clusterId, adult]]), new Map([[clusterId, 115]]), true
  ), divergent);
});

test('CAM++ protects low baritone and opposite-voice lines unless measured pitch supports a gender override', () => {
  const lines = [
    analyzed('1', 'Paul', 'echo'), analyzed('2', 'Paul', 'echo'),
    analyzed('3', 'Paul', 'echo'), analyzed('4', 'Paul', 'echo'),
    analyzed('5', 'Zenith', 'nova')
  ];
  const pitches = new Map([[clusterId, 200]]);
  const segments = clusterSegments(lines, [110, 140, 0, 210, 190]);
  const result = harmonizeClusterLines(lines, segments, new Map([[clusterId, lilia]]), pitches, false);
  assert.deepEqual(result.slice(0, 3), lines.slice(0, 3));
  assert.deepEqual(result.slice(3), [analyzed('4', 'Lilia', 'nova'), analyzed('5', 'Lilia', 'nova')]);

  const highBoy = { name: 'Child Rudeus', voice: 'echo', gender: 'male' } as const;
  assert.equal(harmonizeClusterLines(
    [lines[3]], segments, new Map([[clusterId, highBoy]]), pitches, true
  )[0].speaker, highBoy.name);
});

test('CAM++ harmonizes compatible dialogue and syncs a case-insensitive identity without adding a speaker reason', () => {
  const lines = [
    analyzed('1', 'Paul', 'onyx'),
    { ...analyzed('2', 'adult rudeus', 'nova'), speakerReason: 'Existing reason' },
    analyzed('3', 'Zenith', 'nova'),
    analyzed('4', 'Zenith', 'nova')
  ];
  const segments = clusterSegments(lines, [128, 300, 149, 150]);
  assert.deepEqual(
    harmonizeClusterLines(lines, segments, new Map([[clusterId, adult]]), new Map([[clusterId, 130]]), true),
    [
      { ...analyzed('1'), speakerReason: 'CAM++ SPK_1 kümesinin ortak konuşmacısı' },
      { ...lines[1], voice: 'echo' },
      { ...analyzed('3'), speakerReason: 'CAM++ SPK_1 kümesinin ortak konuşmacısı' },
      lines[3]
    ]
  );
});

for (const initiallyMissing of [1, 7]) {
  test(`character batch recovers dropped IDs from a ${30 - initiallyMissing}/30 response`, async () => {
    const firstId = initiallyMissing === 1 ? 151 : 241;
    const slice = Array.from({ length: 30 }, (_, index) => ({ id: String(firstId + index) }));
    const missingItems = slice.slice(-initiallyMissing);
    const requests: string[][] = [];
    const result = await analyzeBatchWithMissingRetry(slice, async (items, resolved, attempt) => {
      requests.push(items.map(({ id }) => id));
      const responses = (attempt === 0 ? items.slice(0, -initiallyMissing)
        : attempt === 1 && initiallyMissing > 1 ? items.slice(0, -1) : items).map(({ id }) => analyzed(id));
      const resolvedCount = attempt === 0 ? 0 : attempt === 1 ? 30 - initiallyMissing : 29;
      assert.deepEqual(resolved.map(({ id }) => id), slice.slice(0, resolvedCount).map(({ id }) => id));
      return {
        characters: attempt === 0 ? [adult] : [{ ...adult, name: adult.name.toLowerCase() }, lilia],
        lines: [...responses.reverse(), analyzed(responses[0].id, 'Duplicate'), analyzed('unknown')]
      };
    });
    assert.deepEqual(requests, [
      slice.map(({ id }) => id),
      missingItems.map(({ id }) => id),
      ...(initiallyMissing > 1 ? [[slice[29].id]] : [])
    ]);
    assert.deepEqual(result, { characters: [adult, lilia], lines: slice.map(({ id }) => analyzed(id)), missingIds: [] });
  });
}

test('character batch returns resolved lines and missing IDs after exactly two retries', async () => {
  const slice = [{ id: '179' }, { id: '180' }];
  const requests: string[][] = [];
  const result = await analyzeBatchWithMissingRetry(slice, async (items, resolved, attempt) => {
    requests.push(items.map(({ id }) => id));
    if (attempt > 0) assert.deepEqual(resolved, [analyzed('179')]);
    return { characters: [adult], lines: [analyzed('179')] };
  });
  assert.deepEqual(requests, [['179', '180'], ['180'], ['180']]);
  assert.deepEqual(result, { characters: [adult], lines: [analyzed('179')], missingIds: ['180'] });
});

test('standalone non-dialogue labels, reason markers and original-audio text are recognized', () => {
  for (const speaker of [
    'OP', 'ED', 'Opening', 'Ending', 'Title', 'Title Card', 'Screen', 'Screen Text', 'Sign',
    'Caption', 'Credits', 'Jenerik', 'Başlık', 'Ekran', 'Ekran Başlığı', 'Ekran Yazısı', 'Şarkı', 'Müzik', 'SFX'
  ]) {
    assert.equal(isNonDialogueMetaLine({ speaker: ` ${speaker.toUpperCase()} ` }), true, speaker);
  }
  for (const speakerReason of [
    'Ekran başlığı', 'Ekran yazısı', 'title card', 'on-screen text', 'episode title',
    'bölüm başlığı', 'jenerik', 'açılış şarkısı', 'kapanış şarkısı'
  ]) {
    assert.equal(isNonDialogueMetaLine({ speakerReason: `This is ${speakerReason}.` }), true, speakerReason);
  }
  assert.equal(isNonDialogueMetaLine({ text: ' [ORİJİNAL] ' }), true);
  assert.equal(isNonDialogueMetaLine({ text: ' [ORIGINAL] spoken dialogue' }), false);
  assert.equal(isNonDialogueMetaLine({ speaker: 'Ed Elric' }), false);
});

test('screen titles leave dialogue #382 at full volume and stay out of separation groups', () => {
  const headers = [
    { speaker: 'Ekran Başlığı' }, { speaker: 'Title Card' }, { speaker: 'OP' },
    { speakerReason: 'Ekran başlığı' }, { translatedText: '[ORİJİNAL]' }
  ];
  const settings = { autoDuckOverlap: true, overlapDuckLevel: 0.45 };
  const dialogue = { id: '382', start: 2, end: 3, speaker: 'Paul' };
  const secondDialogue = { id: '383', start: 2.75, end: 3.5, speaker: 'Zenith' };
  for (const header of headers) {
    const title = { id: '380', start: 1, end: 4, ...header };
    const titleLine = { ...analyzed(title.id), ...header, volume: 0.45 };
    const dialogueLine = analyzed(dialogue.id, dialogue.speaker);
    assert.deepEqual(computeOverlapVolumes([titleLine, dialogueLine], [title, dialogue], settings)
      .map(({ volume }) => volume), [1, 1]);
    assert.deepEqual(findOverlappingSegmentGroups([title, dialogue]), []);
    assert.deepEqual(findOverlappingSegmentGroups([title, dialogue, secondDialogue])
      .map(({ segmentIds }) => segmentIds), [['382', '383']]);
  }
  assert.deepEqual(computeOverlapVolumes(
    [analyzed(dialogue.id, dialogue.speaker), analyzed(secondDialogue.id, secondDialogue.speaker)],
    [dialogue, secondDialogue], settings
  ).map(({ volume }) => volume), [1, 0.45]);
});
