import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  judgeClipWithAudioLlm, planAudioJudgeRepairs, runTwoTierAudioJudge, selectClipsForAudioJudge,
  type AudioJudgeAdvice, type AudioJudgeRequest, type AudioJudgeVerdict
} from '../modules/dubbing/audio-judge.service';
import { AudioMixService, readDubMixManifest, type AudioMixDeps, type DubMixGroup } from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import { pcm16leToWavBuffer } from '../modules/dubbing/prosody-emotion.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { DubbingService } from '../services/dubbing.service';
import { usageLedger, type RecordUsageInput } from '../services/usage-ledger.service';

function group(id: string, index: number, fields: Partial<DubMixGroup> = {}): DubMixGroup {
  return { groupId: id, segmentIds: [id], playStart: index * 2, playEnd: index * 2 + 1, ...fields };
}

function mockOpenRouter(t: TestContext, responses: Array<Partial<AudioJudgeAdvice> | number>, model?: string) {
  const requests: Array<{
    model: string;
    usage: { include: boolean };
    messages: Array<{ content: Array<{ type: string; input_audio?: { format: string; data: string } }> }>;
  }> = [];
  const ledger: RecordUsageInput[] = [];
  t.mock.method(ConfigService, 'get', () => 'sk-or-test');
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, voiceConsistencyCheck: false, openRouterAudioModel: model, audioJudgeMode: 'off' }
  }));
  t.mock.method(usageLedger, 'record', (entry: RecordUsageInput) => ledger.push(entry));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer sk-or-test');
    requests.push(JSON.parse(String(init.body)));
    const next = responses.shift();
    if (typeof next === 'number') return new Response(null, { status: next });
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ confidence: 0.9, reason: 'test verdict', ...next }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 }
    });
  });
  return { requests, ledger };
}

test('DUB-68B triage prioritizes flags, caps suspects and deterministically samples clean clips', () => {
  const groups = [
    group('fallback', 0, { trace: { acceptReason: 'fallback_anomalous' } }),
    group('review', 1, { needsReview: true }),
    group('drift', 2, { trace: { voiceIdentityDrift: true } }),
    group('clipped', 3, { fitStatus: 'clipped' }),
    group('tail', 4),
    group('coverage', 5, { trace: { asrCoverage: 0.74 } }),
    group('leak', 6, { trace: { asrReason: 'foreign-language-leak' } }),
    group('clean-boundary', 7, { trace: { asrCoverage: 0.75, tailWordRetentionRatio: 0.75 } }),
    ...Array.from({ length: 8 }, (_item, index) => group(`clean-${index}`, index + 8)),
    group('judged', 16, { judgeAccepted: true, needsReview: true })
  ];
  const fit = { tail: { tempo: 1, status: 'fit' as const, tailWordRetentionRatio: 0.74 } };
  const options = { maxSuspectClips: 4, randomSpotCheckCount: 2, sampleSeed: 'episode-1' };
  const report = selectClipsForAudioJudge(groups, fit, options);
  assert.deepEqual(report, selectClipsForAudioJudge([...groups].reverse(), fit, options));
  assert.deepEqual(report.selected.slice(0, 4).map(({ groupId }) => groupId), ['leak', 'coverage', 'tail', 'clipped']);
  assert.deepEqual(report.deferredSuspects.map(({ groupId }) => groupId), ['drift', 'review', 'fallback']);
  assert.ok(report.selected.slice(4).every(({ groupId, reasons }) => groupId.startsWith('clean-') && !reasons.length));
  assert.equal(report.selectedSuspectCount, 4);
  assert.equal(report.spotCheckCount, 2);
  assert.equal(report.tier1Passed, 8);

  const defaults = selectClipsForAudioJudge([
    ...Array.from({ length: 30 }, (_item, index) => group(String(index), index, { needsReview: true })),
    ...Array.from({ length: 6 }, (_item, index) => group(`clean-${index}`, 30 + index))
  ]);
  assert.equal(defaults.selectedSuspectCount, 25);
  assert.equal(defaults.spotCheckCount, 3);
  assert.equal(defaults.tier1Passed, 3);
  assert.equal(defaults.deferredSuspects.length, 5);
});

