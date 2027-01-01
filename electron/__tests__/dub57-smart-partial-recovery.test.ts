import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AudioMixService,
  clearDubCheckpoint,
  computeGroupInputFingerprint,
  estimateSmartPartialRebuild,
  getResumableDubClip,
  planSmartPartialRebuild,
  readDubCheckpoint,
  recoverPreviousDubClip,
  writeDubCheckpoint,
  type AudioMixDeps,
  type DubMixGroup,
  type DubCheckpointEntry
} from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import type { SynthesizeDubRequest } from '../modules/dubbing/dubbing.types';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

function segment(id: string, start: number, end: number) {
  return { id, start, end, translatedText: 'This is line ' + id + '.', voice: 'nova', speaker: id };
}

function group(line: ReturnType<typeof segment>, fields: Partial<DubMixGroup> = {}): DubMixGroup {
  return {
    groupId: line.id, segmentIds: [line.id], playStart: line.start, playEnd: line.end,
    inputFingerprint: computeGroupInputFingerprint([line], 'reference'), ...fields
  };
}

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub57-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DUB-57 fingerprints pick only the changed group and its playback overlap', () => {
  const a = segment('a', 0, 1);
  const b = segment('b', 1.2, 2);
  const c = segment('c', 3, 4);
  const previousGroups = [group(a, { playEnd: 1.4 }), group(b), group(c)];
  const changes: Array<[SynthesizeDubRequest['segments'][number], string]> = [
    [{ ...a, translatedText: 'edited' }, 'reference'],
    [{ ...a, speakingStyle: 'whisper' }, 'reference'],
    [a, 'new-reference']
  ];
  for (const [changed, reference] of changes) {
    const result = planSmartPartialRebuild({
      previousGroups, currentSegments: [changed, b, c],
      currentFingerprintsByGroupId: { a: computeGroupInputFingerprint([changed], reference) }
    });
    assert.deepEqual(result.affectedSegmentIds, ['a', 'b']);
    assert.deepEqual(result.affectedGroupIds, ['a', 'b']);
    assert.deepEqual(result.retainedGroups, [previousGroups[2]]);
    assert.deepEqual(result.reasonBySegmentId, { a: 'input-changed', b: 'overlapping-neighbor' });
  }
  assert.equal(computeGroupInputFingerprint([a]), computeGroupInputFingerprint([{ ...a, start: 0.004 }]));
  assert.notEqual(computeGroupInputFingerprint([a]), computeGroupInputFingerprint([{ ...a, volume: 0.5 }]));
});

test('DUB-57 includes DUB-54 and DUB-55 review entries by default', () => {
  const currentSegments = ['a', 'b', 'c', 'd', 'e'].map((id, i) => segment(id, i * 3, i * 3 + 1));
  const previousGroups = [
    group(currentSegments[0], { trace: { acceptReason: 'fallback_anomalous' } }),
    group(currentSegments[1], { trace: { asrReason: 'foreign-language-leak' } }),
    group(currentSegments[2], { trace: { tailWordRetentionRatio: 0.69 } }),
    group(currentSegments[3], { needsReview: true, reviewReason: 'tts-error-kept-previous' }),
    group(currentSegments[4], { inputFingerprint: undefined, trace: { tailWordRetentionRatio: 0.7 } })
  ];
  const input = { previousGroups, currentSegments, currentFingerprintsByGroupId: {} };
  const result = planSmartPartialRebuild(input);
  assert.deepEqual(result.affectedGroupIds, ['a', 'b', 'c', 'd']);
  assert.deepEqual(result.retainedGroups, [previousGroups[4]]);
  assert.equal(result.reasonBySegmentId['d'], 'tts-error-kept-previous');
  assert.deepEqual(
    planSmartPartialRebuild({ ...input, explicitTargetIds: ['e'], includeReviewFlagged: false }).affectedSegmentIds,
    ['e']
  );
});

