import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AudioMixService, computeGroupInputFingerprint, planSmartPartialRebuild, type AudioMixDeps
} from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import type { SynthesizeDubRequest } from '../modules/dubbing/dubbing.types';
import {
  deriveSceneEmotionFlow,
  isHighIntensityEmotion,
  resolveVoiceIdentityKey
} from '../modules/dubbing/scene-emotion.service';
import { shouldPinIdentityReference, TtsReferenceService } from '../modules/dubbing/tts-reference.service';
import { PersistentCamVoiceWorker } from '../modules/dubbing/voice-consistency.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub58-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DUB-58 escalates repeated hospital concern in scene order and resets after a scene gap', () => {
  const cues = [75, 76.4, 77.8, 86].map((start, i) => ({
    id: String(i), start, end: start + 1, speaker: 'Doctor', speakingStyle: 'Speak with concern'
  }));
  const flow = deriveSceneEmotionFlow([...cues].reverse());
  assert.deepEqual([...flow.values()].map(({ effectiveStyle, escalated }) => [effectiveStyle, escalated]), [
    ['Speak with concern', false],
    ['Speak with concern, growing more urgent', true],
    ['Speak with concern, urgent and tense', true],
    ['Speak with concern', false]
  ]);
});

test('DUB-58 gives generic delivery restrained continuity within two cues and six seconds', () => {
  const flow = deriveSceneEmotionFlow([
    { id: 'angry', start: 0, end: 1, speakingStyle: 'Speak angrily, shouting' },
    { id: 'generic', start: 2, end: 3, speakingStyle: 'Speak naturally' },
    { id: 'empty', start: 7, end: 8 },
    { id: 'too-far', start: 8, end: 9 },
    { id: 'next-scene', start: 16, end: 17, speakingStyle: 'Speak naturally' }
  ]);
  assert.deepEqual(flow.get('generic'), {
    effectiveStyle: 'Speak naturally, with restrained tension', sceneMood: 'anger', escalated: false, highEmotion: false
  });
  assert.equal(flow.get('empty')?.effectiveStyle, 'Speak naturally, with restrained tension');
  assert.equal(flow.get('too-far')?.effectiveStyle, '');
  assert.equal(flow.get('next-scene')?.effectiveStyle, 'Speak naturally');
});

test('DUB-58 preserves reflective inner thoughts next to shouted dialogue', () => {
  const flow = deriveSceneEmotionFlow([
    { id: 'outer', start: 0, end: 1, text: '[shouting] Get back!' },
    { id: 'inner', start: 1.2, end: 2.2, speakerReason: 'yetişkin iç ses', speakingStyle: 'Speak naturally' },
    { id: 'outer-2', start: 2.4, end: 3.4, speakingStyle: 'Scream in panic' }
  ]);
  assert.equal(flow.get('outer')?.highEmotion, true);
  assert.deepEqual(flow.get('inner'), {
    effectiveStyle: 'Calm, reflective inner monologue', sceneMood: 'reflective', escalated: false, highEmotion: false
  });
});

test('DUB-58 resolves spoken child and adult inner identities separately', () => {
  assert.equal(resolveVoiceIdentityKey(' Child Rudeus '), 'child rudeus');
  assert.equal(resolveVoiceIdentityKey('Adult Rudeus'), 'adult rudeus');
  assert.equal(resolveVoiceIdentityKey('Child Rudeus', { speakerReason: 'Yetişkin iç ses' }), 'adult rudeus');
  assert.equal(resolveVoiceIdentityKey('Rudeus', { speakingStyle: 'Inner monologue (adult)' }), 'adult rudeus');
  assert.equal(resolveVoiceIdentityKey('Rudeus', { speakingStyle: 'Adult inner voice' }), 'adult rudeus');
  assert.equal(resolveVoiceIdentityKey('Rudeus', { isInnerMonologue: true }), 'rudeus::inner');
});

test('DUB-58 detects intense delivery instructions and inline tags in per-line mode', () => {
  assert.equal(isHighIntensityEmotion('Öfkeyle bağırarak konuş'), true);
  assert.equal(isHighIntensityEmotion(undefined, '[crying] Beni bekle.'), true);
  assert.equal(isHighIntensityEmotion('Speak naturally', 'She was crying earlier.'), false);
  assert.equal(shouldPinIdentityReference('Speak angrily', undefined, { ttsRefMode: 'fixed' }), false);
  assert.equal(shouldPinIdentityReference('Speak angrily', undefined, { ttsRefMode: 'per-line' }), true);
});

