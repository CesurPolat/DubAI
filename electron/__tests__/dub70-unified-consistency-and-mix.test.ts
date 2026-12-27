import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AudioMixService,
  mergeKeepOriginalSegments,
  shouldTreatOverlapAsSameSpeaker
} from '../modules/dubbing/audio-mix.service';
import { finalizeEpisodeSpeakers } from '../modules/dubbing/diarization.service';
import { evaluateAsrDubbingClip } from '../modules/dubbing/stt.service';
import type { TtsReferenceEntry } from '../modules/ai/ai.types';
import { DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { VoiceConsistencyTracker } from '../modules/dubbing/voice-consistency.service';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub70-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DUB-70 recognizes multi-word Turkish and English extra roles as generic speakers', () => {
  const genericPairs = [
    ['Sağlık Görevlisi', 'Sağlık Görevlisi'],
    ['Haber Spikeri', 'Haber Spikeri'],
    ['Kurtarma Görevlisi', 'Kurtarma Görevlisi'],
    ['Telsiz Görevlisi', 'Telsiz Görevlisi'],
    ['Polis Memuru', 'Polis Memuru'],
    ['News Anchor', 'News Anchor']
  ];
  for (const [a, b] of genericPairs) {
    assert.equal(
      shouldTreatOverlapAsSameSpeaker(
        { speaker: a, clusterId: 'SPK_1', start: 0, end: 2 },
        { speaker: b, clusterId: 'SPK_2', start: 0.5, end: 2.5 },
        1.5
      ),
      false,
      `${a} should be treated as generic role`
    );
  }
  assert.equal(
    shouldTreatOverlapAsSameSpeaker(
      { speaker: 'Rudeus Greyrat', clusterId: 'SPK_1', start: 0, end: 2 },
      { speaker: 'Rudeus Greyrat', clusterId: 'SPK_2', start: 0.5, end: 2.5 },
      1.5
    ),
    true
  );
});

test('DUB-70 subtracts dubbed speech windows from overlapping [ORİJİNAL] ranges (#35/#36 case)', () => {
  const ranges = mergeKeepOriginalSegments([
    { id: '35', start: 108.41, end: 113.54, translatedText: '[ORİJİNAL]', volume: 1 },
    { id: '36', start: 109.20, end: 113.54, translatedText: 'Hey, bu adam da kim?', volume: 1 }
  ], 120);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].clipStart, 108.41);
  assert.equal(ranges[0].clipEnd, 109.20);

  const fullyCovered = mergeKeepOriginalSegments([
    { id: '1', start: 10, end: 12, translatedText: '[ORİJİNAL]', volume: 1 },
    { id: '2', start: 10, end: 12, translatedText: 'Merhaba.', volume: 1 }
  ], 20);
  assert.equal(fullyCovered.length, 0);
});

test('DUB-70 finalizeEpisodeSpeakers eliminates 3-way split on dual-voice characters using pitch and hints', () => {
  const lines = [
    { id: '1', speaker: 'Adult Rudeus Greyrat', voice: 'echo', speakingStyle: 'Adult inner monologue', speakerReason: 'iç ses' },
    { id: '2', speaker: 'Adult Rudeus Greyrat', voice: 'echo', speakingStyle: 'Adult inner monologue', speakerReason: 'iç ses' },
    { id: '3', speaker: 'Child Rudeus Greyrat', voice: 'verse', speakingStyle: 'Child speaking', speakerReason: 'çocuk sesi' },
    { id: '4', speaker: 'Child Rudeus Greyrat', voice: 'verse', speakingStyle: 'Child speaking', speakerReason: 'çocuk sesi' },
    { id: '5', speaker: 'Rudeus Greyrat', voice: 'ash', speakingStyle: 'Bright exclamation', speakerReason: 'Rudeus konuşuyor' },
    { id: '6', speaker: 'Rudeus Greyrat', voice: 'ash', speakingStyle: 'Calm inner monologue', speakerReason: 'iç ses' }
  ];
  const meta = new Map([
    ['1', { pitchHz: 115 }],
    ['2', { pitchHz: 120 }],
    ['3', { pitchHz: 250 }],
    ['4', { pitchHz: 260 }],
    ['5', { pitchHz: 245 }],
    ['6', { pitchHz: 118 }]
  ]);
  const finalized = finalizeEpisodeSpeakers(lines, [{ name: 'Rudeus Greyrat' }], meta, true);
  const speakers = new Set(finalized.map((line) => line.speaker));
  assert.deepEqual([...speakers].sort(), ['Adult Rudeus Greyrat', 'Child Rudeus Greyrat']);
  assert.equal(finalized[4].speaker, 'Child Rudeus Greyrat');
  assert.equal(finalized[4].voice, 'verse');
  assert.equal(finalized[5].speaker, 'Adult Rudeus Greyrat');
  assert.equal(finalized[5].voice, 'echo');
});

