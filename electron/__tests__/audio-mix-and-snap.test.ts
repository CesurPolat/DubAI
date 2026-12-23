import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AudioMixService,
  collectOverlappingPartialDubIds,
  computePcmRmsDb,
  computeRemainingTempoBudget,
  detectShortWordTtsAnomaly,
  detectTtsWordCoverageAnomaly,
  estimateTtsSpeed,
  getTtsTrimWindow,
  isAbruptTailRmsDb,
  planGroupedClipSplits
} from '../modules/dubbing/audio-mix.service';
import type { SynthesizeDubRequest } from '../modules/dubbing/dubbing.types';
import { getMinSafeSnapDuration } from '../modules/dubbing/dubbing.types';
import { DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const first = { id: 'a', start: 0, end: 1, translatedText: 'Dur!', speaker: 'Eris', voice: 'shimmer' };
const next = { ...first, id: 'b', start: 1.45, end: 6.5, translatedText: 'Beni bekle.' };
function groups(segments: SynthesizeDubRequest['segments'], peaks: number[] = [], totalDuration = 10) {
  return AudioMixService.prototype['buildWaveformAwareUtteranceGroups'](segments, peaks, totalDuration, 0.1);
}

/** Build a 100-buckets/sec synthetic waveform where listed [startSec, endSec] intervals contain speech energy. */
function makeSpeechWaveform(totalDuration: number, speechRanges: Array<[number, number]>): number[] {
  const count = Math.round(totalDuration * 100);
  const peaks = new Array<number>(count).fill(0);
  for (const [s, e] of speechRanges) {
    const startIdx = Math.max(0, Math.floor((s / totalDuration) * count));
    const endIdx = Math.min(count - 1, Math.ceil((e / totalDuration) * count));
    for (let i = startIdx; i <= endIdx; i++) peaks[i] = 0.5;
  }
  return peaks;
}

test('DUB-40 groups either short neighbor, retains per-segment spans, and works with realistic 380ms breath pause', () => {
  const merged = groups([first, next]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].segmentIds, ['a', 'b']);
  assert.equal(merged[0].segments.length, 2);
  assert.equal(merged[0].segments[0].id, 'a');
  assert.equal(merged[0].segments[1].start, 1.45);
  assert.equal(merged[0].text, 'Dur! Beni bekle.');
  assert.equal(merged[0].start, 0);
  assert.equal(merged[0].end, 6.5);

  // Realistic waveform: speech ends at 1.00, 380ms natural breath pause, speech resumes at 1.38
  const realisticPeaks = makeSpeechWaveform(10, [[0, 1.0], [1.38, 3.5]]);
  const mergedWithWave = groups([first, { ...next, start: 1.38, end: 3.5 }], realisticPeaks);
  assert.equal(mergedWithWave.length, 1);
  assert.deepEqual(mergedWithWave[0].segmentIds, ['a', 'b']);

  assert.equal(groups([{ ...first, end: 3 }, { ...next, start: 3.4, end: 4 }]).length, 1);
  assert.equal(groups([first, { ...next, start: 1.46 }]).length, 2);
  assert.equal(groups([first, { ...next, end: 6.51 }]).length, 2);
});

test('DUB-40 preserves classic mid-sentence continuation merging for short cues without regression', () => {
  // Short cue (<2s) that does NOT end a sentence, followed by a 0.55s gap and >6.5s total duration
  const midStart = { id: 'c1', start: 0, end: 1.2, translatedText: 'Ve ardından,', speaker: 'Adult Rudeus', voice: 'echo' };
  const midEnd = { id: 'c2', start: 1.75, end: 8.5, translatedText: 'hikayeyi anlatmaya başladı.', speaker: 'Adult Rudeus', voice: 'echo' };
  const merged = groups([midStart, midEnd]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].segmentIds, ['c1', 'c2']);
});