test('DUB-58 pins identity ahead of a qualifying own-line reference and forces instructions with one slot', async (t) => {
  const dir = tempDir(t);
  const identity = path.join(dir, 'identity.wav');
  const own = path.join(dir, 'own.wav');
  const otherIdentity = path.join(dir, 'other-identity.wav');
  for (const fixture of [identity, own, otherIdentity]) fs.writeFileSync(fixture, 'reference fixture');
  const service = new TtsReferenceService({
    getProjectSubDir: () => dir, probeAudioDuration: async () => 3
  });
  const prepareOwn = t.mock.fn(async () => ({
    path: own, text: 'Original dialogue', hash: 'own'
  }));
  service['prepareSegmentReference'] = prepareOwn;
  const request = {
    projectId: 'fixture',
    timeline: [{ id: 'line', start: 0, end: 3, translatedText: 'Beni bekle!', voice: 'nova' }],
    group: { segmentIds: ['line'], start: 0, end: 3 },
    speakerKey: 'child rudeus',
    fixedRefs: [identity, otherIdentity],
    speakingStyle: 'Speak angrily, shouting',
    settings: {
      ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: 'per-line' as const,
      sendRefTranscriptText: true, sendInstructionsWithRef: false, autoForceInstructionsShortRef: false
    }
  };
  const multiple = await service.resolveSegmentReferences({ ...request, maxRefs: 2 });
  assert.deepEqual(multiple.refs, [identity, { path: own, text: 'Original dialogue' }]);
  assert.equal(multiple.fellBackFromPerLine, false);

  const single = await service.resolveSegmentReferences({ ...request, maxRefs: 1 });
  assert.deepEqual(single.refs, [identity]);
  assert.equal(single.autoForceInstructions, true);
  assert.equal(prepareOwn.mock.callCount(), 1);
  assert.equal((await service.resolveSegmentReferences({
    ...request, maxRefs: 1, forceInstructions: false
  })).autoForceInstructions, false);
});

test('DUB-58 keeps escalation and inner identities across utterance grouping', () => {
  const cues = ['a', 'b', 'c', 'inner'].map((id, i) => ({
    id, start: i * 1.2, end: i * 1.2 + 1, speaker: 'Child Rudeus', voice: 'nova',
    translatedText: 'Is everything all right?',
    speakingStyle: id === 'inner' ? 'Calm inner monologue (adult)' : 'Speak with concern'
  }));
  const scene = deriveSceneEmotionFlow(cues);
  const groups = AudioMixService.prototype['buildWaveformAwareUtteranceGroups'](cues, [], 5, 0.1, cues, scene);
  assert.deepEqual(groups.map(({ segmentIds }) => segmentIds), [['a'], ['b'], ['c'], ['inner']]);
});

test('DUB-58 context changes select the edited line and its affected neighboring delivery', () => {
  const original = ['edited', 'neighbor', 'distant'].map((id, i) => ({
    id, start: i * 4, end: i * 4 + 1, voice: 'nova', translatedText: 'Do you see it?'
  }));
  const currentSegments = [{ ...original[0], speakingStyle: 'Whisper' }, ...original.slice(1)];
  const flow = deriveSceneEmotionFlow(currentSegments);
  const previousGroups = original.map((seg) => ({
    groupId: seg.id, segmentIds: [seg.id], playStart: seg.start, playEnd: seg.end,
    inputFingerprint: computeGroupInputFingerprint([seg], 'reference')
  }));
  const currentFingerprintsByGroupId = Object.fromEntries(currentSegments.map((seg) => [
    seg.id, computeGroupInputFingerprint([seg], 'reference', flow.get(seg.id)?.effectiveStyle)
  ]));
  const plan = planSmartPartialRebuild({ previousGroups, currentSegments, currentFingerprintsByGroupId });
  assert.deepEqual(plan.affectedSegmentIds, ['edited', 'neighbor']);
});

