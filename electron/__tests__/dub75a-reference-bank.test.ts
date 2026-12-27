import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { TtsReferenceEntry } from '../modules/ai/ai.types';
import { AudioMixService, type AudioMixDeps } from '../modules/dubbing/audio-mix.service';
import { execFilePromise } from '../modules/dubbing/dubbing.types';
import { evaluateAsrDubbingClip } from '../modules/dubbing/stt.service';
import {
  classifyRefEmotionBucket,
  filterOutlierReferenceEmbeddings,
  scoreReferenceCandidate,
  TtsReferenceService
} from '../modules/dubbing/tts-reference.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub75a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('reference buckets recognize style, inline delivery tags and acoustic emotion', () => {
  assert.equal(classifyRefEmotionBucket(), 'neutral');
  assert.equal(classifyRefEmotionBucket('Naturally', 'Sesini duydum.'), 'neutral');
  assert.equal(classifyRefEmotionBucket('Öfkeli ve bağırarak'), 'intense');
  assert.equal(classifyRefEmotionBucket(undefined, '[yelling] Dur!'), 'intense');
  assert.equal(classifyRefEmotionBucket('quiet', undefined, 'excited (medium)'), 'intense');
  assert.equal(classifyRefEmotionBucket('Fısıltıyla, yumuşak'), 'soft');
  assert.equal(classifyRefEmotionBucket(undefined, undefined, 'sad (low): tearful'), 'soft');
});

test('quality favors clean neutral speech and penalizes CAM++ outliers', () => {
  const clean = { durationSec: 4, textLen: 40, bucket: 'neutral' as const, meanDb: -26, maxDb: -14 };
  const baseline = scoreReferenceCandidate(clean);
  assert.equal(baseline - scoreReferenceCandidate({ ...clean, bucket: 'intense' }), 2.5);
  assert.equal(baseline - scoreReferenceCandidate({ ...clean, bucket: 'soft' }), 4);
  assert.ok(baseline > scoreReferenceCandidate({ ...clean, durationSec: 1, textLen: 3, meanDb: -30, maxDb: -16 }));
  assert.ok(scoreReferenceCandidate({ ...clean, camCosineToCentroid: 0.65 }) > baseline);
  assert.equal(scoreReferenceCandidate({ ...clean, camCosineToCentroid: 0.44 }), baseline - 15);
});

test('CAM++ excludes outliers and retains all candidates with fewer than three valid embeddings', () => {
  const candidates = [
    { id: 'p1', embedding: [5, 0] }, { id: 'p2', embedding: [1, 0.1] },
    { id: 'outlier', embedding: [-2, 8] }, { id: 'unavailable' }
  ];
  const filtered = filterOutlierReferenceEmbeddings(candidates);
  assert.deepEqual(filtered.keptIds, new Set(['p1', 'p2', 'unavailable']));
  assert.ok(filtered.cosineById.get('outlier')! < 0.45);
  const sparse = candidates.slice(1);
  assert.deepEqual(filterOutlierReferenceEmbeddings(sparse), {
    keptIds: new Set(['p2', 'outlier', 'unavailable']), cosineById: new Map()
  });
  assert.deepEqual(filterOutlierReferenceEmbeddings(candidates.slice(0, 3), 1).keptIds, new Set(['p2']));
});

