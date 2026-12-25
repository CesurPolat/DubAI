import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  AudioMixService,
  detectTtsWordCoverageAnomaly,
  evaluateTailWordRetention,
  mergeKeepOriginalSegments,
  shouldTreatOverlapAsSameSpeaker
} from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const service = new AudioMixService({} as never, {} as never);
const line5 = {
  segmentIds: ['5'], speaker: 'Unknown Male', speakingStyle: '', start: 19.54, end: 23.70,
  text: 'Bir kamyonun çarpması sonucu, baygın ve kritik durumda.'
};
const line6 = {
  ...line5, segmentIds: ['6'], start: 19.58, end: 21.4, text: 'Beni duyabiliyor musun?'
};

function makeScheduler(groups: Parameters<AudioMixService['createClipScheduler']>[0]) {
  return service['createClipScheduler'](groups, [], 30, 0.1, DEFAULT_STUDIO_SETTINGS);
}

function timings(...tokens: string[]) {
  return tokens.map((word, i) => ({ word, start: i * 0.2, end: (i + 1) * 0.2 }));
}

test('DUB-54 generic simultaneous speakers remain intelligible and the secondary line is ducked', () => {
  assert.equal(shouldTreatOverlapAsSameSpeaker(line5, line6, 1.82), false);
  const { schedule } = makeScheduler([line5, line6]);
  const foreground = schedule(0, '5.mp3', 4.12);
  const background = schedule(1, '6.mp3', 1.4);
  assert.equal(foreground.startMs, 19540);
  assert.equal(foreground.maxDurationSec, undefined);
  assert.ok(foreground.effectiveDurationSec! > 4);
  assert.equal(background.startMs, 19580);
  assert.equal(background.isBackground, true);
  assert.equal(background.volume, 0.32);

  const explicit = makeScheduler([line5, { ...line6, explicitVolume: 0.55 }]);
  assert.equal(explicit.schedule(1, '6.mp3', 1.4).volume, 0.55);
});

test('DUB-54 generic role labels respect cluster IDs and named sequential lines stay in order', () => {
  for (const speaker of ['Unknown Female', 'Unknown', 'Erkek 1', 'Kadın 1', 'Konuşmacı 1',
    'Speaker 1', 'Man', 'Woman', 'Guard', 'Villager', 'Doktor', 'Görevli']) {
    const a = { ...line5, speaker, clusterId: 'SPK_1' };
    const b = { ...line6, speaker, clusterId: 'SPK_2' };
    assert.equal(shouldTreatOverlapAsSameSpeaker(a, b, 0.4), false, speaker);
    assert.equal(shouldTreatOverlapAsSameSpeaker(a, { ...b, clusterId: 'SPK_1' }, 0.4), true, speaker);
  }
  const built = service['buildWaveformAwareUtteranceGroups']([
    { id: '5', start: line5.start, end: line5.end, speaker: line5.speaker, voice: 'echo',
      translatedText: line5.text, voiceCluster: 'SPK_1' },
    { id: '6', start: line6.start, end: line6.end, speaker: line6.speaker, voice: 'echo',
      translatedText: line6.text, clusterId: 'SPK_2' }
  ], [], 30, 0.1);
  assert.deepEqual(built.map(({ clusterId }) => clusterId), ['SPK_1', 'SPK_2']);

  const first = { ...line5, speaker: 'Paul' };
  const second = { ...line6, speaker: 'Paul', start: 24, end: 26 };
  assert.equal(shouldTreatOverlapAsSameSpeaker(first, second, 0), true);
  const { schedule } = makeScheduler([first, second]);
  const a = schedule(0, 'first.mp3', 4.1);
  const b = schedule(1, 'second.mp3', 1.5);
  assert.ok(a.startMs / 1000 + a.effectiveDurationSec! < b.startMs / 1000);
  assert.equal(a.isBackground, false);
  assert.equal(b.isBackground, false);
});

