import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import {
  assignSeparatedStemsToSegments,
  findOverlappingSegmentGroups,
  OverlapSeparationService,
  type SeparatedSegmentClip
} from '../modules/dubbing/overlap-separation.service';
import { TtsReferenceService } from '../modules/dubbing/tts-reference.service';

test('ignores short overlaps, same-speaker pairs and invalid segments', () => {
  assert.deepEqual(findOverlappingSegmentGroups([
    { id: 'a', start: 0, end: 1, speaker: 'Alice' },
    { id: 'same', start: 0.5, end: 0.8, speaker: 'ALICE' },
    { id: 'short', start: 0.76, end: 1.7 },
    { id: 'invalid', start: 0.4, end: 0.4 }
  ]), []);
});

test('groups overlaps at the threshold and joins a three-segment chain with clamped padding', () => {
  const a = { id: 'a', start: 0.05, end: 1 };
  const b = { id: 'b', start: 0.75, end: 2.25 };
  const c = { id: 'c', start: 2, end: 3.3 };
  assert.deepEqual(findOverlappingSegmentGroups([b, a]), [{
    windowStart: 0, windowEnd: 2.4, segmentIds: ['a', 'b'], segments: [a, b]
  }]);
  assert.deepEqual(findOverlappingSegmentGroups([b, c, a], { maxDurationSec: 3.4 }), [{
    windowStart: 0, windowEnd: 3.4, segmentIds: ['a', 'b', 'c'], segments: [a, b, c]
  }]);
});

const pair = [{ id: 'a', start: 0, end: 2 }, { id: 'b', start: 1, end: 3 }];
function energy(segmentId: string, s1ExclusiveRms: number, s2ExclusiveRms: number, s1TotalRms = 0, s2TotalRms = 0) {
  return { segmentId, s1ExclusiveRms, s2ExclusiveRms, s1TotalRms, s2TotalRms };
}

test('assigns a pair to different stems using exclusive RMS before total RMS', () => {
  assert.deepEqual(assignSeparatedStemsToSegments(pair, [
    energy('a', 0.7, 0.2, 0.1, 0.9), energy('b', 0.1, 0.8, 0.9, 0.1)
  ]), new Map([['a', 0], ['b', 1]]));
  assert.deepEqual(assignSeparatedStemsToSegments(pair, [
    energy('b', 0.8, 0.1), energy('a', 0.2, 0.7)
  ]), new Map([['a', 1], ['b', 0]]));
});

test('uses total RMS when exclusive RMS ties and breaks a full tie by segment order', () => {
  assert.deepEqual(assignSeparatedStemsToSegments(pair, [
    energy('a', 0, 0, 0.1, 0.7), energy('b', 0, 0, 0.8, 0.2)
  ]), new Map([['a', 1], ['b', 0]]));
  assert.deepEqual(assignSeparatedStemsToSegments(pair, [
    energy('a', 0, 0, 0.3, 0.3), energy('b', 0, 0, 0.3, 0.3)
  ]), new Map([['a', 0], ['b', 1]]));
});

test('assigns members of a chain independently', () => {
  assert.deepEqual(assignSeparatedStemsToSegments([...pair, { id: 'c', start: 2.75, end: 4 }], [
    energy('a', 0.7, 0.1), energy('b', 0, 0, 0.25, 0.5), energy('c', 0.8, 0.1)
  ]), new Map([['a', 0], ['b', 1], ['c', 0]]));
});

function writeTone(file: string, seconds: number, frequency: number) {
  const rate = 16_000;
  const samples = rate * seconds;
  const wav = Buffer.alloc(44 + 2 * samples);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    wav.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * frequency * i / rate)), 44 + i * 2);
  }
  writeFileSync(file, wav);
}

