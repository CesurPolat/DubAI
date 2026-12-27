import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUvrCacheKey, planSpeechTailTrimming } from '../modules/dubbing/uvr-vocal.service';
import { ConfigService } from '../services/config.service';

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
  assert.deepEqual(planSpeechTailTrimming([segment], [{ end: 1.32 }]), []);
  assert.equal(planSpeechTailTrimming([segment], [{ end: 1.33 }]).length, 1);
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
  assert.notEqual(post, buildUvrCacheKey({ ...params, tailRecoveryMode: 'post_uvr', sourceLang: 'ja' }));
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