test('DUB-68B sends dubbed and optional source audio, validates advice and records usage', async (t) => {
  const verdicts: AudioJudgeVerdict[] = ['accept', 'shorten_retry', 'change_ref_retry', 'adjust_style', 'keep_original'];
  const { requests, ledger } = mockOpenRouter(t, [
    ...verdicts.map((verdict) => ({
      verdict, groupId: 'untrusted', segmentIds: ['other'],
      ...(verdict === 'shorten_retry' ? { suggestedText: 'Gel.' } : {}),
      ...(verdict === 'adjust_style' ? { suggestedStyle: 'with urgency' } : {})
    })),
    503,
    { verdict: 'accept', confidence: 2 }
  ], 'test/audio-model');
  const [clip] = selectClipsForAudioJudge([group('a', 0, { needsReview: true })]).selected;
  const dubAudio = { format: 'mp3' as const, data: Buffer.from([1, 2, 3]) };
  const sourceAudio = { format: 'wav' as const, data: Buffer.from([4, 5, 6]) };
  const all = [...verdicts, 'needs_human', 'needs_human'];
  for (const [index, verdict] of all.entries()) {
    const advice = await judgeClipWithAudioLlm({ clip, dubAudio, sourceAudio: index ? undefined : sourceAudio, projectId: 'episode' });
    assert.equal(advice.verdict, verdict);
    assert.equal(advice.groupId, 'a');
    assert.deepEqual(advice.segmentIds, ['a']);
    if (verdict === 'shorten_retry') assert.equal(advice.suggestedText, 'Gel.');
    if (verdict === 'adjust_style') assert.equal(advice.suggestedStyle, 'with urgency');
  }
  assert.equal(requests[0].model, 'test/audio-model');
  assert.equal(requests[0].usage.include, true);
  assert.deepEqual(requests[0].messages[0].content.slice(1), [
    { type: 'input_audio', input_audio: { format: 'mp3', data: dubAudio.data.toString('base64') } },
    { type: 'input_audio', input_audio: { format: 'wav', data: sourceAudio.data.toString('base64') } }
  ]);
  assert.equal(requests[1].messages[0].content.length, 2);
  assert.equal(ledger.length, 6);
  assert.ok(ledger.every((entry) => entry.op === 'audio-judge' && entry.costUsd === 0.001 && entry.projectId === 'episode'));
});

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dub68b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const groups = ['accept', 'shorten', 'ref', 'style', 'original', 'untouched'].map((id, index) =>
    group(id, index, {
      needsReview: true,
      reviewReason: 'needs-review',
      ...(id === 'untouched' ? { inputFingerprint: 'stale-fingerprint' } : {})
    }));
  const segments = groups.map(({ groupId, playStart, playEnd }) => ({
    id: groupId, start: playStart, end: playEnd, speaker: 'Airi', voice: 'nova',
    originalText: 'Source line', translatedText: 'Bu replik daha uzun.',
    dubFit: { status: 'fit' as const, tempo: 1, needsReview: true, reviewReason: 'needs-review' }
  }));
  const dubTrackPath = path.join(dir, 'dub.wav');
  const vocalPath = path.join(dir, 'vocal.wav');
  const wav = pcm16leToWavBuffer(Buffer.alloc(12 * 16000 * 2));
  fs.writeFileSync(dubTrackPath, wav);
  fs.writeFileSync(vocalPath, wav);
  const manifestPath = dubTrackPath + '.mix-manifest.json';
  fs.writeFileSync(manifestPath, JSON.stringify(groups));
  const request: AudioJudgeRequest = {
    projectId: 'test', duration: 12, dubTrackPath, vocalPath, segments,
    autoRepair: false, maxSuspectClips: 5, randomSpotCheckCount: 0
  };
  return { dir, request, groups, manifestPath };
}

function repairResponses(): Array<Partial<AudioJudgeAdvice>> {
  return [
    { verdict: 'accept' },
    { verdict: 'shorten_retry', suggestedText: 'Gel.' },
    { verdict: 'change_ref_retry' },
    { verdict: 'adjust_style', suggestedStyle: 'with quiet urgency' },
    { verdict: 'keep_original' }
  ];
}