for (const mode of ['full', 'partial'] as const) {
  test('DUB-58 ' + mode + ' synthesis persists voice drift for DUB-57 targeted regeneration', async (t) => {
    const dir = tempDir(t);
    const studio = {
      ...DEFAULT_STUDIO_SETTINGS,
      dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, voiceConsistencyCheck: true, asrVerification: 'off' as const, audioJudgeMode: 'off' as const }
    };
    t.mock.method(ConfigService, 'getStudioSettings', () => studio);
    const clipsByPath = new Map<string, string>();
    const embeddingsRequested: string[] = [];
    t.mock.method(PersistentCamVoiceWorker.prototype, 'embedFile', async (filePath: string) => {
      const text = clipsByPath.get(filePath)!;
      embeddingsRequested.push(text);
      const embedding = text === 'This is the child speaking.' ? [1, 0]
        : text === 'I am nearly certain.' ? [0.4, Math.sqrt(0.84)] : [0, 1];
      return { embedding, pitchHz: 150 };
    });
    const calls: Array<{ text: string; style: string }> = [];
    const ctx = {
      getProjectSubDir: () => dir,
      getSharedTtsCacheDir: () => dir,
      getSpeakerModelsDir: () => dir,
      beginJob: () => new AbortController(),
      endJob: () => {},
      waitIfPaused: async () => {},
      emitProgress: () => {},
      runWithRateLimitRetry: async (synthesize: () => Promise<unknown>) => synthesize(),
      probeAudioDuration: async () => 1.8,
      gptService: {
        setActiveUsageContext: () => {},
        getActiveTtsSignature: () => ({ isFreeModel: false, isOpenRouter: true, cacheSalt: 'fixture' }),
        getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: false }),
        synthesizeSpeech: async (text: string, _voice: string, file: string, _signal: AbortSignal, style: string) => {
          clipsByPath.set(file, text);
          calls.push({ text, style });
          fs.writeFileSync(file, Buffer.alloc(1024));
          return { fallbackUsed: false };
        }
      }
    } as unknown as DubbingContext;
    const referenceRequests: Array<Parameters<TtsReferenceService['resolveSegmentReferences']>[0]> = [];
    const deps = {
      findCachedUvrVocalPath: () => null,
      resolveSegmentReferences: async (request: Parameters<TtsReferenceService['resolveSegmentReferences']>[0]) => {
        referenceRequests.push(request);
        return { refs: [], refHash: request.speakerKey };
      }
    } as unknown as AudioMixDeps;
    const service = new AudioMixService(ctx, deps);
    service['prepareMixClips'] = async (clips) => clips.map((clip) => ({ ...clip, durationSec: 1 }));
    service['mixSegmentsIntoTrack'] = async (_clips, file) => fs.writeFileSync(file, Buffer.alloc(2048));
    const req: SynthesizeDubRequest = {
      projectId: 'fixture', duration: 21,
      segments: [
        { id: 'child', start: 0, end: 1.8, speaker: 'Child Rudeus', voice: 'nova', translatedText: 'This is the child speaking.' },
        {
          id: 'adult', start: 3, end: 4.8, speaker: 'Child Rudeus', speakerReason: 'Adult inner monologue',
          voice: 'nova', translatedText: 'What should I do now?'
        },
        {
          id: 'drift', start: 6, end: 7.8, speaker: 'Child Rudeus', voice: 'nova',
          translatedText: 'Come back here when you can.', speakingStyle: 'Speak calmly'
        },
        { id: 'angry', start: 9, end: 10.8, speaker: 'Child Rudeus', voice: 'nova',
          translatedText: 'Get back here right now!', speakingStyle: 'Speak angrily, shouting' },
        { id: 'short', start: 12, end: 13.2, speaker: 'Child Rudeus', voice: 'nova', translatedText: 'I will be back soon.' },
        { id: 'generic', start: 15, end: 16.8, speaker: 'Unknown Male', voice: 'echo', translatedText: 'Please clear the area.' },
        { id: 'moderate', start: 18, end: 19.8, speaker: 'Child Rudeus', voice: 'nova', translatedText: 'I am nearly certain.' }
      ]
    };
    const result = mode === 'full' ? await service.synthesizeDub(req)
      : await service.synthesizePartialDub({ ...req, targetSegmentIds: req.segments.map(({ id }) => id) });
    assert.deepEqual(calls.filter(({ text }) => text === req.segments[2].translatedText).map(({ style }) => style), [
      'Speak calmly', 'Speak calmly'
    ]);
    for (const id of ['angry', 'short', 'generic', 'moderate']) {
      const seg = req.segments.find((line) => line.id === id)!;
      assert.equal(calls.filter(({ text }) => text === seg.translatedText).length, 1, id);
      assert.equal(result.fitBySegmentId?.[id].needsReview, undefined, id);
      assert.equal(embeddingsRequested.includes(seg.translatedText), id === 'moderate', id);
    }
    assert.ok(referenceRequests.some(({ speakerKey, isolateOwnLine }) => speakerKey === 'unknown male' && isolateOwnLine));
    assert.ok(calls.some(({ style }) => style === 'Calm, reflective inner monologue'));
    assert.ok(referenceRequests.some(({ speakerKey, speakingStyle }) =>
      speakerKey === 'adult rudeus' && speakingStyle === 'Calm, reflective inner monologue'
    ));
    assert.equal(result.fitBySegmentId?.child.needsReview, undefined);
    assert.equal(result.fitBySegmentId?.adult.needsReview, undefined);
    assert.equal(result.fitBySegmentId?.drift.needsReview, true);
    assert.equal(result.fitBySegmentId?.drift.reviewReason, 'voice-identity-drift');

    const previousGroups = service['readMixManifest'](dir, result.dubTrackPath);
    const drift = previousGroups.find(({ groupId }) => groupId === 'drift');
    assert.equal(drift?.needsReview, true);
    assert.equal(drift?.reviewReason, 'voice-identity-drift');
    assert.equal(drift?.trace?.acceptReason, 'fallback_anomalous');
    assert.equal(drift?.trace?.retryCount, 1);
    const plan = planSmartPartialRebuild({
      previousGroups, currentSegments: req.segments, currentFingerprintsByGroupId: {}
    });
    assert.deepEqual(plan.affectedSegmentIds, ['drift']);
    assert.deepEqual(plan.reasonBySegmentId, { drift: 'voice-identity-drift' });
  });
}
