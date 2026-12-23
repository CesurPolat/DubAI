import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blendNormalizedEmbedding,
  cosineSimilarity,
  evaluateVoiceConsistency,
  VoiceConsistencyTracker
} from '../modules/dubbing/voice-consistency.service';

function unitVec(x: number, y: number, z = 0): number[] {
  const norm = Math.sqrt(x * x + y * y + z * z) || 1;
  return [x / norm, y / norm, z / norm];
}

test('DUB-46A evaluateVoiceConsistency catches timbre drift and male-to-female gender flips (ep10 #176->#177)', () => {
  const tracker = new VoiceConsistencyTracker();
  const maleAnchor = { embedding: unitVec(1, 0, 0), pitchHz: 142 };
  tracker.recordCleanSample('hitogami', maleAnchor);

  // Consistent same-voice clip (high cosine ~0.95, similar pitch)
  const clean = tracker.evaluate('hitogami', { embedding: unitVec(0.95, 0.31, 0), pitchHz: 150 });
  assert.equal(clean.consistent, true);

  // Timbre/age drift below 0.43 cosine (like ep10 #319 -> #320 cosine 0.370)
  const drift = tracker.evaluate('hitogami', { embedding: unitVec(0.37, 0.93, 0), pitchHz: 165 });
  assert.equal(drift.consistent, false);
  assert.equal(drift.reason, 'low-cosine');

  // Gender flip: borderline cosine (~0.48) + huge pitch jump (+144 Hz like Hitogami 142 Hz -> 286 Hz)
  const genderFlip = tracker.evaluate('hitogami', { embedding: unitVec(0.48, 0.88, 0), pitchHz: 286 });
  assert.equal(genderFlip.consistent, false);
  assert.equal(genderFlip.reason, 'gender-pitch-jump');
  assert.ok(genderFlip.pitchJumpHz >= 95);
});

test('DUB-46A blendNormalizedEmbedding keeps L2 unit norm and caps anchor sample count', () => {
  let anchor = { embedding: unitVec(1, 0, 0), pitchHz: 140, samples: 1 };
  for (let i = 0; i < 8; i++) {
    anchor = blendNormalizedEmbedding(anchor, { embedding: unitVec(0.9, 0.43, 0), pitchHz: 150 }, 5);
  }
  assert.equal(anchor.samples, 5);
  const norm = Math.sqrt(anchor.embedding.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6);
  assert.ok(cosineSimilarity(anchor.embedding, unitVec(1, 0, 0)) > 0.9);
  assert.equal(evaluateVoiceConsistency(undefined, { embedding: unitVec(1, 0, 0), pitchHz: 140 }).consistent, true);
});