test('the bank preserves a neutral core, offers a matching scene reference and reuses raw metrics', async (t) => {
  const dir = tempDir(t);
  const source = path.join(dir, 'source.wav');
  await execFilePromise('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=157:sample_rate=24000:duration=12',
    '-af', 'volume=3', '-c:a', 'pcm_s16le', source
  ]);
  const settings = {
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, normalizeRefLufs: true, ttsRefMode: 'fixed' as const }
  };
  t.mock.method(ConfigService, 'getStudioSettings', () => settings);
  const service = new TtsReferenceService({ getProjectSubDir: () => dir, probeAudioDuration: async () => 3 });
  const timeline = [
    { speakingStyle: 'neutral', translatedText: 'Seni burada bulacağımı tahmin etmiştim.' },
    { speakingStyle: 'neutral', translatedText: 'Geliyorum.' },
    { speakingStyle: 'shouting', translatedText: 'Kapının önünden hemen çekil!' },
    { speakingStyle: 'whispering', translatedText: 'Bunun aramızda kalmasını istiyorum.' }
  ].map((segment, index) => ({
    ...segment, id: String(index), start: index * 3, end: (index + 1) * 3, speaker: 'Paul', voice: 'echo'
  }));
  const outlierPath: string[] = [];
  const embedFile = t.mock.fn(async (filePath: string) => {
    // The shorter neutral transcript sorts after the three bucket leaders.
    if (embedFile.mock.callCount() === 3) {
      outlierPath.push(filePath);
      return { embedding: [0, 1] };
    }
    return { embedding: [1, 0] };
  });
  const refs = await service.prepareSpeakerReferenceClips('fixture', source, timeline, 3, undefined, { embedFile });
  const bank = service.getSpeakerReferenceBank('paul');
  assert.equal(embedFile.mock.callCount(), 4);
  assert.equal(outlierPath.length, 1);
  assert.ok(!refs.get('paul')?.includes(outlierPath[0]));
  assert.deepEqual(bank.map(({ bucket }) => bucket), ['neutral', 'intense', 'soft']);
  assert.deepEqual(refs.get('paul'), bank.map((entry) => entry.path));
  assert.ok(bank.every((entry) => entry.durationSec === 3 && entry.camCosine! >= 0.65));

  const result = await service.resolveSegmentReferences({
    projectId: 'fixture', timeline, group: { segmentIds: ['3'], start: 9, end: 12 }, speakerKey: 'paul',
    maxRefs: 2, fixedRefs: refs.get('paul')!, settings: settings.dubbing
  });
  assert.deepEqual(result.refs, [bank[0].path, bank[2].path]);
  await service.prepareSpeakerReferenceClips('fixture', source, timeline, 3, undefined, {
    embedFile: async (filePath) => ({ embedding: filePath === outlierPath[0] ? [0, 1] : [1, 0] })
  });
  assert.deepEqual(service.getSpeakerReferenceBank('paul'), bank);
});

test('an isolated line rejected for duration uses the provided fallback reference', async (t) => {
  const dir = tempDir(t);
  const service = new TtsReferenceService({ getProjectSubDir: () => dir, probeAudioDuration: async () => 3 });
  const source = path.join(dir, 'source.wav');
  const fallback = path.join(dir, 'fallback.wav');
  fs.writeFileSync(source, 'fixture');
  fs.writeFileSync(fallback, 'fixture');
  const line = { id: 'radio', speaker: 'Radio Dispatcher', voice: 'echo', start: 0, end: 0.5, translatedText: 'Dinle.' };
  const result = await service.resolveSegmentReferences({
    projectId: 'fixture', sourceFilePath: source, timeline: [line],
    group: { segmentIds: [line.id], start: line.start, end: line.end }, speakerKey: 'radio dispatcher',
    isolateOwnLine: true, fixedRefs: ['unrelated.wav'], fallbackRefs: [fallback], maxRefs: 2,
    settings: { ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: 'continuity-3ref' }
  });
  assert.deepEqual(result.refs, [fallback]);
  assert.equal(result.fellBackFromPerLine, true);
});

