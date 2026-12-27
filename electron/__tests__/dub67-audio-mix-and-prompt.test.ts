import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { TtsReferenceEntry } from '../modules/ai/ai.types';
import { AudioMixService } from '../modules/dubbing/audio-mix.service';
import { TtsReferenceService } from '../modules/dubbing/tts-reference.service';
import { evaluateAsrDubbingClip } from '../modules/dubbing/stt.service';
import { deriveSceneEmotionFlow } from '../modules/dubbing/scene-emotion.service';
import { DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const mix = new AudioMixService({} as never, {} as never);
const shortCue = { id: '23', start: 0, end: 1, speaker: 'Unknown Male', voice: 'echo', translatedText: 'Bekle!' };
const followup = { ...shortCue, id: '24', start: 1.15, end: 3, translatedText: 'Önce telsizi dinle.' };

function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub67-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('isolated line references bypass fixed and continuity pools, including shared opening tokens', async (t) => {
  const dir = tempDir(t);
  const own = path.join(dir, 'own.wav');
  const dub = path.join(dir, 'previous.wav');
  fs.writeFileSync(own, 'fixture');
  fs.writeFileSync(dub, 'fixture');
  const service = new TtsReferenceService({ getProjectSubDir: () => dir, probeAudioDuration: async () => 1 });
  let available = true;
  service['prepareSegmentReference'] = async () => available ? { path: own, text: '', hash: 'own' } : undefined;
  for (const ttsRefMode of ['fixed', 'continuity-3ref'] as const) {
    const request = {
      projectId: 'fixture', group: { segmentIds: ['23'], start: 0, end: 1 }, speakerKey: 'unknown male',
      timeline: [{ ...shortCue, originalText: 'Bekle there' }], fixedRefs: ['pooled.wav'],
      previousDub: { path: dub, text: '', hash: 'previous' }, maxRefs: 3,
      settings: { ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode }, isolateOwnLine: true
    };
    available = true;
    const isolated = await service.resolveSegmentReferences(request);
    assert.deepEqual(isolated.refs, [{ path: own }]);
    assert.notEqual(isolated.refHash, (await service.resolveSegmentReferences({ ...request, isolateOwnLine: false })).refHash);
    available = false;
    assert.deepEqual((await service.resolveSegmentReferences(request)).refs, []);
  }
});

test('tight punctuation merges generic cues only within a shared cluster and existing group bounds', () => {
  const group = (...lines: Parameters<AudioMixService['buildWaveformAwareUtteranceGroups']>[0]) =>
    mix['buildWaveformAwareUtteranceGroups'](lines, [], 10, 0.1).map(({ segmentIds }) => segmentIds);
  for (const speaker of ['Unknown Male', 'Unknown Female', 'Erkek 1', 'Kadın 1', 'Karakter 2', 'Konuşmacı 1', 'OP', 'ED']) {
    const first = { ...shortCue, speaker, clusterId: 'SPK_1' };
    const next = { ...followup, speaker, voiceCluster: 'SPK_1' };
    assert.deepEqual(group(first, next), [['23', '24']], speaker);
    assert.deepEqual(group(first, { ...next, voiceCluster: 'SPK_2' }), [['23'], ['24']], speaker);
    assert.deepEqual(group(first, { ...next, voiceCluster: undefined }), [['23'], ['24']], speaker);
    assert.deepEqual(group(first, { ...next, start: 1.151 }), [['23'], ['24']], speaker);
  }
  const fast = { ...shortCue, end: 1.6, clusterId: 'SPK_1', translatedText: 'Bana söylediğin her şeyi gayet iyi duydum.' };
  const next = { ...followup, start: 1.7, clusterId: 'SPK_1' };
  assert.deepEqual(group(fast, next), [['23', '24']]);
  assert.deepEqual(group(fast, { ...next, end: 6.6 }), [['23'], ['24']]);
  assert.deepEqual(group(fast, { ...next, translatedText: 'a'.repeat(280) }), [['23'], ['24']]);
  assert.deepEqual(group(fast, { ...next, translatedText: '[ORİJİNAL]' }), [['23']]);
});

test('tight cues can share one TTS group across similar urgent speaking styles', () => {
  const cues = [
    { ...shortCue, start: 73.41, end: 74.29, clusterId: 'SPK_1', translatedText: 'Tansiyon düşüyor!',
      speakingStyle: 'Speak urgently, concerned' },
    { ...followup, start: 74.29, end: 75.29, clusterId: 'SPK_1', translatedText: 'Kan hazırlayın!',
      speakingStyle: 'Speak urgently, giving an order' }
  ];
  const scene = deriveSceneEmotionFlow(cues.map((cue) => ({ ...cue, text: cue.translatedText })));
  assert.deepEqual(mix['buildWaveformAwareUtteranceGroups'](cues, [], 80, 0.1, cues, scene)
    .map(({ segmentIds }) => segmentIds), [['23', '24']]);

  const opening = [
    { ...shortCue, id: '1', start: 12.62, end: 13.87, speaker: 'Emergency Responder', clusterId: 'SPK_1',
      translatedText: 'İyi misin?', speakingStyle: 'sharp, alarmed' },
    { ...followup, id: '2', start: 13.87, end: 15.95, speaker: 'Emergency Responder', clusterId: 'SPK_1',
      translatedText: 'Beni duyuyor musun?', speakingStyle: 'breathy, concerned, measured' }
  ];
  const openingScene = deriveSceneEmotionFlow(opening.map((cue) => ({ ...cue, text: cue.translatedText })));
  assert.deepEqual(mix['buildWaveformAwareUtteranceGroups'](opening, [], 30, 0.1, opening, openingScene)
    .map(({ segmentIds }) => segmentIds), [['1', '2']]);
});

for (const keepLeaking of [false, true]) {
  test(`language leak retries a clean singleton${keepLeaking ? ' and keeps an identity reference when exhausted' : ' and stops when clean'}`, async (t) => {
    const cacheFile = path.join(tempDir(t), 'cache.mp3');
    const service = new AudioMixService({ probeAudioDuration: async () => 0.3 } as never, {} as never);
    const attempts: TtsReferenceEntry[][] = [];
    const cleanText = 'Lütfen telsizden yeni talimatı bekleyin.';
    const verify = t.mock.fn(async () => {
      const leaks = keepLeaking || attempts.length === 1;
      return evaluateAsrDubbingClip({
        expectedText: cleanText, asrText: leaks ? 'Stand by for backup' : cleanText,
        targetLang: 'tr', detectedLanguage: leaks ? 'en' : 'tr', languageProbability: 0.98
      });
    });
    const result = await service['synthesizeTtsClip'](cacheFile, new Set(), true, {
      cleanText, signal: new AbortController().signal, supportsSpeed: false, retryCount: 0,
      refs: ['fixed.wav', 'continuity.wav'], fixedRefs: ['fixed.wav', 'alternate.wav'], refHash: 'original',
      refMode: 'continuity-3ref', asrCheck: { verifier: { verify } as never, mode: 'smart', estimateTempo: () => 1 }
    }, async (_file, refs) => {
      attempts.push(refs);
      return {
        fallbackUsed: false,
        wordTimings: attempts.length === 1 ? undefined : cleanText.split(' ')
          .map((word, index) => ({ word, start: index * 0.05, end: (index + 1) * 0.05 }))
      };
    });
    assert.deepEqual(attempts, [['fixed.wav', 'continuity.wav'], ['fixed.wav'], ...(keepLeaking ? [['alternate.wav']] : [])]);
    assert.equal(verify.mock.callCount(), attempts.length);
    assert.equal(result.trace?.refMode, keepLeaking ? 'continuity-3ref' : 'alternate-single');
    assert.equal(result.trace?.retryCount, attempts.length - 1);
    assert.equal(result.trace?.acceptReason, keepLeaking ? 'fallback_anomalous' : 'retry_clean');
    assert.equal(result.trace?.asrReason, keepLeaking ? 'foreign-language-leak' : undefined);
    assert.equal(fs.existsSync(cacheFile), false);
  });
}

test('a timed tail is preserved within the combined 1.28x cap or marked for review', () => {
  const groups = [
    { segmentIds: ['23'], start: 0, end: 0.7, speaker: 'Eris', text: 'Beni bekle.', speakingStyle: '' },
    { segmentIds: ['24'], start: 1.07, end: 2, speaker: 'Paul', text: 'Geliyorum.', speakingStyle: '' }
  ];
  const words = [{ word: 'Beni', start: 0.05, end: 0.4 }, { word: 'bekle', start: 0.95, end: 1.15 }];
  const schedule = (speed: number, timings = words) => mix['createClipScheduler'](groups, [], 3, 0.1, DEFAULT_STUDIO_SETTINGS)
    .schedule(0, 'fixture.mp3', 1.8, timings, speed);
  const rescued = schedule(1.08);
  assert.ok(rescued.tempo > 1 && rescued.tempo * 1.08 <= 1.28);
  assert.equal(rescued.maxDurationSec, 1);
  assert.equal(rescued.fit.tailWordRetentionRatio, 1);
  assert.deepEqual(rescued.fit.wordTimings?.map(({ word }) => word), ['Beni', 'bekle']);
  assert.notEqual(rescued.fit.status, 'clipped');

  const missed = schedule(1.24, [words[0], { ...words[1], start: 1.05, end: 1.45 }]);
  assert.equal(missed.fit.status, 'clipped');
  const reviewed = mix['attachDubClipMetadata'](missed, 'fixture', ['23'], {} as never);
  assert.equal(reviewed.fit.needsReview, true);
  assert.equal(reviewed.fit.reviewReason, 'low-tail-word-retention');
});