test('DUB-54 crush guard protects the longer foreground even when the second cue is too short to trigger generic separation', () => {
  const { schedule, estimateHardSlot } = makeScheduler([line5, { ...line6, end: 20.20, text: 'Evet.' }]);
  assert.ok(estimateHardSlot(0) > 4);
  assert.equal(schedule(0, '5.mp3', 4.12).maxDurationSec, undefined);
  assert.equal(schedule(1, '6.mp3', 0.6).isBackground, true);
});

test('DUB-54 measures final word retention after tempo and trim', () => {
  const words = [{ word: 'Hıh', start: 0.2, end: 0.5 }, { word: 'Korkutucu', start: 1, end: 1.4 }];
  const clipped = evaluateTailWordRetention(words, 1.25, 0.825);
  assert.ok(clipped.retentionRatio < 0.65);
  assert.equal(clipped.clippedWordCount, 1);
  assert.deepEqual(clipped.fittedWords?.map((w) => w.word), ['Hıh']);

  const intact = evaluateTailWordRetention(words, 1.25, 1.2);
  assert.equal(intact.retentionRatio, 1);
  assert.equal(intact.clippedWordCount, 0);
  assert.equal(intact.fittedWords?.length, 2);

  const fullyCut = evaluateTailWordRetention(words, 1, 1);
  assert.equal(fullyCut.retentionRatio, 0);
  assert.equal(fullyCut.clippedWordCount, 1);
});

test('DUB-54 scheduling marks a partially retained final word clipped and records the ratio', () => {
  const { schedule } = makeScheduler([
    { ...line5, start: 0, end: 1 },
    { ...line6, start: 1.25, end: 2.5, speaker: 'Paul' }
  ]);
  // The source itself ends at 1s, retaining only 68% of the final reported word.
  const clip = schedule(0, 'voice.mp3', 1, [{ word: 'durumda', start: 0.83, end: 1.08 }], undefined, { retryCount: 1 });
  assert.equal(clip.fit.status, 'clipped');
  assert.equal(clip.maxDurationSec, undefined);
  assert.ok(Math.abs(clip.fit.tailWordRetentionRatio! - 0.68) < 1e-9);
  assert.equal(clip.trace?.tailWordRetentionRatio, clip.fit.tailWordRetentionRatio);
  assert.equal(clip.trace?.retryCount, 1);
});

test('DUB-54 short-line coverage catches romanized Japanese and CJK script while allowing healthy replies', () => {
  const check = (cleanText: string, ...words: string[]) =>
    detectTtsWordCoverageAnomaly({ cleanText, wordTimings: timings(...words) });
  assert.equal(check('Ah, doğru.', 'Aa,', 'sore...'), 'low-word-coverage');
  assert.equal(check('Ah, doğru.', 'ああ', 'そう'), 'foreign-language-leak');
  assert.equal(check('Evet.', 'ソレ'), 'foreign-language-leak');
  assert.equal(check('İyi.', '良い'), 'foreign-language-leak');
  assert.equal(check('Tamam.', 'sore'), 'low-word-coverage');
  assert.equal(check('İyi.', 'İyi'), undefined);
  assert.equal(check('Hıh? Korkutucu.', 'Hıh', 'Korkutucu'), undefined);
  assert.equal(check('Evet, doğru!', 'Yep', 'doğrusu'), undefined);
  assert.equal(check('Bekliyorum.', 'liyorum'), undefined);
  assert.equal(check('Tamam.', 'Tamamdır'), undefined);
  assert.equal(check('Aa, doğru, evet.', 'Aa', 'doğru', 'evet'), undefined);
  assert.equal(check('はい。', 'はい'), undefined);
});