test('partial planning routes reporter and dispatcher lines to ranked neutral references of the same gender', async (t) => {
  const dir = tempDir(t);
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: 'continuity-3ref', voiceConsistencyCheck: true }
  }));
  const timeline = [
    { speaker: 'Paul', voice: 'echo' },
    { speaker: 'Zenith', voice: 'nova' },
    { speaker: 'Lilia', voice: 'nova' },
    { speaker: 'News Reporter', voice: 'nova' },
    { speaker: 'Radio Dispatcher', voice: 'echo' }
  ].map((segment, index) => ({
    ...segment, id: String(index), start: index, end: index + 0.5, translatedText: 'Merkezden haber geldi.'
  }));
  const references = new TtsReferenceService({ getProjectSubDir: () => dir, probeAudioDuration: async () => 3 });
  const deps: Pick<AudioMixDeps, 'findCachedUvrVocalPath' | 'prepareSpeakerReferenceClips' |
    'getSpeakerReferenceBank' | 'resolveSegmentReferences'> = {
    findCachedUvrVocalPath: () => null,
    prepareSpeakerReferenceClips: async (_project, _source, _segments, _count, _separated, options) => {
      assert.equal(typeof options?.embedFile, 'function');
      return new Map([
        ['paul', ['paul.wav']], ['zenith', ['zenith.wav']], ['lilia', ['lilia.wav']],
        ['news reporter', ['reporter.wav']], ['radio dispatcher', ['dispatcher.wav']]
      ]);
    },
    getSpeakerReferenceBank: (speakerKey) => [{
      path: speakerKey + '.wav',
      bucket: speakerKey === 'lilia' ? 'intense' : 'neutral',
      qualityScore: speakerKey === 'lilia' ? 15 : 10,
      durationSec: 3, meanDb: -21, maxDb: -10
    }],
    resolveSegmentReferences: references.resolveSegmentReferences.bind(references)
  };
  const service = new AudioMixService({
    getProjectSubDir: () => dir,
    getSpeakerModelsDir: () => dir,
    getSharedTtsCacheDir: () => dir,
    gptService: {
      getActiveTtsSignature: () => ({ isFreeModel: false, cacheSalt: 'test' }),
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: true, maxAudioReferences: 2 })
    }
  } as never, deps as AudioMixDeps);
  const { prepareTarget } = await service['preparePartialDubPlan'](
    { projectId: 'fixture', duration: 5, segments: timeline }, new AbortController().signal
  );
  assert.deepEqual((await prepareTarget(timeline[3])).refs, ['zenith.wav']);
  assert.deepEqual((await prepareTarget(timeline[4])).refs, ['paul.wav']);
});

test('leak retry exhausts fixed singletons and reserves reference-free retry for an empty fixed pool', async (t) => {
  const dir = tempDir(t);
  const service = new AudioMixService({ probeAudioDuration: async () => 0.3 } as never, {} as never);
  const cleanText = 'Lütfen merkezden gelecek yeni talimatları bekleyin.';
  for (const fixedRefs of [['fixed.wav', 'alternate.wav'], []]) {
    const attempts: TtsReferenceEntry[][] = [];
    const result = await service['synthesizeTtsClip'](path.join(dir, 'cache.mp3'), new Set(), false, {
      cleanText, signal: new AbortController().signal, supportsSpeed: false, retryCount: 0,
      refs: ['fixed.wav', 'continuity.wav'], fixedRefs, refHash: 'original', refMode: 'continuity-3ref',
      asrCheck: {
        verifier: { verify: async () => evaluateAsrDubbingClip({
          expectedText: cleanText, asrText: 'Stand by for further instructions',
          targetLang: 'tr', detectedLanguage: 'en', languageProbability: 0.99
        }) } as never,
        mode: 'smart', estimateTempo: () => 1
      }
    }, async (_file, refs) => {
      attempts.push(refs);
      if (refs[0] === 'fixed.wav' && refs.length === 1 && fixedRefs.length) throw new Error('Reference rejected');
      return { fallbackUsed: false };
    });
    assert.deepEqual(attempts, [['fixed.wav', 'continuity.wav'], ['fixed.wav'], fixedRefs.length ? ['alternate.wav'] : []]);
    assert.equal(result.trace?.acceptReason, 'fallback_anomalous');
    if (fixedRefs.length) assert.notEqual(result.trace?.refMode, 'none');
  }
});