test('DUB-68B report-only mode returns advice and plans without applying repairs or acceptance', async (t) => {
  const { request, manifestPath } = fixture(t);
  const initialManifest = fs.readFileSync(manifestPath, 'utf8');
  const { requests } = mockOpenRouter(t, repairResponses());
  const judged: string[] = [];
  const report = await runTwoTierAudioJudge(request, {
    onClipJudged: async ({ groupId }) => { judged.push(groupId); }
  }, async () => assert.fail('Report-only mode must skip regeneration'));

  assert.deepEqual(judged, ['accept', 'shorten', 'ref', 'style', 'original']);
  assert.equal(report.repairRounds, 0);
  assert.deepEqual(report.acceptedSegmentIds, []);
  assert.deepEqual(report.appliedSegmentUpdates, []);
  assert.ok(report.fitBySegmentId['accept'].needsReview);
  assert.equal(report.deferredSuspects[0].groupId, 'untouched');
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialManifest);
  assert.equal(requests[0].model, 'google/gemini-3.8-flash');
  for (const part of requests[0].messages[0].content.slice(1)) {
    assert.equal(part.input_audio?.format, 'wav');
    assert.equal(Buffer.from(part.input_audio!.data, 'base64').toString('ascii', 0, 4), 'RIFF');
  }
  assert.equal(JSON.parse(JSON.stringify(report)).advice.length, 5);
});

test('DUB-68B public entry point applies one targeted repair round and retains original-audio advice for approval', async (t) => {
  const { dir, request, groups } = fixture(t);
  mockOpenRouter(t, repairResponses());
  const regenerated: Array<{ text: string; style: string; refCount: number; forceStyle: boolean }> = [];
  let patchCount = 0;
  const ctx = {
    getProjectSubDir: () => dir, getSharedTtsCacheDir: () => dir,
    beginJob: () => new AbortController(), endJob: () => {}, emitProgress: () => {},
    runWithRateLimitRetry: (run: () => unknown) => run(),
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsSignature: () => ({ isFreeModel: false, cacheSalt: 'test' }),
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: true, maxAudioReferences: 1 }),
      synthesizeSpeech: async (text: string, _voice: string, file: string, _signal: AbortSignal, style: string,
        refs: unknown[], forceStyle: boolean) => {
        regenerated.push({ text, style, refCount: refs.length, forceStyle });
        fs.writeFileSync(file, Buffer.alloc(2048));
        return { fallbackUsed: false };
      }
    }
  } as unknown as DubbingContext;
  const deps = {
    findCachedUvrVocalPath: () => null, prepareSpeakerReferenceClips: async () => new Map(),
    resolveSegmentReferences: async () => ({ refs: [{ path: 'ref.wav' }], refHash: 'reference' })
  } as unknown as AudioMixDeps;
  const audioMix = new AudioMixService(ctx, deps);
  audioMix['prepareMixClips'] = async (clips) => clips.map((clip) => ({ ...clip, durationSec: 1 }));
  audioMix['patchDubTrackWithClips'] = async (_base, _clips, _windows, output) => {
    patchCount++;
    fs.copyFileSync(request.dubTrackPath, output);
  };
  audioMix['synthesizeTtsClip'] = async (_cache, temporary, _save, options, synthesize) => {
    const filePath = path.join(dir, `repair-${regenerated.length}.mp3`);
    temporary.add(filePath);
    const result = await synthesize(filePath, options.refs, {});
    return { ...result, filePath, rawDurationSec: 0.9 };
  };
  const service = Object.assign(Object.create(DubbingService.prototype), { audioMix }) as DubbingService;
  const report = await service.runAudioJudge({ ...request, autoRepair: true });

  assert.equal(report.repairRounds, 1);
  assert.equal(report.repairFailure, undefined);
  assert.equal(patchCount, 1);
  assert.deepEqual(regenerated.map(({ text, refCount, forceStyle }) => ({ text, refCount, forceStyle })), [
    { text: 'Gel.', refCount: 1, forceStyle: false },
    { text: request.segments[2].translatedText, refCount: 0, forceStyle: false },
    { text: request.segments[3].translatedText, refCount: 1, forceStyle: true }
  ]);
  assert.equal(regenerated[2].style, 'with quiet urgency');
  assert.deepEqual(report.appliedSegmentUpdates, [
    { id: 'shorten', translatedText: 'Gel.' },
    { id: 'ref', referenceMode: 'fixed' },
    { id: 'style', speakingStyle: 'with quiet urgency' }
  ]);
  assert.deepEqual(report.acceptedSegmentIds, ['accept']);
  assert.equal(report.fitBySegmentId['accept'].needsReview, false);
  assert.equal(report.fitBySegmentId['accept'].judgeAccepted, true);
  assert.equal(report.repairs[4].needsHuman, true);
  assert.equal(report.repairs[4].suggestedMarker, '[ORİJİNAL]');
  assert.equal(request.segments[4].translatedText, 'Bu replik daha uzun.');
  const newGroups = readDubMixManifest(report.dubTrackPath);
  assert.equal(newGroups.find(({ groupId }) => groupId === 'accept')?.judgeAccepted, true);
  assert.equal(readDubMixManifest(request.dubTrackPath).find(({ groupId }) => groupId === 'accept')?.needsReview, true);
  assert.deepEqual(newGroups.find(({ groupId }) => groupId === 'untouched'), groups[5]);
});