test('DUB-57 estimates synthesis time and cost from uncached characters only', () => {
  const affectedGroups = [
    { groupId: 'a', text: 'first' }, { groupId: 'b', text: 'cached entry' }, { groupId: 'c', text: 'end' }
  ];
  const options = { affectedGroups, avgSecPerGroup: 4, usdPer1kChars: 0.5 };
  assert.deepEqual(estimateSmartPartialRebuild({ ...options, cachedGroupIds: ['b', 'other'] }), {
    totalAffectedGroups: 3, cachedGroups: 1, groupsToSynthesize: 2, estimatedChars: 8,
    estimatedDurationSec: 8, estimatedCostUsd: 0.004
  });
  assert.deepEqual(estimateSmartPartialRebuild({ ...options, cachedGroupIds: ['a', 'b', 'c'] }), {
    totalAffectedGroups: 3, cachedGroups: 3, groupsToSynthesize: 0, estimatedChars: 0,
    estimatedDurationSec: 0, estimatedCostUsd: 0
  });
});

test('DUB-57 checkpoint round-trip resumes only matching entries with complete audio', (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'clip.mp3');
  const tinyFile = path.join(dir, 'tiny.mp3');
  const checkpointPath = path.join(dir, 'dub-checkpoint.json');
  fs.writeFileSync(filePath, Buffer.alloc(1024));
  fs.writeFileSync(tinyFile, Buffer.alloc(1023));
  const entry = { inputFingerprint: 'input-a', filePath, rawDurationSec: 1.2, appliedTtsSpeed: 1.05 };
  const expected = {
    good: entry, tiny: { ...entry, filePath: tinyFile }, missing: { ...entry, filePath: path.join(dir, 'missing') }
  };
  writeDubCheckpoint(checkpointPath, expected);
  const checkpoint = readDubCheckpoint(checkpointPath);
  assert.deepEqual(checkpoint, expected);
  assert.deepEqual(getResumableDubClip(checkpoint, 'good', 'input-a'), entry);
  assert.equal(getResumableDubClip(checkpoint, 'good', 'input-b'), undefined);
  assert.equal(getResumableDubClip(checkpoint, 'tiny', 'input-a'), undefined);
  assert.equal(getResumableDubClip(checkpoint, 'missing', 'input-a'), undefined);
  clearDubCheckpoint(checkpointPath);
  assert.equal(fs.existsSync(checkpointPath), false);
  assert.deepEqual(readDubCheckpoint(checkpointPath), {});
});

test('DUB-57 recovery selects the last good audio and reports it for review', (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'previous.mp3');
  fs.writeFileSync(filePath, Buffer.alloc(1024));
  const good: DubCheckpointEntry = { inputFingerprint: 'old', filePath, rawDurationSec: 1 };
  const anomalous: DubCheckpointEntry = { ...good, trace: { acceptReason: 'fallback_anomalous' } };
  assert.deepEqual(recoverPreviousDubClip(undefined, anomalous, good), {
    clip: good, needsReview: true, reviewReason: 'tts-error-kept-previous'
  });
  assert.equal(recoverPreviousDubClip(anomalous, { ...good, filePath: path.join(dir, 'missing') }), undefined);
});