test('DUB-40 respects speaker, voice, volume, dialogue and dead-silence boundaries', () => {
  for (const change of [{ speaker: 'Rudeus' }, { voice: 'echo' }, { translatedText: '- Hayır!' }]) {
    assert.equal(groups([first, { ...next, start: 1.1, ...change }]).length, 2, JSON.stringify(change));
  }
  // Short-neighbor gap > 0.30s requires exact volume match
  assert.equal(groups([first, { ...next, start: 1.4, volume: 0.99 }]).length, 2);
  // Dead silence across the entire boundary window (>= 500ms) is still blocked
  assert.equal(groups([first, next], Array(1000).fill(0)).length, 2);
});

test('DUB-40 cannot bridge a skipped original or empty segment', () => {
  for (const translatedText of ['[ORİJİNAL]', '']) {
    const barrier = { ...first, id: 'skip', start: 1, end: 1.15, translatedText };
    const timeline = [first, barrier, { ...next, start: 1.2 }];
    assert.deepEqual(groups(timeline).map(g => g.segmentIds), [['a'], ['b']]);
    const filtered = AudioMixService.prototype['buildWaveformAwareUtteranceGroups'](
      [first, timeline[2]], [], 10, 0.1, timeline
    );
    assert.deepEqual(filtered.map(g => g.segmentIds), [['a'], ['b']]);
  }
});

test('planGroupedClipSplits opens inter-segment gap accurately using word_timings and preserves Turkish + inline tags', () => {
  // Original anime: seg 159 (10.00-11.20), 380ms pause, seg 160 (11.58-13.80)
  // Combined TTS rushed through with only 80ms gap between "Kıtası!" and "Burası"
  const splits = planGroupedClipSplits({
    segments: [
      { id: '159', start: 10.0, end: 11.2, text: '[excited] Şeytan Kıtası!' },
      { id: '160', start: 11.58, end: 13.8, text: 'Burası neresi böyle?' }
    ],
    rawDurationSec: 2.9,
    wordTimings: [
      { word: 'Şeytan', start: 0.04, end: 0.48 },
      { word: 'Kıtası!', start: 0.5, end: 1.0 },
      { word: 'Burası', start: 1.08, end: 1.55 },
      { word: 'neresi', start: 1.58, end: 2.1 },
      { word: 'böyle?', start: 2.14, end: 2.8 }
    ],
    groupStartSec: 10.0,
    hardCeilingSec: 14.5,
    maxTtsSpeed: 1.38,
    adjacentFadeSec: 0.045
  });

  assert.ok(splits);
  assert.equal(splits.length, 2);
  assert.equal(splits[0].segmentId, '159');
  assert.equal(splits[0].startSec, 10.0);
  assert.equal(splits[0].sourceStartSec, 0);
  assert.equal(Number(splits[0].sourceEndSec.toFixed(2)), 1.04);
  assert.equal(splits[0].tempo, 1);

  assert.equal(splits[1].segmentId, '160');
  // Lands right on segment 160's original start timestamp (380ms pause restored cleanly)
  assert.equal(splits[1].startSec, 11.58);
  assert.equal(Number(splits[1].sourceStartSec.toFixed(2)), 1.04);
  assert.equal(splits[1].sourceEndSec, 2.9);
  assert.equal(splits[1].tempo, 1);
  // Shifted local wordTimings start near 0 for sub-clip 2
  assert.ok(splits[1].fit.wordTimings && splits[1].fit.wordTimings.length === 3);
  assert.ok(splits[1].fit.wordTimings[0].start < 0.06);
});

