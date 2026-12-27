import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUvrCacheKey, planSpeechTailTrimming } from '../modules/dubbing/uvr-vocal.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const segment = { id: 'a', start: 1, end: 3 };
const words = [{ end: 0.8 }, { end: 1.6 }, { end: 2.1 }, { end: 3.2 }];

test('trims a speech tail after the last word and its padding', () => {
  assert.deepEqual(planSpeechTailTrimming([segment], words), [
    { id: 'a', start: 1, end: 2.22, tailStart: 2.22, tailEnd: 3 }
  ]);
});

test('leaves a tail shorter than 0.35 seconds in place', () => {
  assert.deepEqual(planSpeechTailTrimming([segment], [{ end: 2.55 }]), []);
  assert.equal(planSpeechTailTrimming([segment], [{ end: 2.53 }]).length, 1);
});

test('keeps the speech window at or above the 0.45 second safety minimum', () => {
  const shortSegment = { id: 'short', start: 1, end: 1.81 };
  assert.deepEqual(planSpeechTailTrimming([shortSegment], [{ end: 1.32 }]), []);
  assert.equal(planSpeechTailTrimming([shortSegment], [{ end: 1.33 }]).length, 1);
});

test('rejects excessive tail trimming (>45% ratio, >2.0s cap, or below text minSafeDuration)', () => {
  // #262 regression: 4.95s segment with early word at 0.36s must never collapse to 0.48s
  const longSeg = { id: '262', start: 10, end: 14.95, originalText: 'This is a full spoken sentence that takes several seconds.' };
  assert.deepEqual(planSpeechTailTrimming([longSeg], [{ end: 10.36 }]), []);
  // >2.0s tail cap on a 6s segment (2.5s tail = 41.7% ratio, still exceeds 2.0s cap)
  const sixSec = { id: 'six', start: 0, end: 6 };
  assert.deepEqual(planSpeechTailTrimming([sixSec], [{ end: 3.38 }]), []);
  // Text-based minSafeDuration guard via uvrSettings
  const uvrSettings = DEFAULT_STUDIO_SETTINGS.uvr;
  const denseText = {
    id: 'dense',
    start: 0,
    end: 3,
    originalText: 'A dense line with plenty of words that requires at least two point five seconds.'
  };
  assert.deepEqual(planSpeechTailTrimming([denseText], [{ end: 2.0 }], { uvrSettings }), []);
});

test('clips a recovered tail at the next line without treating its first word as the previous line', () => {
  const next = { id: 'b', start: 2.7, end: 3.8 };
  assert.deepEqual(planSpeechTailTrimming([next, segment], [{ end: 2.1 }, { start: 2.75, end: 3 }]), [
    { id: 'a', start: 1, end: 2.22, tailStart: 2.22, tailEnd: 2.7 }
  ]);
});

test('skips a tail covered by an earlier overlapping subtitle', () => {
  const previous = { id: 'b', start: 0.5, end: 2.7 };
  assert.deepEqual(planSpeechTailTrimming([segment, previous], [{ end: 2.1 }]), []);
});

test('keeps a subtitle without recognized words', () => {
  assert.deepEqual(planSpeechTailTrimming([segment], []), []);
  assert.deepEqual(planSpeechTailTrimming([segment], [{ end: 0.8 }, { end: 3.2 }]), []);
});

test('isolates recovery modes and keeps the legacy cache key in off mode', () => {
  const params = { sourceFilePath: 'episode.mkv', size: 100, mtimeMs: 1000, uvrModel: 'uvr.onnx' };
  const off = buildUvrCacheKey({ ...params, tailRecoveryMode: 'off' });
  const pre = buildUvrCacheKey({ ...params, tailRecoveryMode: 'pre_uvr' });
  const post = buildUvrCacheKey({ ...params, tailRecoveryMode: 'post_uvr' });
  assert.equal(off, buildUvrCacheKey(params));
  assert.equal(new Set([off, pre, post]).size, 3);
  assert.notEqual(post, buildUvrCacheKey({ ...params, tailRecoveryMode: 'post_uvr', sttModel: 'medium' }));
});

test('normalizes missing and invalid recovery modes and retains supported values', (t) => {
  let tailRecoveryMode: unknown;
  t.mock.method(ConfigService, 'get', () => ({ uvr: { tailRecoveryMode } }));
  for (const [mode, expected] of [
    [undefined, 'off'], [null, 'off'], ['invalid', 'off'],
    ['off', 'off'], ['pre_uvr', 'pre_uvr'], ['post_uvr', 'post_uvr']
  ]) {
    tailRecoveryMode = mode;
    assert.equal(ConfigService.getStudioSettings().uvr.tailRecoveryMode, expected);
  }
});