test('DUB-70 runs CAM++ voice consistency check even during language-leak fallback retries', async (t) => {
  const cacheFile = path.join(tempDir(t), 'cache.mp3');
  const service = new AudioMixService({ probeAudioDuration: async () => 1.8 } as never, {} as never);
  const tracker = new VoiceConsistencyTracker();
  tracker.recordCleanSample('roxy', { embedding: [1, 0, 0, 0], pitchHz: 250, durationSec: 2.0 });

  const attempts: TtsReferenceEntry[][] = [];
  const cleanText = 'Önce büyü sözleriyle göstereyim.';
  const verify = t.mock.fn(async () => {
    const leaks = attempts.length <= 2;
    return evaluateAsrDubbingClip({
      expectedText: cleanText,
      asrText: leaks ? 'Mazu wa eishou de' : cleanText,
      targetLang: 'tr',
      detectedLanguage: leaks ? 'ja' : 'tr',
      languageProbability: 0.99
    });
  });

  const worker = {
    embedFile: async () =>
      attempts.length === 3
        // Simulated male whisper produced by reference-free fallback
        ? { embedding: [0, 1, 0, 0], pitchHz: 105, durationSec: 1.8 }
        : { embedding: [0.95, 0.31, 0, 0], pitchHz: 245, durationSec: 1.8 }
  };

  const result = await service['synthesizeTtsClip'](cacheFile, new Set(), true, {
    cleanText,
    signal: new AbortController().signal,
    supportsSpeed: false,
    retryCount: 0,
    refs: ['ref1.wav', 'ref2.wav'],
    fixedRefs: ['ref1.wav', 'ref2.wav', 'ref3.wav'],
    refHash: 'original',
    refMode: 'continuity-3ref',
    asrCheck: { verifier: { verify } as never, mode: 'all', estimateTempo: () => 1 },
    voiceConsistency: { speakerKey: 'roxy', worker: worker as never, tracker }
  }, async (_file, refs) => {
    attempts.push(refs);
    return { fallbackUsed: false };
  });

  // Tried ref1+ref2 -> unused fixed ref3 -> reference-free []
  assert.deepEqual(attempts, [['ref1.wav', 'ref2.wav'], ['ref3.wav'], []]);
  // Male whisper on reference-free attempt must NOT be accepted as retry_clean
  assert.equal(result.trace?.voiceIdentityDrift, true);
  assert.equal(result.trace?.acceptReason, 'fallback_anomalous');
});

test('DUB-70 prevents 8s narration from being crushed to 1.2s when next line overlaps heavily (#194 case)', () => {
  const mix = new AudioMixService({} as never, {} as never);
  const groups = [
    {
      segmentIds: ['194'], start: 681.79, end: 689.74, speaker: 'Adult Rudeus Greyrat',
      text: 'Böylece Perugius, on iki yoldaşını Şeytan Laplace\'a götürdü.', speakingStyle: ''
    },
    {
      segmentIds: ['195'], start: 683.04, end: 689.74, speaker: 'Adult Rudeus Greyrat',
      text: 'Büyü sözü söylemek, gözlerini kapatıp odaklanmaktan daha hızlı olur.', speakingStyle: ''
    }
  ];
  const scheduler = mix['createClipScheduler'](groups, [], 700, 0.1, DEFAULT_STUDIO_SETTINGS);
  const clip194 = scheduler.schedule(0, 'clip194.mp3', 3.7, undefined, 1.0);
  assert.equal(clip194.maxDurationSec, undefined);
  assert.notEqual(clip194.fit.status, 'clipped');
});