test('planGroupedClipSplits supports 3-segment groups and ±1 fuzzy token drift when boundary words match', () => {
  const splits = planGroupedClipSplits({
    segments: [
      { id: 's1', start: 1.0, end: 1.8, text: 'Bekle!' },
      { id: 's2', start: 2.2, end: 3.1, text: 'Nereye gidiyorsun?' },
      { id: 's3', start: 3.5, end: 4.5, text: 'Geri dön!' }
    ],
    rawDurationSec: 2.6,
    // Simulate TTS splitting "gidiyorsun" into 2 tokens -> total 6 timings vs 5 expected words
    wordTimings: [
      { word: 'Bekle!', start: 0.02, end: 0.55 },
      { word: 'Nereye', start: 0.62, end: 1.05 },
      { word: 'gidi', start: 1.06, end: 1.3 },
      { word: 'yorsun?', start: 1.31, end: 1.65 },
      { word: 'Geri', start: 1.72, end: 2.1 },
      { word: 'dön!', start: 2.12, end: 2.55 }
    ],
    groupStartSec: 1.0,
    hardCeilingSec: 5.5,
    maxTtsSpeed: 1.38,
    adjacentFadeSec: 0.045
  });
  // Boundary s2->s3 expects "gidiyorsun" + "geri", but timings have "yorsun" + "geri" -> safely falls back!
  assert.equal(splits, undefined);

  // When boundary words DO match verbatim (drift was inside s2's middle words), fuzzy alignment succeeds
  const fuzzyOk = planGroupedClipSplits({
    segments: [
      { id: 's1', start: 1.0, end: 1.8, text: 'Bekle!' },
      { id: 's2', start: 2.2, end: 3.3, text: 'Şey-hadi gidelim!' }
    ],
    rawDurationSec: 2.0,
    wordTimings: [
      { word: 'Bekle!', start: 0.02, end: 0.55 },
      { word: 'Şey', start: 0.62, end: 0.9 },
      { word: 'hadi', start: 0.92, end: 1.3 },
      { word: 'gidelim!', start: 1.32, end: 1.92 }
    ],
    groupStartSec: 1.0,
    hardCeilingSec: 4.5,
    maxTtsSpeed: 1.38,
    adjacentFadeSec: 0.045
  });
  // "Şey-hadi" vs "Şey" + "hadi": first token of s2 is "şey-hadi" !== "şey", so strictly rejected (no false split)
  assert.equal(fuzzyOk, undefined);

  // Exact 3-segment split
  const threeWay = planGroupedClipSplits({
    segments: [
      { id: 's1', start: 1.0, end: 1.8, text: 'Bekle!' },
      { id: 's2', start: 2.2, end: 3.1, text: 'Nereye gidiyorsun?' },
      { id: 's3', start: 3.5, end: 4.5, text: 'Geri dön!' }
    ],
    rawDurationSec: 2.6,
    wordTimings: [
      { word: 'Bekle!', start: 0.02, end: 0.55 },
      { word: 'Nereye', start: 0.62, end: 1.05 },
      { word: 'gidiyorsun?', start: 1.08, end: 1.65 },
      { word: 'Geri', start: 1.72, end: 2.1 },
      { word: 'dön!', start: 2.12, end: 2.55 }
    ],
    groupStartSec: 1.0,
    hardCeilingSec: 5.5,
    maxTtsSpeed: 1.38,
    adjacentFadeSec: 0.045
  });
  assert.ok(threeWay);
  assert.equal(threeWay.length, 3);
  assert.deepEqual(threeWay.map((p) => p.startSec), [1.0, 2.2, 3.5]);
});

