import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AudioMixService } from '../modules/dubbing/audio-mix.service';
import { VoiceConsistencyTracker } from '../modules/dubbing/voice-consistency.service';

const neutral = { embedding: [1, 0], pitchHz: 125 };
const drift = { embedding: [0, 1], pitchHz: 265 };

test('DUB-80 concurrent groups share one locked golden anchor per voice identity', async (t) => {
  const tracker = new VoiceConsistencyTracker();
  const load = t.mock.fn(async () => neutral);
  await Promise.all([tracker.seedAnchorFromGoldenRef('adult', load), tracker.seedAnchorFromGoldenRef('adult', load)]);
  tracker.recordCleanSample('adult', { embedding: [0.8, 0.6], pitchHz: 160 });
  tracker.recordCleanSample('child', drift);
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(tracker.getAnchor('adult')?.embedding, neutral.embedding);
  assert.equal(tracker.evaluate('adult', drift).consistent, false);
  assert.equal(tracker.evaluate('child', drift).consistent, true);
});

test('DUB-80 unavailable or invalid neutral samples preserve clean-clip fallback', async () => {
  for (const load of [async () => null, async () => { throw new Error('unavailable'); },
    async () => ({ embedding: [0, 0], pitchHz: 0 }), async () => ({ embedding: [NaN, 0], pitchHz: 0 })]) {
    const tracker = new VoiceConsistencyTracker();
    await tracker.seedAnchorFromGoldenRef('paul', load);
    assert.equal(tracker.getAnchor('paul'), undefined);
    tracker.recordCleanSample('paul', neutral);
    assert.equal(tracker.getAnchor('paul')?.samples, 1);
  }
});

test('DUB-80 first synthesized clip is checked against the matching neutral bank entry and retried on drift', async () => {
  const tracker = new VoiceConsistencyTracker();
  const service = new AudioMixService({ probeAudioDuration: async () => 1.8 } as never, {
    getSpeakerReferenceBank: (key: string) => key === 'paul' ? [
      { path: 'stale.wav', bucket: 'neutral' },
      { path: 'angry.wav', bucket: 'intense' },
      { path: 'gold.wav', bucket: 'neutral' }
    ] : []
  } as never);
  const paths: string[] = [];
  const worker = { embedFile: async (path: string) => {
    paths.push(path);
    return path === 'gold.wav' || paths.length === 3 ? neutral : drift;
  } };
  const clip = await service['synthesizeTtsClip'](join(tmpdir(), 'dub80.mp3'), new Set(), false, {
    cleanText: 'Beni duyabiliyor musun?', signal: new AbortController().signal, supportsSpeed: false,
    retryCount: 0, refs: ['angry.wav'], fixedRefs: ['angry.wav', 'gold.wav'], refHash: 'test', refMode: 'fixed',
    voiceConsistency: { speakerKey: 'paul', worker: worker as never, tracker }
  }, async () => ({ fallbackUsed: false }));
  assert.equal(paths[0], 'gold.wav');
  assert.equal(paths.length, 3);
  assert.equal(clip.trace?.acceptReason, 'retry_clean');
  assert.equal(clip.trace?.camCosine, 1);
});