function integrationFixture(t: TestContext) {
  const dir = tempDir(t);
  const checkpointPath = path.join(dir, 'dub-checkpoint.json');
  const studio = {
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, voiceConsistencyCheck: false, asrVerification: 'off' as const, audioJudgeMode: 'off' as const }
  };
  t.mock.method(ConfigService, 'getStudioSettings', () => studio);
  const context = {
    getProjectSubDir: () => dir,
    getSharedTtsCacheDir: () => dir,
    beginJob: () => new AbortController(),
    endJob: () => {},
    waitIfPaused: async () => {},
    emitProgress: () => {},
    isAbortError: (error: Error) => error.name === 'AbortError',
    isModerationError: () => false,
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsSignature: () => ({ isFreeModel: false, isOpenRouter: true, cacheSalt: 'test' }),
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: false })
    }
  } as unknown as DubbingContext;
  const deps = {
    findCachedUvrVocalPath: () => null,
    resolveSegmentReferences: async () => ({ refs: [], refHash: 'reference' })
  } as unknown as AudioMixDeps;
  const service = new AudioMixService(context, deps);
  const req: SynthesizeDubRequest = {
    projectId: 'test', duration: 5, segments: [segment('a', 0, 1), segment('b', 3, 4)]
  };
  const render = async (trackPath: string) => fs.writeFileSync(trackPath, Buffer.alloc(2048));
  service['prepareMixClips'] = async (clips) => clips.map((clip) => ({ ...clip, durationSec: 1 }));
  service['mixSegmentsIntoTrack'] = async (_clips, output) => render(output);
  service['patchDubTrackWithClips'] = async (_base, _clips, _windows, output) => render(output);
  return { service, req, dir, checkpointPath };
}

for (const mode of ['full', 'partial'] as const) {
  test('DUB-57 ' + mode + ' jobs resume completed audio and retain a prior clip after a later TTS failure', async (t) => {
    const { service, req, dir, checkpointPath } = integrationFixture(t);
    const run = (input: SynthesizeDubRequest) => mode === 'full' ? service.synthesizeDub(input)
      : service.synthesizePartialDub({ ...input, targetSegmentIds: ['a', 'b'] });
    const calls: string[] = [];
    let failText = req.segments[1].translatedText;
    let abort = true;
    let anomaly = false;
    service['synthesizeTtsClip'] = async (_cacheFile, temporary, _cacheResult, options) => {
      calls.push(options.cleanText);
      if (options.cleanText === failText) {
        if (abort) throw new DOMException('cancelled', 'AbortError');
        throw new Error('persistent provider failure');
      }
      const filePath = path.join(dir, 'staged-' + calls.length + '.mp3');
      temporary.add(filePath);
      fs.writeFileSync(filePath, Buffer.alloc(1024));
      return {
        filePath, rawDurationSec: 1, fallbackUsed: anomaly,
        trace: { acceptReason: anomaly ? 'fallback_anomalous' : 'clean' }
      };
    };

    await assert.rejects(run(req), { name: 'AbortError' });
    const first = readDubCheckpoint(checkpointPath)['a'];
    assert.ok(first && fs.existsSync(first.filePath));
    abort = false;
    failText = '';
    anomaly = true;
    const resumed = await run(req);
    const initialGroups = service['readMixManifest'](dir, resumed.dubTrackPath);
    assert.deepEqual(calls, [req.segments[0].translatedText, req.segments[1].translatedText, req.segments[1].translatedText]);
    assert.equal(fs.existsSync(checkpointPath), false);
    assert.equal(resumed.fitBySegmentId?.['b'].needsReview, true);
    assert.equal(initialGroups.find((entry) => entry.groupId === 'b')?.needsReview, true);

    anomaly = false;
    const edited = { ...req.segments[0], translatedText: 'Edited dialogue' };
    failText = edited.translatedText;
    const recovered = await run({
      ...req, existingDubTrackPath: resumed.dubTrackPath, segments: [edited, req.segments[1]]
    });
    assert.equal(recovered.fitBySegmentId?.['a'].reviewReason, 'tts-error-kept-previous');
    const saved = service['readMixManifest'](dir, recovered.dubTrackPath).find((entry) => entry.groupId === 'a');
    assert.equal(saved?.needsReview, true);
    assert.equal(saved?.reviewReason, 'tts-error-kept-previous');
    assert.equal(saved?.lastGoodClip?.filePath, first.filePath);
    assert.equal(fs.existsSync(checkpointPath), false);
  });
}