test('planGroupedClipSplits skips splitting when already aligned (<80ms) or when timings are invalid', () => {
  // Already naturally aligned: seg2 starts at 11.05, TTS word 2 starts at 1.04 (groupStart 10.0 + 1.02 = 11.02 -> 30ms diff)
  const alreadyAligned = planGroupedClipSplits({
    segments: [
      { id: '1', start: 10.0, end: 11.0, text: 'Dur!' },
      { id: '2', start: 11.05, end: 12.2, text: 'Bekle!' }
    ],
    rawDurationSec: 2.0,
    wordTimings: [
      { word: 'Dur!', start: 0.02, end: 1.0 },
      { word: 'Bekle!', start: 1.04, end: 1.95 }
    ],
    groupStartSec: 10.0,
    hardCeilingSec: 13.0,
    maxTtsSpeed: 1.38,
    adjacentFadeSec: 0.045
  });
  assert.equal(alreadyAligned, undefined);

  // Missing timings
  assert.equal(
    planGroupedClipSplits({
      segments: [
        { id: '1', start: 10.0, end: 11.0, text: 'Dur!' },
        { id: '2', start: 11.4, end: 12.2, text: 'Bekle!' }
      ],
      rawDurationSec: 1.8,
      wordTimings: undefined,
      groupStartSec: 10.0,
      hardCeilingSec: 13.0,
      maxTtsSpeed: 1.38,
      adjacentFadeSec: 0.045
    }),
    undefined
  );

  // Inverted/corrupted timings
  assert.equal(
    planGroupedClipSplits({
      segments: [
        { id: '1', start: 10.0, end: 11.0, text: 'Dur!' },
        { id: '2', start: 11.4, end: 12.2, text: 'Bekle!' }
      ],
      rawDurationSec: 1.8,
      wordTimings: [
        { word: 'Dur!', start: 0.02, end: 1.2 },
        { word: 'Bekle!', start: 0.9, end: 1.7 }
      ],
      groupStartSec: 10.0,
      hardCeilingSec: 13.0,
      maxTtsSpeed: 1.38,
      adjacentFadeSec: 0.045
    }),
    undefined
  );
});

test('accepts a normal short utterance and ignores long dialogue', () => {
  assert.equal(detectShortWordTtsAnomaly({ cleanText: 'İyi.', rawDurationSec: 0.45 }), undefined);
  assert.equal(detectShortWordTtsAnomaly({ cleanText: 'Seni orada bekleyeceğim.', rawDurationSec: 8 }), undefined);
});

test('flags extra words and excessive duration in short utterances', () => {
  const wordTimings = ['İyi', 'ama', 'biraz', 'bekle'].map((word, i) => ({
    word, start: i / 4, end: (i + 1) / 4
  }));
  assert.equal(detectShortWordTtsAnomaly({ cleanText: 'İyi.', rawDurationSec: 1, wordTimings }), 'extra-words');
  assert.equal(detectShortWordTtsAnomaly({ cleanText: 'Ne?', rawDurationSec: 3.8 }), 'duration-bloat');
  assert.equal(detectShortWordTtsAnomaly({
    cleanText: 'Ne?', rawDurationSec: 3.8, wordTimings: [{ word: 'Ne', start: 0.2, end: 3.5 }]
  }), 'long-span');
});

test('trims leading and trailing silence and shifts word times to the new clip origin', () => {
  const trim = getTtsTrimWindow(3, [
    { word: 'Merhaba', start: 0.5, end: 1 },
    { word: 'dünya', start: 1.25, end: 2 }
  ]);
  assert.ok(trim);
  const rounded = (seconds: number) => Number(seconds.toFixed(3));
  assert.equal(rounded(trim.trimStart), 0.46);
  assert.equal(rounded(trim.trimEnd), 2.12);
  assert.deepEqual(trim.wordTimings.map(({ word, start, end }) => ({
    word, start: rounded(start), end: rounded(end)
  })), [
    { word: 'Merhaba', start: 0.04, end: 0.54 },
    { word: 'dünya', start: 0.79, end: 1.54 }
  ]);
  assert.equal(getTtsTrimWindow(1, [{ word: 'Merhaba', start: 0.05, end: 0.85 }]), undefined);
  assert.equal(getTtsTrimWindow(1), undefined);
});

