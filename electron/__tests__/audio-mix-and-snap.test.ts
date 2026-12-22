import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectShortWordTtsAnomaly, getTtsTrimWindow } from '../modules/dubbing/audio-mix.service';
import { getMinSafeSnapDuration } from '../modules/dubbing/dubbing.types';
import { DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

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

test('vocal snap keeps a text-length floor when detection misses quiet or deep speech', () => {
  const settings = { ...DEFAULT_STUDIO_SETTINGS.uvr, snapMinSafeDurationSec: 0.5, snapMinCharsPerSec: 10 };
  const originalText = 'I will wait for you.';
  assert.equal(getMinSafeSnapDuration({ originalText, translatedText: 'Gel.' }, 3, settings), 2);
  assert.equal(getMinSafeSnapDuration({ originalText }, 1.25, settings), 1.25);
  assert.equal(getMinSafeSnapDuration({ translatedText: '[whispering softly] İyi.' }, 3, settings), 0.5);
});
