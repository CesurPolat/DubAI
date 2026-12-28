import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildEmbeddingSegments } from '../modules/dubbing/diarization.service';

test('DUB-80 excludes both sides of ep1 mixed dialogue before CAM++ voting and voiceprint fitting', () => {
  const windows = [
    [113, 340.66, 344.20], [114, 341.70, 344.20],
    [126, 383.16, 385.45], [127, 383.74, 386.58],
    [185, 659.20, 664.12], [186, 661.24, 664.12],
    [262, 947.54, 952.49], [263, 948.33, 950.08], [264, 951.91, 952.49]
  ];
  const mixed = windows.map(([id, start, end]) => ({ id: String(id), start, end, speaker: 'Same stale label' }));
  const short = { id: '101', start: 304.66, end: 305.16 };
  assert.deepEqual(buildEmbeddingSegments([short, ...mixed]), [short]);
});

test('DUB-80 accepts only the isolated stem for a partially separated pair', () => {
  const a = { id: 'a', start: 1, end: 3 };
  const b = { id: 'b', start: 2, end: 4 };
  const stem = { segmentId: 'b', clipPath: 'stem.wav', start: 1.15, end: 3.15 };
  assert.deepEqual(buildEmbeddingSegments([a, b], new Map([['b', stem]])), [
    { ...b, audioPath: stem.clipPath, audioStart: stem.start, audioEnd: stem.end }
  ]);
});

test('DUB-80 excludes metadata without blocking dialogue and keeps adjacent short pitch windows', () => {
  const dialogue = [{ id: 'a', start: 0, end: 0.2 }, { id: 'b', start: 0.2, end: 1.2 }];
  assert.deepEqual(buildEmbeddingSegments([
    { id: 'title', speaker: 'Title Card', start: 0, end: 2 },
    { id: 'music', translatedText: '[ORİJİNAL]', start: 0, end: 2 },
    ...dialogue
  ]), dialogue);
});
