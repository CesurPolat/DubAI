import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldTreatOverlapAsSameSpeaker } from '../modules/dubbing/audio-mix.service';
import { planAudioJudgeRepairs } from '../modules/dubbing/audio-judge.service';
import { retranslateSpeakerChangedSegments } from '../modules/dubbing/combined-pipeline.service';
import { createCastNameResolver, finalizeEpisodeSpeakers } from '../modules/dubbing/diarization.service';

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

test('DUB-74 skips delta-retranslation for canonical/age normalizations of the same character', async () => {
  const canonical = createCastNameResolver([{ name: 'Rudeus Greyrat' }, { name: 'Paul Greyrat' }, { name: 'Zenith Greyrat' }]);
  const calledIds: string[] = [];
  const items = [
    { id: '1', speaker: 'Adult Rudeus Greyrat', speakingStyle: 'calm', text: 'I see.', translatedText: 'Anladım.', start: 0, end: 1 },
    { id: '2', speaker: 'Paul Greyrat', speakingStyle: 'urgent', text: 'Wait!', translatedText: 'Bekle!', start: 2, end: 3 }
  ];
  const before = new Map([
    ['1', 'Rudeus Greyrat'],
    ['2', 'Zenith Greyrat']
  ]);
  const refreshed = await retranslateSpeakerChangedSegments(
    items,
    before,
    async (batch) => {
      calledIds.push(...batch.map((b) => b.id));
      return { '2': 'Dur!' };
    },
    new AbortController().signal,
    canonical
  );
  assert.deepEqual(calledIds, ['2']);
  assert.deepEqual([...refreshed.entries()], [['2', 'Dur!']]);
});

test('DUB-74 aligns [ORİJİNAL] segment speaker labels and voices to canonical character names', () => {
  const lines = [
    { id: '1', speaker: 'Adult Rudeus Greyrat', voice: 'echo', speakingStyle: 'calm', speakerReason: 'iç ses', translatedText: 'Test.' },
    { id: '2', speaker: 'Adult Rudeus Greyrat', voice: 'echo', speakingStyle: 'calm', speakerReason: 'iç ses', translatedText: 'Test 2.' },
    { id: '3', speaker: 'Child Rudeus Greyrat', voice: 'fable', speakingStyle: 'bright', speakerReason: 'çocuk', translatedText: 'Merhaba.' },
    { id: '4', speaker: 'Child Rudeus Greyrat', voice: 'fable', speakingStyle: 'bright', speakerReason: 'çocuk', translatedText: 'Evet.' },
    { id: '5', speaker: 'Adult Rudeus', voice: 'ash', speakingStyle: 'gasp', speakerReason: 'iç ses', translatedText: '[ORİJİNAL]' },
    { id: '6', speaker: 'OP', voice: 'echo', speakingStyle: 'song', speakerReason: 'op', translatedText: '[ORİJİNAL]' }
  ];
  const meta = new Map([
    ['1', { pitchHz: 115, translatedText: 'Test.' }],
    ['2', { pitchHz: 118, translatedText: 'Test 2.' }],
    ['3', { pitchHz: 250, translatedText: 'Merhaba.' }],
    ['4', { pitchHz: 255, translatedText: 'Evet.' }],
    ['5', { pitchHz: 112, translatedText: '[ORİJİNAL]' }],
    ['6', { pitchHz: 220, translatedText: '[ORİJİNAL]' }]
  ]);
  const finalized = finalizeEpisodeSpeakers(lines, [{ name: 'Rudeus Greyrat' }], meta, true);
  assert.equal(finalized[4].speaker, 'Adult Rudeus Greyrat');
  assert.equal(finalized[4].voice, 'echo');
  assert.equal(finalized[5].speaker, 'OP');
});