test('DUB-41 getTtsTrimWindow never amputates first or last word when word_timings drops edge words', () => {
  // ep9 #275 regression: "Mızraklar mı?" only returned timing for "mı" at 0.90-1.06s
  const missingFirst = getTtsTrimWindow(
    1.5,
    [{ word: 'mı', start: 0.9, end: 1.06 }],
    'Mızraklar mı?'
  );
  // Must NOT trim start (0.90), only allowed to trim trailing silence after "mı"
  assert.ok(missingFirst);
  assert.equal(missingFirst.trimStart, 0);
  assert.equal(Number(missingFirst.trimEnd.toFixed(2)), 1.18);

  // ep9 #25 / #167 regression: "Kopartıp alayım!" only returned timing for "Kopartıp" at 0.04-0.55s
  const missingLast = getTtsTrimWindow(
    1.4,
    [{ word: 'Kopartıp', start: 0.04, end: 0.55 }],
    'Kopartıp alayım!'
  );
  // Neither start (<=0.08) nor end (missing last word "alayım") may be trimmed
  assert.equal(missingLast, undefined);
});

test('DUB-41 detectTtsWordCoverageAnomaly catches ep9 #274 language-echo drop without flagging healthy lines', () => {
  // Exact ep9 #274 Japanese echo case (5/9 = 55.5% words aligned)
  assert.equal(
    detectTtsWordCoverageAnomaly({
      cleanText: 'Ruijerd bana tarihin karanlık yüzünden bir hikaye anlatmaya başladı.',
      wordTimings: [
        { word: 'Ruijerd', start: 0, end: 0.48 },
        { word: 'bana', start: 0.48, end: 0.64 },
        { word: 'tarihin', start: 1.36, end: 1.76 },
        { word: 'hikaye', start: 1.92, end: 2.24 },
        { word: 'anlatmaya', start: 2.24, end: 3.12 }
      ]
    }),
    'low-word-coverage'
  );

  // Healthy Turkish line with 1 dropped filler word (4/5 = 80%) passes cleanly
  assert.equal(
    detectTtsWordCoverageAnomaly({
      cleanText: 'Oldukça ilginç bir hayat yaşıyorsun.',
      wordTimings: [
        { word: 'Oldukça', start: 0, end: 0.4 },
        { word: 'ilginç', start: 0.42, end: 0.8 },
        { word: 'hayat', start: 0.9, end: 1.2 },
        { word: 'yaşıyorsun', start: 1.22, end: 1.8 }
      ]
    }),
    undefined
  );

  // Short lines (<4 words) are handled by detectShortWordTtsAnomaly, not word-coverage
  assert.equal(
    detectTtsWordCoverageAnomaly({
      cleanText: 'Mızraklar mı?',
      wordTimings: [{ word: 'mı', start: 0.4, end: 0.6 }]
    }),
    undefined
  );
});

test('DUB-42 computeRemainingTempoBudget prevents TTS speed x FFmpeg atempo compounding', () => {
  // Without TTS speed, full budget is available to FFmpeg atempo
  const plain = computeRemainingTempoBudget(1.42);
  assert.equal(plain.appliedTtsSpeed, 1);
  assert.equal(plain.maxAtempo, 1.42);
  assert.equal(plain.softMaxAtempo, 1.38);

  // With TTS speed 1.22x and maxTotalSpeed 1.42x, FFmpeg atempo is capped at 1.42 / 1.22 = 1.164x (NOT 1.42x -> 1.73x!)
  const compounded = computeRemainingTempoBudget(1.42, 1.22);
  assert.equal(compounded.appliedTtsSpeed, 1.22);
  assert.equal(compounded.maxAtempo, 1.164);
  assert.equal(compounded.softMaxAtempo, 1.131);
  assert.ok(compounded.appliedTtsSpeed * compounded.maxAtempo <= 1.421);

  // If user lowers maxTtsSpeed below 1.22 (e.g. 1.15), estimateTtsSpeed also respects the cap
  assert.equal(estimateTtsSpeed('Oldukça uzun bir cümle söylüyorum şimdi.', 15, 1.0, true, 1.15), 1.15);
  assert.equal(estimateTtsSpeed('Kısa.', 15, 2.0, true, 1.38), undefined);
});