test('reuses cached stems without Python after subtitle IDs and inner timings change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dubai-overlap-cache-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'mixture.wav');
  writeTone(source, 4, 440);
  const stat = statSync(source);
  const key = createHash('sha1').update(JSON.stringify([
    'mossformer2-v1', source, stat.size, stat.mtimeMs, 0, 3150
  ])).digest('hex');
  const cacheDir = join(dir, 'overlap_ss', key);
  mkdirSync(cacheDir, { recursive: true });
  writeTone(join(cacheDir, 's1.wav'), 4, 880);
  writeTone(join(cacheDir, 's2.wav'), 4, 440);
  writeFileSync(join(cacheDir, 'meta.json'), JSON.stringify({
    windowStart: 0,
    segmentSignature: JSON.stringify([{ id: 'old-a', samples: [0, 32000] }, { id: 'b', samples: [16000, 48000] }]),
    energies: [energy('old-a', 0.7, 0.1), energy('b', 0.2, 0.7)]
  }));
  const getSpeakerModelsDir = t.mock.fn(() => dir);
  const service = new OverlapSeparationService({ getProjectSubDir: () => dir, getSpeakerModelsDir });
  const result = await service.separateOverlappingSegments({
    projectId: 'fixture', audioPath: source,
    segments: [{ id: 'new-a', start: 0, end: 2.1 }, { id: 'b', start: 1, end: 3 }]
  });
  assert.equal(result.size, 2);
  assert.equal(result.get('new-a')?.start, 0);
  assert.equal(result.get('new-a')?.end, 2.1);
  assert.equal(result.get('b')?.start, 1);
  assert.equal(getSpeakerModelsDir.mock.callCount(), 0);
});

test('uses a separated WAV when neighboring subtitles would reject a per-line and speaker reference', async (t) => {
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0 ||
      spawnSync('ffprobe', ['-version'], { windowsHide: true }).status !== 0) {
    t.skip('FFmpeg and FFprobe are required for the local WAV test');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'dubai-overlap-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'mixture.wav');
  const stem = join(dir, 's1.wav');
  writeTone(source, 4, 440);
  writeTone(stem, 3, 880);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  const service = new TtsReferenceService({
    getProjectSubDir: () => dir,
    probeAudioDuration: async (file) => Number(spawnSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file
    ], { encoding: 'utf8', windowsHide: true }).stdout.trim())
  });
  const timeline = [
    { id: 'a', start: 1, end: 3.2, speaker: 'Alice', originalText: 'Really?', translatedText: 'Öyle mi?', voice: 'nova' },
    { id: 'b', start: 1.5, end: 3.4, speaker: 'Bob', originalText: 'Yes', translatedText: 'Evet', voice: 'echo' }
  ];
  const request = {
    projectId: 'fixture', sourceFilePath: source, timeline, speakerKey: 'alice',
    group: { segmentIds: ['a'], start: 1, end: 3.2 },
    fixedRefs: [], maxRefs: 1,
    settings: {
      ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: 'per-line' as const,
      normalizeRefLufs: false, sendRefTranscriptText: true
    }
  };
  const separatedSegmentClips = new Map<string, SeparatedSegmentClip>([
    ['a', { segmentId: 'a', clipPath: stem, start: 0.15, end: 2.35 }]
  ]);
  assert.deepEqual((await service.resolveSegmentReferences(request)).refs, []);
  const perLine = await service.resolveSegmentReferences({ ...request, separatedSegmentClips });
  assert.equal(perLine.shortestRefSec, 2.2);
  assert.equal(perLine.refs.length, 1);
  assert.equal(typeof perLine.refs[0] === 'object' && perLine.refs[0].text, 'Really?');

  assert.equal((await service.prepareSpeakerReferenceClips('fixture', source, timeline, 1)).has('alice'), false);
  const fixed = await service.prepareSpeakerReferenceClips('fixture', source, timeline, 1, separatedSegmentClips);
  assert.equal(fixed.get('alice')?.length, 1);
  assert.equal(fixed.has('bob'), false);
});