test('DUB-54 short lines can use 300ms of open tail without speeding', () => {
  const short = { ...line5, start: 0, end: 1, text: 'Hıh? Korkutucu.' };
  const next = { ...line6, speaker: 'Paul', start: 1.8, end: 3 };
  const { schedule } = makeScheduler([short, next]);
  const clip = schedule(0, 'short.mp3', 1.3, [{ word: 'Korkutucu', start: 0.5, end: 1.26 }]);
  assert.equal(clip.tempo, 1);
  assert.equal(clip.effectiveDurationSec, 1.3);
  assert.equal(clip.fit.status, 'fit');

  const tight = makeScheduler([short, { ...next, start: 1.16 }]);
  const tightClip = tight.schedule(0, 'short.mp3', 1.3, [{ word: 'Korkutucu', start: 0.5, end: 1.26 }]);
  assert.ok(tightClip.tempo > 1);
  assert.ok(tightClip.effectiveDurationSec! <= 1.09);
});

test('DUB-54 retries over-trimmed short clips with the same tempo and duration cap', async () => {
  const filters: string[] = [];
  const context = {
    runFfmpegSimple: async (args: string[]) => { filters.push(args[args.indexOf('-af') + 1]); },
    probeAudioDuration: async () => filters.length === 1 ? 0.12 : 0.6
  } as unknown as DubbingContext;
  const svc = new AudioMixService(context, {} as never);
  const [prepared] = await svc['prepareMixClips']([
    { filePath: 'voice.mp3', startMs: 0, rawDurationSec: 0.9, tempo: 1.2, maxDurationSec: 0.6 }
  ], os.tmpdir(), new Set(), new AbortController().signal);
  assert.equal(prepared.durationSec, 0.6);
  assert.equal(filters.length, 2);
  assert.ok(filters[0].includes('start_threshold=-48dB'));
  assert.ok(filters[0].includes('start_threshold=-50dB'));
  assert.equal(filters[1], 'atempo=1.200,atrim=duration=0.600,asetpts=N/SR/TB');
});

test('DUB-54 merges overlapping and near-adjacent original spans while clamping to the vocal duration', () => {
  const orig = (id: string, start: number, end: number, volume?: number) =>
    ({ id, start, end, volume, translatedText: '[ORİJİNAL]' });
  const ranges = mergeKeepOriginalSegments([
    orig('381', 13, 14, 1.2),
    orig('380', 12, 13.4, 0.8),
    orig('382', 14.06, 14.5, 0.9),
    orig('383', 14.58, 15.5),
    orig('tiny', 11, 11.04),
    orig('before', -0.5, -0.2),
    orig('after', 16, 17),
    { ...orig('dubbed', 9, 11), translatedText: 'Buraya gel.' }
  ], 15);
  assert.deepEqual(ranges, [
    { segmentIds: ['380', '381', '382'], clipStart: 12, clipEnd: 14.5, volume: 1.2 },
    { segmentIds: ['383'], clipStart: 14.58, clipEnd: 15, volume: 1 }
  ]);
});

test('DUB-54 mix manifests round-trip trace and retain older entries without trace', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub54-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const track = path.join(dir, 'dub.mp3');
  const manifest = track + '.mix-manifest.json';
  const legacy = { groupId: 'old', segmentIds: ['old'], playStart: 0.5, playEnd: 1 };
  fs.writeFileSync(manifest, JSON.stringify([legacy]));
  const previous = service['readMixManifest'](dir, track);
  assert.deepEqual(previous, [legacy]);

  const trace = {
    refHash: 'ref-123', refMode: 'per-line', camCosine: 0.81, retryCount: 1,
    acceptReason: 'retry_clean' as const, tailWordRetentionRatio: 0.94
  };
  service['writeMixManifest'](track, [{ segmentIds: ['new'], startMs: 1500, durationSec: 1, trace }], previous);
  assert.deepEqual(service['readMixManifest'](dir, track), [
    legacy, { groupId: 'new', segmentIds: ['new'], playStart: 1.5, playEnd: 2.5, trace }
  ]);
});