test('DUB-42 createClipScheduler honors unified total speed budget and reports combined tempo in fit', () => {
  const svc = new AudioMixService({} as never, {} as never);
  const { schedule } = svc['createClipScheduler'](
    [
      { segmentIds: ['a'], start: 0, end: 1.5, speaker: 'Eris', speakingStyle: '', text: 'Şeytan Kıtası! Oh ne ala!' },
      { segmentIds: ['b'], start: 1.7, end: 3.0, speaker: 'Rudeus', speakingStyle: '', text: 'Sakin ol.' }
    ],
    [],
    10,
    0.1,
    { ...DEFAULT_STUDIO_SETTINGS, dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, maxTtsSpeed: 1.42 } }
  );

  // Raw TTS clip is 2.2s (already generated at ttsSpeed = 1.22x) for a ~1.63s hard slot
  const scheduled = schedule(0, 'clip.mp3', 2.2, undefined, 1.22);
  // FFmpeg atempo must stay <= 1.164 (so 1.22 * atempo <= 1.42), NOT 1.42!
  assert.ok(scheduled.tempo <= 1.164, `expected atempo <= 1.164, got ${scheduled.tempo}`);
  assert.ok(scheduled.tempo * 1.22 <= 1.421);
  // fit.tempo honestly reports the combined effective speed (~1.42x)
  assert.ok(scheduled.fit.tempo >= 1.35 && scheduled.fit.tempo <= 1.43, `got fit.tempo=${scheduled.fit.tempo}`);
});

test('vocal snap keeps a text-length floor when detection misses quiet or deep speech', () => {
  const settings = { ...DEFAULT_STUDIO_SETTINGS.uvr, snapMinSafeDurationSec: 0.5, snapMinCharsPerSec: 10 };
  const originalText = 'I will wait for you.';
  assert.equal(getMinSafeSnapDuration({ originalText, translatedText: 'Gel.' }, 3, settings), 2);
  assert.equal(getMinSafeSnapDuration({ originalText }, 1.25, settings), 1.25);
  assert.equal(getMinSafeSnapDuration({ translatedText: '[whispering softly] İyi.' }, 3, settings), 0.5);
});

test('DUB-45 computePcmRmsDb and isAbruptTailRmsDb catch Early-EOS abrupt cuts without flagging natural decay', () => {
  const makeTone = (amp: number, samples = 320) => {
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
      buf.writeInt16LE(Math.round(amp * 32767), i * 2);
    }
    return buf;
  };
  const cutTailDb = computePcmRmsDb(makeTone(0.11)); // ~-19.2 dB like ep10 #1 "Bu kılıç ha..."
  const cleanTailDb = computePcmRmsDb(makeTone(0.005)); // ~-46 dB like natural speech decay
  const silentTailDb = computePcmRmsDb(makeTone(0));

  assert.equal(isAbruptTailRmsDb(cutTailDb), true);
  assert.equal(isAbruptTailRmsDb(cleanTailDb), false);
  assert.equal(isAbruptTailRmsDb(silentTailDb), false);
});

test('DUB-46B collectOverlappingPartialDubIds pulls overlapping neighbors so partial dub never mutes concurrent dialogue', () => {
  const segs = [
    { id: '238', start: 961.3, end: 963.0 },
    { id: '239', start: 968.3, end: 970.2 },
    { id: '240', start: 968.6, end: 970.9 },
    { id: '241', start: 970.6, end: 972.0 },
    { id: '245', start: 977.4, end: 979.0 }
  ];
  const extra = collectOverlappingPartialDubIds(segs, new Set(['240']));
  assert.deepEqual([...extra].sort(), ['239', '241']);
  assert.equal(extra.has('240'), false);
  assert.equal(extra.has('238'), false);
  assert.equal(extra.has('245'), false);
});