test('DUB-68B refuses marker substitution and ambiguous edits to a merged clip', (t) => {
  const { request } = fixture(t);
  const base = { groupId: 'accept', verdict: 'shorten_retry' as const, confidence: 0.99, reason: 'too long' };
  const plans = planAudioJudgeRepairs([
    { ...base, segmentIds: ['accept'], suggestedText: '[sighs] [ORİJİNAL]' },
    { ...base, segmentIds: ['accept', 'shorten'], suggestedText: 'Gel.' },
    { ...base, segmentIds: ['accept', 'shorten'], suggestedTextBySegmentId: { accept: 'Gel.', shorten: 'Bak.' } }
  ], request.segments);
  assert.ok(plans[0].needsHuman && plans[0].updates.length === 0);
  assert.ok(plans[1].needsHuman && plans[1].updates.length === 0);
  assert.deepEqual(plans[2].updates, [{ id: 'accept', translatedText: 'Gel.' }, { id: 'shorten', translatedText: 'Bak.' }]);
});

test('DUB-68B preserves the input when a repair falls back to previously rendered audio', async (t) => {
  const { request } = fixture(t);
  mockOpenRouter(t, [{ verdict: 'shorten_retry', suggestedText: 'Gel.' }]);
  const report = await runTwoTierAudioJudge({ ...request, autoRepair: true, maxSuspectClips: 1 }, {}, async () => ({
    dubTrackPath: 'failed.mp3', patchedExisting: true, synthesizedIds: ['accept'],
    fitBySegmentId: { accept: { status: 'fit', tempo: 1, reviewReason: 'tts-error-kept-previous' } }
  }));
  assert.equal(report.repairRounds, 1);
  assert.ok(report.repairFailure);
  assert.deepEqual(report.appliedSegmentUpdates, []);
  assert.equal(report.repairs[0].needsHuman, true);
  assert.equal(report.dubTrackPath, request.dubTrackPath);
});

test('DUB-68B cancellation stops adjudication before repair and reaches an in-flight model request', async (t) => {
  const { request, manifestPath } = fixture(t);
  const manifest = fs.readFileSync(manifestPath, 'utf8');
  const { requests } = mockOpenRouter(t, repairResponses());
  const controller = new AbortController();
  await assert.rejects(runTwoTierAudioJudge({ ...request, autoRepair: true }, {
    signal: controller.signal,
    onClipJudged: () => {
      controller.abort();
      return new Promise<void>(() => {});
    }
  }, async () => assert.fail('Cancellation must stop before repair')), { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifest);

  const [clip] = selectClipsForAudioJudge([group('a', 0)]).selected;
  const inFlight = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    inFlight.abort();
    init.signal?.throwIfAborted();
    return assert.fail('Expected the request signal to abort');
  });
  await assert.rejects(judgeClipWithAudioLlm({
    clip, dubAudio: { data: Buffer.from([1, 2]), format: 'mp3' }, signal: inFlight.signal
  }), { name: 'AbortError' });

  const repairAbort = new AbortController();
  mockOpenRouter(t, [{ verdict: 'change_ref_retry' }]);
  await assert.rejects(runTwoTierAudioJudge({ ...request, autoRepair: true, maxSuspectClips: 1 }, {
    signal: repairAbort.signal
  }, async (_req, opts) => {
    assert.equal(opts.signal, repairAbort.signal);
    repairAbort.abort();
    opts.signal?.throwIfAborted();
    return assert.fail('Expected the repair signal to abort');
  }), { name: 'AbortError' });
});