test('DUB-57 smart preview and execution select the same changed segment', async (t) => {
  const { service, req, dir } = integrationFixture(t);
  t.mock.method(ConfigService, 'get', () => undefined);
  const calls: string[] = [];
  service['synthesizeTtsClip'] = async (_file, temporary, _cacheResult, options) => {
    calls.push(options.cleanText);
    const filePath = path.join(dir, 'staged-' + calls.length + '.mp3');
    temporary.add(filePath);
    fs.writeFileSync(filePath, Buffer.alloc(1024));
    return { filePath, rawDurationSec: 1, fallbackUsed: false };
  };
  const old = await service.synthesizeDub(req);
  calls.length = 0;
  const edited = { ...req.segments[0], speakingStyle: 'Speak with concern' };
  const request = {
    ...req, segments: [edited, req.segments[1]], existingDubTrackPath: old.dubTrackPath
  };
  const estimate = await service.estimatePartialRebuild({ ...request, usdPer1kChars: 1, avgSecPerGroup: 4 });
  assert.equal(estimate.totalAffectedGroups, 1);
  assert.equal(estimate.estimatedChars, edited.translatedText.length);
  assert.equal(estimate.estimatedDurationSec, 4);
  assert.equal(calls.length, 0);

  const oldGroup = service['readMixManifest'](dir, old.dubTrackPath).find((entry) => entry.groupId === 'b');
  const rebuilt = await service.synthesizePartialDub(request);
  assert.deepEqual(calls, [edited.translatedText]);
  assert.deepEqual(rebuilt.synthesizedIds, ['a']);
  assert.equal(rebuilt.patchedExisting, true);
  const retained = service['readMixManifest'](dir, rebuilt.dubTrackPath).find((entry) => entry.groupId === 'b');
  assert.deepEqual(retained, oldGroup);

  const unchanged = await service.synthesizePartialDub({ ...request, existingDubTrackPath: rebuilt.dubTrackPath });
  assert.deepEqual(unchanged.synthesizedIds, []);
  assert.equal(unchanged.dubTrackPath, rebuilt.dubTrackPath);
});

test('explicit targetSegmentIds redub only synthesizes requested line even when other lines changed or need review', async (t) => {
  const { service, dir } = integrationFixture(t);
  const a = segment('a', 0, 1);
  const b = segment('b', 3, 4);
  const c = segment('c', 6, 7);
  const calls: string[] = [];
  let markAnomalousForB = true;
  service['synthesizeTtsClip'] = async (_file, temporary, _cacheResult, options) => {
    calls.push(options.cleanText);
    const filePath = path.join(dir, 'staged-' + calls.length + '.mp3');
    temporary.add(filePath);
    fs.writeFileSync(filePath, Buffer.alloc(1024));
    const isB = markAnomalousForB && options.cleanText === b.translatedText;
    return {
      filePath, rawDurationSec: 1, fallbackUsed: isB,
      trace: { acceptReason: isB ? 'fallback_anomalous' : 'clean', voiceIdentityDrift: isB }
    };
  };

  const full = await service.synthesizeDub({ projectId: 'test', duration: 9, segments: [a, b, c] });
  calls.length = 0;
  markAnomalousForB = false;

  const changedC = { ...c, translatedText: 'Edited unrelated line c' };
  const result = await service.synthesizePartialDub({
    projectId: 'test',
    duration: 9,
    existingDubTrackPath: full.dubTrackPath,
    targetSegmentIds: ['a'],
    forceRegenerate: true,
    segments: [a, b, changedC]
  });

  assert.deepEqual(calls, [a.translatedText]);
  assert.deepEqual(result.synthesizedIds, ['a']);
  assert.equal(result.patchedExisting, true);
  const manifest = service['readMixManifest'](dir, result.dubTrackPath);
  assert.equal(manifest.find((entry) => entry.groupId === 'b')?.needsReview, true);
  assert.ok(manifest.find((entry) => entry.groupId === 'c'));
});