test('DUB-54 synthesis retries low word coverage and preserves acceptance trace on cache reuse', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub54-tts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const svc = new AudioMixService({ probeAudioDuration: async () => 0.35 } as unknown as DubbingContext, {} as never);
  const cacheFile = path.join(dir, 'tts.mp3');
  let calls = 0;
  const clip = await svc['synthesizeTtsClip'](cacheFile, new Set(), true, {
    cleanText: 'İyi.', signal: new AbortController().signal, supportsSpeed: false,
    refs: ['reference.wav'], refHash: 'ref-123', refMode: 'fixed', retryCount: 0
  }, async (filePath) => {
    fs.writeFileSync(filePath, 'fixture');
    return { fallbackUsed: false, wordTimings: timings(calls++ === 0 ? 'Tamam' : 'İyi') };
  });
  const trace = { refHash: 'ref-123', refMode: 'fixed', retryCount: 2, acceptReason: 'retry_clean' };
  assert.equal(calls, 3);
  assert.deepEqual(clip.trace, trace);
  const cached = await svc['readCachedTtsClip'](cacheFile, 'İyi.', undefined, {});
  assert.deepEqual(cached?.trace, trace);
  assert.equal(await svc['readCachedTtsClip'](cacheFile, 'Tamam.', undefined, {}), undefined);
});

test('DUB-54 partial patch replaces both legacy overlapping original clips with one manifest window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub54-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, voiceConsistencyCheck: false }
  }));
  const base = path.join(dir, 'base.mp3');
  const vocal = path.join(dir, 'vocal.wav');
  fs.writeFileSync(base, Buffer.alloc(1025));
  fs.writeFileSync(vocal, 'fixture');
  fs.writeFileSync(base + '.mix-manifest.json', JSON.stringify([
    { groupId: '380', segmentIds: ['380'], playStart: 12, playEnd: 13.5 },
    { groupId: '381', segmentIds: ['381'], playStart: 13, playEnd: 14.1 }
  ]));
  const context = {
    getProjectSubDir: () => dir,
    getSharedTtsCacheDir: () => dir,
    probeAudioDuration: async () => 20,
    beginJob: () => new AbortController(),
    endJob: () => {},
    emitProgress: () => {},
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsSignature: () => ({ isFreeModel: false, cacheSalt: '' }),
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: false })
    }
  } as unknown as DubbingContext;
  const svc = new AudioMixService(context, { findCachedUvrVocalPath: () => vocal } as never);
  svc['prepareKeepOriginalClip'] = async ({ segmentIds, clipStart, volume }) => ({
    segmentIds, startMs: clipStart * 1000, filePath: 'merged.mp3', volume, tempo: 1, fit: { status: 'fit', tempo: 1 }
  });
  svc['prepareMixClips'] = async (clips) => clips.map((clip) => ({ ...clip, durationSec: 2 }));
  svc['patchDubTrackWithClips'] = async (_base, clips, muteWindows) => {
    assert.equal(clips.length, 1);
    assert.ok(muteWindows.some((w) => w.playStart <= 12 && w.playEnd >= 13.5));
    assert.ok(muteWindows.some((w) => w.playStart <= 13 && w.playEnd >= 14.1));
  };
  const result = await svc.synthesizePartialDub({
    projectId: 'test', duration: 20, existingDubTrackPath: base, targetSegmentIds: ['380'],
    segments: [
      { id: '380', start: 12, end: 13.4, translatedText: '[ORİJİNAL]', voice: 'echo' },
      { id: '381', start: 13, end: 14, translatedText: '[ORİJİNAL]', voice: 'echo' }
    ]
  });
  assert.equal(result.patchedExisting, true);
  assert.deepEqual(result.synthesizedIds, ['380', '381']);
  assert.deepEqual(svc['readMixManifest'](dir, result.dubTrackPath), [
    { groupId: '380', segmentIds: ['380', '381'], playStart: 12, playEnd: 14 }
  ]);
});
