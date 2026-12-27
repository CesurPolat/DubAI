import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldTreatOverlapAsSameSpeaker } from '../modules/dubbing/audio-mix.service';
import { planAudioJudgeRepairs } from '../modules/dubbing/audio-judge.service';
import { finalizeEpisodeSpeakers } from '../modules/dubbing/diarization.service';

test('DUB-71 normalizes parenthesized (Adult)/(Child) speaker labels into canonical dual-voice channels', () => {
  const lines = [
    { id: '1', speaker: 'Rudeus Greyrat (Adult)', voice: 'ash', speakingStyle: 'Adult inner monologue', speakerReason: 'iç ses' },
    { id: '2', speaker: 'Rudeus Greyrat (Adult)', voice: 'ash', speakingStyle: 'Adult inner monologue', speakerReason: 'iç ses' },
    { id: '3', speaker: 'Rudeus Greyrat (Child)', voice: 'verse', speakingStyle: 'Child speaking', speakerReason: 'çocuk sesi' },
    { id: '4', speaker: 'Rudeus Greyrat (Child)', voice: 'verse', speakingStyle: 'Child speaking', speakerReason: 'çocuk sesi' },
    { id: '5', speaker: 'Rudeus Greyrat', voice: 'ash', speakingStyle: 'Bright child shout', speakerReason: 'çocuk konuşuyor' },
    { id: '6', speaker: 'Rudeus Greyrat', voice: 'ash', speakingStyle: 'Calm inner monologue', speakerReason: 'iç ses' }
  ];
  const meta = new Map([
    ['1', { pitchHz: 112 }],
    ['2', { pitchHz: 118 }],
    ['3', { pitchHz: 245 }],
    ['4', { pitchHz: 255 }],
    ['5', { pitchHz: 250 }],
    ['6', { pitchHz: 115 }]
  ]);
  const finalized = finalizeEpisodeSpeakers(lines, [{ name: 'Rudeus Greyrat' }], meta, true);
  assert.deepEqual([...new Set(finalized.map((l) => l.speaker))].sort(), [
    'Adult Rudeus Greyrat',
    'Child Rudeus Greyrat'
  ]);
  assert.equal(finalized[0].speaker, 'Adult Rudeus Greyrat');
  assert.equal(finalized[2].speaker, 'Child Rudeus Greyrat');
  assert.equal(finalized[4].speaker, 'Child Rudeus Greyrat');
  assert.equal(finalized[5].speaker, 'Adult Rudeus Greyrat');
});

test('DUB-71 treats Unidentified male/female labels as generic per-line speakers', () => {
  assert.equal(
    shouldTreatOverlapAsSameSpeaker(
      { speaker: 'Unidentified male', clusterId: 'SPK_1', start: 0, end: 2 },
      { speaker: 'Unidentified male', clusterId: 'SPK_2', start: 0.4, end: 2.2 },
      1.6
    ),
    false
  );
});

test('DUB-71 Audio Judge change_ref_retry switches to fixed clean identity reference instead of reference-free none', () => {
  const plans = planAudioJudgeRepairs(
    [{
      groupId: 'seg-1',
      segmentIds: ['seg-1'],
      verdict: 'change_ref_retry',
      reason: 'voice drift',
      confidence: 0.9
    }],
    [{ id: 'seg-1', start: 0, end: 2, speaker: 'Roxy Migurdia', translatedText: 'Peki, öyleyse.' }]
  );
  assert.equal(plans[0].updates[0]?.referenceMode, 'fixed');
});
