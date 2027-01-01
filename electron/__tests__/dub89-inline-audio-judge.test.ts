import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AudioJudgeMode } from '../../shared/studio-presets';
import type { DecisionRequest, DecisionResponse } from '../modules/ai/decision-client.service';
import type { TtsReferenceEntry } from '../modules/ai/ai.types';
import { runTwoTierAudioJudge, type AudioJudgeVerdict } from '../modules/dubbing/audio-judge.service';
import { AudioMixService, readDubMixManifest, type AudioMixDeps } from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import { execFilePromise, type DubFitInfo, type SynthesizeDubRequest } from '../modules/dubbing/dubbing.types';
import {
  findOverlapIslands, InlineAudioJudgeJob, shouldInlineJudgeClip, verifyOverlapIslandsWithTempMix
} from '../modules/dubbing/inline-audio-judge.service';
import { PipelineOrchestratorService } from '../modules/dubbing/pipeline-orchestrator.service';
import { pcm16leToWavBuffer } from '../modules/dubbing/prosody-emotion.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

const fit: DubFitInfo = { status: 'fit', tempo: 1 };
const acceptedFit: DubFitInfo = { ...fit, judgeAccepted: true, needsReview: false };
const model = DEFAULT_STUDIO_SETTINGS.dubbing.openRouterDecisionModel;
const firstText = 'Bunu hiçbir zaman unutmayacağım.';
const shorterText = 'Unutmayacağım.';
const secondText = 'Yıllar geçse bile aynı kalacak.';

function folder(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'dub89-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function wav(path: string, sec: number, hz = 260): void {
  const pcm = Buffer.alloc(Math.round(sec * 16000) * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    const gain = Math.min(1, i / 320, (pcm.length / 2 - i) / 1600);
    pcm.writeInt16LE(Math.round(3400 * gain * Math.sin(i * hz * 2 * Math.PI / 16000)), i * 2);
  }
  writeFileSync(path, pcm16leToWavBuffer(pcm));
}

function decision(verdict: AudioJudgeVerdict = 'accept', clash = 0.04): Response {
  return Response.json({
    model,
    answers: {
      has_cut_ending: { type: 'noul', noul: 0.04 },
      has_foreign_leak: { type: 'noul', noul: 0.01 },
      has_overlap_clash: { type: 'noul', noul: clash },
      voice_match: { type: 'score', score: 3 },
      emotion_match: { type: 'score', score: 3 },
      verdict: { type: 'choice', choice: verdict, probabilities: { [verdict]: 0.91 } }
    }
  } satisfies DecisionResponse);
}

function decisionAudio(body: DecisionRequest): Buffer {
  assert.ok(Array.isArray(body.state));
  const audio = body.state.find((part) => typeof part === 'object' && part.type === 'input_audio');
  assert.ok(audio && typeof audio === 'object' && audio.type === 'input_audio');
  return Buffer.from(audio.input_audio.data, 'base64');
}

function router(t: TestContext, respond: (url: string, body: string) => Response | Promise<Response>): void {
  t.mock.method(ConfigService, 'get', () => 'sk-or-test');
  t.mock.method(usageLedger, 'record', () => {});
  t.mock.method(llmTraceService, 'record', () => {});
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => respond(url, String(init.body)));
}

function studio(t: TestContext, audioJudgeMode: AudioJudgeMode, continuity = false): void {
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: {
      ...DEFAULT_STUDIO_SETTINGS.dubbing, audioJudgeMode, voiceConsistencyCheck: false, asrVerification: 'off',
      ttsRefMode: continuity ? 'continuity-3ref' : 'fixed', ttsRefClipCount: 3
    }
  }));
}

type Line = SynthesizeDubRequest['segments'][number];
function line(id: string, start: number, translatedText: string, speaker = 'Roxy'): Line {
  return { id, start, end: start + 1.55, speaker, voice: 'nova', translatedText, speakingStyle: 'Neutral' };
}

function mixFixture(t: TestContext, synth?: (text: string, n: number) => { duration: number; hz: number }) {
  const dir = folder(t);
  const spoken: Array<{ text: string; style: string; force: boolean; refs: TtsReferenceEntry[] }> = [];
  const previousRefs: Array<{ text: string; audio: Buffer }> = [];
  const refModes: string[] = [];
  const cache = join(dir, 'cache');
  mkdirSync(cache);
  const capture = new AbortController();
  const svc = new AudioMixService({
    beginJob: () => capture,
    endJob: () => {},
    emitProgress: () => {},
    getProjectSubDir: () => dir,
    getSharedTtsCacheDir: () => cache,
    waitIfPaused: async () => {},
    isModerationError: () => false,
    isAbortError: () => false,
    runWithRateLimitRetry: (call: () => Promise<unknown>) => call(),
    runFfmpegSimple: async (args: string[], signal: AbortSignal) => {
      await execFilePromise('ffmpeg', ['-v', 'error', ...args], { signal, windowsHide: true });
    },
    probeAudioDuration: async (path: string) => {
      const { stdout } = await execFilePromise('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path
      ], { windowsHide: true });
      return Number(stdout);
    },
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsSignature: () => ({ isOpenRouter: true, isFreeModel: false, cacheSalt: 'mock' }),
      getActiveTtsReferenceCapability: async () => ({
        supportsAudioReference: true, maxAudioReferences: 3, supportsSpeed: false, supportsWordTimings: true
      }),
      synthesizeSpeech: async (
        text: string, _voice: string, path: string, _signal: AbortSignal, style: string, refs: TtsReferenceEntry[], force: boolean
      ) => {
        spoken.push({ text, style, force, refs });
        const { duration, hz } = synth?.(text, spoken.length) ?? { duration: 1.72, hz: 260 };
        wav(path, duration, hz);
        const words = text.split(' ');
        return {
          fallbackUsed: false,
          wordTimings: words.map((word, i) => ({
            word, start: (duration - 0.1) * i / words.length, end: (duration - 0.1) * (i + 1) / words.length
          }))
        };
      }
    }
  } as unknown as DubbingContext, {
    overlapSeparation: {} as AudioMixDeps['overlapSeparation'],
    findCachedUvrVocalPath: () => null,
    extractWaveform: async () => [],
    computeSpeechThreshold: () => 0.12,
    inspectMedia: async () => assert.fail('Unexpected media probe'),
    prepareSpeakerReferenceClips: async () => new Map([['roxy', ['fixed.wav']]]),
    resolveSegmentReferences: async (request) => {
      const mode = request.settings.ttsRefMode;
      refModes.push(mode);
      if (request.previousDub) {
        previousRefs.push({ text: request.previousDub.text, audio: readFileSync(request.previousDub.path) });
      }
      const refs = mode === 'fixed' ? ['fixed.wav'] : ['fixed.wav', 'line.wav'];
      if (request.previousDub) refs.push(request.previousDub.path);
      return {
        refs, refHash: [...refs.slice(0, 2), request.previousDub?.hash].join('|'), autoForceInstructions: false,
        fellBackFromPerLine: false, shortestRefSec: 2
      };
    }
  });
  return {
    dir, spoken, previousRefs, refModes,
    run: (segments: Line[]) => svc.synthesizeDub({ projectId: 'ep11', targetLang: 'tr', duration: 25, segments })
  };
}

test('DUB-92 hybrid judging skips clean short clips and screens flagged clips and continuity anchors', () => {
  const base = { translatedText: firstText, slotDurationSec: 1.799, fit };
  const flagged = [
    { fit: { ...fit, status: 'clipped' as const } },
    { fit: { ...fit, tempo: 1.251 } },
    { fit: { ...fit, trimmedSec: 0.051 } },
    { fit: { ...fit, tailWordRetentionRatio: 0.779 } },
    { fit: { ...fit, needsReview: true } },
    { trace: { voiceIdentityDrift: true } },
    { trace: { asrReason: 'foreign-language-leak' as const } },
    { trace: { acceptReason: 'fallback_anomalous' as const } },
    { trace: { asrCoverage: 0.779 } },
    { continuityAnchor: true }
  ];
  for (const option of flagged) {
    assert.equal(shouldInlineJudgeClip({ ...base, ...option, audioJudgeMode: 'off' }), false);
    assert.equal(shouldInlineJudgeClip({ ...base, ...option, audioJudgeMode: 'decision-hybrid' }), true);
  }
  assert.equal(shouldInlineJudgeClip({ ...base, audioJudgeMode: 'decision-hybrid' }), false);
  assert.equal(shouldInlineJudgeClip({ ...base, audioJudgeMode: 'decision-full-scan' }), true);
  for (const audioJudgeMode of ['off', 'decision-hybrid', 'decision-full-scan'] as const) {
    assert.equal(shouldInlineJudgeClip({ ...base, audioJudgeMode, translatedText: '[ORİJİNAL]', continuityAnchor: true }), false);
  }
});

test('DUB-89 keeps the existing continuity path in Off mode without inline calls', async (t) => {
  studio(t, 'off', true);
  const fixture = mixFixture(t);
  let requests = 0;
  router(t, () => { requests++; return decision(); });
  const result = await fixture.run([line('234', 0, firstText), line('235', 3, secondText)]);
  assert.equal(requests, 0);
  assert.equal(fixture.previousRefs.length, 1);
  assert.equal(result.inlineJudgeSummary, undefined);
  assert.equal(result.segmentUpdates, undefined);
});

for (const action of ['shorten_retry', 'change_ref_retry', 'adjust_style'] as const) {
  test(`DUB-89 applies one ${action} before the repaired continuity reference is used`, async (t) => {
    studio(t, 'decision-hybrid', true);
    const fixture = mixFixture(t, (_, attempt) => ({
      duration: attempt === 1 && action === 'shorten_retry' ? 4.2 : 1.72, hz: attempt === 1 ? 440 : 260
    }));
    let screens = 0;
    let flash = 0;
    router(t, (url, payload) => {
      if (url.endsWith('/chat/completions')) {
        flash++;
        assert.match(payload, /earlier audio screening findings/);
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          verdict: action, confidence: 0.95, reason: 'Repair',
          suggestedText: action === 'shorten_retry' ? shorterText : undefined,
          suggestedStyle: action === 'adjust_style' ? 'Relieved' : undefined
        }) } }] });
      }
      assert.ok(url.endsWith('/decisions'));
      screens++;
      const audio = decisionAudio(JSON.parse(payload));
      assert.equal(audio.readUInt32LE(24), 16000);
      if (screens === 1) {
        assert.equal(fixture.spoken.length, 1);
        if (action === 'shorten_retry') assert.ok(audio.length < 3 * 16000 * 2, 'Judge hears the capped WAV');
        return decision(action);
      }
      return decision();
    });
    const segments = [line('234', 0.15, firstText), line('235', 3.1, secondText)];
    const result = await fixture.run(segments);
    assert.equal(fixture.spoken.length, 3);
    assert.equal(screens, 3);
    assert.equal(flash, action === 'change_ref_retry' ? 0 : 1);
    assert.equal(fixture.previousRefs.length, 1);
    assert.equal(fixture.previousRefs[0].text, action === 'shorten_retry' ? shorterText : firstText);
    assert.equal(fixture.spoken[2].refs.length, 3);
    assert.ok(fixture.refModes.includes(action === 'change_ref_retry' ? 'fixed' : 'continuity-3ref'));
    if (action === 'change_ref_retry') assert.deepEqual(fixture.spoken[1].refs, ['fixed.wav']);
    if (action === 'adjust_style') {
      assert.equal(fixture.spoken[1].style, 'Relieved');
      assert.equal(fixture.spoken[1].force, true);
    }
    // Measure the promoted reference. Only the second attempt contains the 260 Hz tone.
    const promoted = join(fixture.dir, 'promoted.wav');
    writeFileSync(promoted, fixture.previousRefs[0].audio);
    const { stdout: pcm } = await execFilePromise('ffmpeg', [
      '-v', 'error', '-ss', '0.2', '-i', promoted, '-t', '0.1', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'
    ], { encoding: 'buffer' });
    const sampleCount = pcm.length / 2;
    let crossings = 0;
    for (let i = 1; i < sampleCount; i++) {
      if (pcm.readInt16LE((i - 1) * 2) < 0 && pcm.readInt16LE(i * 2) >= 0) crossings++;
    }
    assert.ok(crossings >= 25 && crossings <= 27, `Promoted audio has ${crossings} crossings per 100ms`);
    assert.deepEqual(result.segmentUpdates, action === 'shorten_retry' ? [{ id: '234', translatedText: shorterText }]
      : action === 'adjust_style' ? [{ id: '234', speakingStyle: 'Relieved' }] : []);
    assert.equal(result.inlineJudgeSummary?.repairedCount, 1);
    assert.equal(result.fitBySegmentId?.['234'].judgeAccepted, true);
    assert.equal(result.fitBySegmentId?.['234'].needsReview, false);
    assert.deepEqual(readDubMixManifest(result.dubTrackPath).map((group) => group.judgeAccepted), [true, true]);

    const report = await runTwoTierAudioJudge({
      ...result, projectId: 'ep11', segments, duration: 25, autoRepair: false, audioJudgeMode: 'decision-full-scan'
    });
    assert.equal(report.selected.length, 0);
    assert.equal(screens, 3, 'Stage 5 does not bill accepted clips again');
  });
}

test('DUB-92 shares the Flash limit across queued clips and still handles direct Decision 2 actions', async (t) => {
  studio(t, 'decision-full-scan');
  const filePath = join(folder(t), 'clip.wav');
  wav(filePath, 1);
  const job = new InlineAudioJudgeJob({ audioJudgeMode: 'decision-full-scan', maxFlashEscalations: 1 });
  t.after(() => job.close());

  let flashCalls = 0;
  const screenings: AudioJudgeVerdict[] = ['shorten_retry', 'adjust_style', 'needs_human', 'accept', 'change_ref_retry', 'keep_original'];
  router(t, (url) => {
    if (url.endsWith('/decisions')) {
      const verdict = screenings.shift();
      assert.ok(verdict);
      return decision(verdict);
    }
    assert.ok(url.endsWith('/chat/completions'));
    flashCalls++;
    return Response.json({ choices: [{ message: { content: '{"verdict":"accept","confidence":0.96,"reason":"Clean"}' } }] });
  });

  const group = (ids: string[]) => ({
    clips: ids.map((id) => ({ segmentIds: [id], startMs: 0, fit: { ...fit } })),
    lines: ids.map((id) => line(id, 0, firstText)),
    render: async () => ({ filePath, durationSec: 1 })
  });
  const uncertain = (await Promise.all(['1', '2', '3'].map((id) => job.enqueue(group([id]))))).flat();
  assert.equal(uncertain.filter(({ verdict }) => verdict.action === 'accept').length, 1);
  assert.equal(uncertain.filter(({ verdict }) =>
    verdict.action === 'needs_human' && verdict.reason.includes('çağrı sınırına')).length, 2);

  const direct = await job.enqueue(group(['4', '5', '6']));
  assert.deepEqual(direct.map(({ verdict }) => verdict.action), ['accept', 'change_ref_retry', 'needs_human']);
  assert.deepEqual(direct[2].verdict, { action: 'needs_human', reason: 'Decision 2 orijinal sesi önerdi. İnsan onayı gerekiyor.' });
  assert.equal(flashCalls, 1);
  assert.equal(job.summary.screenedCount, 6);
  assert.equal(job.summary.fastAcceptedCount, 1);
});

test('DUB-89 full scan queues three background calls and repairs before mixing', { timeout: 20000 }, async (t) => {
  studio(t, 'decision-full-scan');
  const threeStarted = Promise.withResolvers<void>();
  const allSynthesized = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = mixFixture(t, (_, attempt) => {
    if (attempt === 5) allSynthesized.resolve();
    return { duration: 1.72, hz: 260 };
  });
  let decisions = 0;
  let inFlight = 0;
  let peak = 0;
  router(t, async (url, payload) => {
    assert.ok(url.endsWith('/decisions'));
    const call = ++decisions;
    peak = Math.max(++inFlight, peak);
    if (call === 3) threeStarted.resolve();
    await release.promise;
    inFlight--;
    const body = JSON.parse(payload) as DecisionRequest;
    assert.ok(Array.isArray(body.state));
    const first = JSON.parse(String(body.state[0]).split('\n').at(-1)!).lines[0];
    return decision(first.id === '234' && first.translatedText === firstText && call <= 5 ? 'change_ref_retry' : 'accept');
  });

  const segments = [line('234', 0, firstText), ...Array.from({ length: 4 }, (_, index) =>
    line(String(235 + index), 4 + index * 4, `Sonraki cümle numara ${index}.`))];
  const dubbing = fixture.run(segments);
  try {
    await Promise.race([
      Promise.all([threeStarted.promise, allSynthesized.promise]),
      dubbing.then(() => assert.fail('Synthesis completed with three calls still blocked'))
    ]);
    assert.equal(decisions, 3);
    assert.equal(fixture.spoken.length, 5);
  } finally {
    release.resolve();
  }
  const result = await dubbing;
  assert.equal(peak, 3);
  assert.equal(fixture.spoken.length, 6);
  assert.equal(fixture.spoken[5].text, firstText);
  assert.equal(result.inlineJudgeSummary?.screenedCount, 5);
  assert.equal(result.inlineJudgeSummary?.repairedCount, 1);
  assert.ok(readDubMixManifest(result.dubTrackPath).every((group) => group.judgeAccepted));
});

test('DUB-89 disables inline Decisions after an unsupported-audio HTTP 400', async (t) => {
  studio(t, 'decision-hybrid', true);
  const fixture = mixFixture(t);
  let requests = 0;
  router(t, (url) => {
    requests++;
    assert.ok(url.endsWith('/decisions'));
    return Response.json({ error: { message: 'This model does not support input audio' } }, { status: 400 });
  });
  const result = await fixture.run([line('234', 0, firstText), line('235', 3, secondText)]);
  assert.equal(requests, 1);
  assert.equal(result.inlineJudgeSummary?.skippedUnsupportedAudio, true);
  assert.equal(fixture.previousRefs.length, 0);
  assert.equal(result.synthesizedIds.length, 2);
  assert.ok(readFileSync(result.dubTrackPath).length > 0);
});

test('DUB-89 flags keep-original advice for review and keeps the rendered dub out of continuity refs', async (t) => {
  studio(t, 'decision-hybrid', true);
  const fixture = mixFixture(t);
  let screens = 0;
  router(t, (url) => {
    assert.ok(url.endsWith('/decisions'));
    return decision(++screens === 1 ? 'keep_original' : 'accept');
  });
  const result = await fixture.run([line('234', 0, firstText), line('235', 3, secondText)]);
  assert.equal(screens, 2);
  assert.equal(fixture.spoken.length, 2);
  assert.equal(fixture.previousRefs.length, 0);
  assert.deepEqual(result.segmentUpdates, []);
  assert.deepEqual(result.synthesizedIds, ['234', '235']);
  const first = readDubMixManifest(result.dubTrackPath)[0];
  assert.equal(first.needsReview, true);
  assert.match(first.reviewReason!, /İnsan onayı/);
});

test('DUB-89 caps islands at five clips and twelve windows and excludes originals and same-speaker pairs', () => {
  const a = { speaker: 'Roxy', playStart: 0, playEnd: 1 };
  const b = { speaker: 'Rudeus', playStart: 0.75, playEnd: 2 };
  assert.deepEqual(findOverlapIslands([a, b]), [[a, b]]);
  assert.deepEqual(findOverlapIslands([a, { ...b, speaker: ' roxy ' }]), []);
  assert.deepEqual(findOverlapIslands([a, { ...b, translatedText: '[ORİJİNAL]' }]), []);

  const dense = Array.from({ length: 12 }, (_, index) => ({ ...a, speaker: String(index) }));
  assert.deepEqual(findOverlapIslands(dense).map((island) => island.length), [5, 5, 2]);
  const disjoint = Array.from({ length: 13 }, (_, index) => [a, b].map((clip) => ({
    ...clip, playStart: clip.playStart + 3 * index, playEnd: clip.playEnd + 3 * index
  }))).flat();
  assert.equal(findOverlapIslands(disjoint).length, 12);
});

test('DUB-89 measures an overlap island with the instrumental bed and rechecks one ducked voice', async (t) => {
  const dir = folder(t);
  const specs = [
    { id: '234', speaker: 'Roxy', start: 3.0, end: 6.2, volume: 1 },
    { id: '235', speaker: 'Rudeus', start: 4.0, end: 5.0, volume: 0.5 },
    { id: '236', speaker: 'Elinalise', start: 5.2, end: 6.9, volume: 1 }
  ];
  const clips = specs.map(({ id, speaker, start, end, volume }) => {
    const filePath = join(dir, id + '.wav');
    wav(filePath, end - start);
    return { filePath, speaker, segmentIds: [id], playStart: start, playEnd: end, volume, fit: { ...acceptedFit } };
  });
  const music = join(dir, 'instrumental.wav');
  const vocal = join(dir, 'vocal.wav');
  wav(music, 9, 170);
  wav(vocal, 9, 340);
  let calls = 0;
  let persistent = false;
  router(t, (url, payload) => {
    assert.ok(url.endsWith('/decisions'));
    const body = JSON.parse(payload) as DecisionRequest;
    assert.deepEqual(Object.keys(body.questions), ['has_overlap_clash', 'has_cut_ending', 'has_foreign_leak', 'voice_match']);
    assert.equal((body.state as unknown[]).length, 4, 'includes source vocal');
    const paths = readdirSync(dir).filter((name) => name.startsWith('temp_overlap_island_'));
    assert.equal(paths.length, 1);
    const audio = decisionAudio(body);
    assert.deepEqual(readFileSync(join(dir, paths[0])), audio);
    assert.equal(audio.readUInt32LE(24), 16000);
    assert.equal(audio.readUInt16LE(22), 1);
    assert.ok(audio.subarray(100, 1200).some((byte) => byte !== 0), 'instrumental is audible in the lead-in');
    const call = ++calls;
    return decision('accept', persistent || call === 1 ? 0.82 : 0.10);
  });
  assert.deepEqual(findOverlapIslands([clips[1], clips[2]]), []);
  assert.deepEqual(findOverlapIslands(clips).map((island) => island.length), [3]);
  const empty = await verifyOverlapIslandsWithTempMix({ clips: [clips[1], clips[2]], workDir: dir });
  assert.equal(empty.overlapIslandsChecked, 0);
  assert.equal(calls, 0);
  const result = await verifyOverlapIslandsWithTempMix({ clips, workDir: dir, instrumentalPath: music, vocalPath: vocal });
  assert.equal(result.overlapIslandsChecked, 1);
  assert.equal(result.overlapIslandsAdjusted, 1);
  assert.deepEqual(result.segmentUpdates, [{ id: '235', volume: 0.36 }]);
  assert.deepEqual(clips.map((clip) => clip.volume), [1, 0.36, 1]);
  assert.deepEqual(clips[1].fit, acceptedFit);
  assert.equal(calls, 2);
  assert.equal(readdirSync(dir).some((name) => name.startsWith('temp_overlap_island_')), false);

  persistent = true;
  await verifyOverlapIslandsWithTempMix({ clips, workDir: dir, instrumentalPath: music, vocalPath: vocal });
  assert.equal(calls, 4);
  assert.deepEqual(clips[1].fit, { ...fit, judgeAccepted: false, needsReview: true, reviewReason: 'overlap-clash' });
  assert.equal(readdirSync(dir).some((name) => name.startsWith('temp_overlap_island_')), false);
});

test('DUB-89 checkpoints inline updates and the summary when Dub completes', async (t) => {
  const dir = folder(t);
  const brief = {
    episodeSummary: '', characters: [], scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
  };
  const original = { id: '234', translatedText: firstText, speakingStyle: 'Neutral', speaker: 'Roxy', speakerReason: '', voice: 'nova' };
  const updated = { ...original, translatedText: shorterText, speakingStyle: 'Relieved', volume: 0.36 };
  const summary = {
    screenedCount: 5, fastAcceptedCount: 3, repairedCount: 1, overlapIslandsChecked: 1, overlapIslandsAdjusted: 1
  };
  const finished = Promise.withResolvers<void>();
  const service = new PipelineOrchestratorService({
    projectDirectory: () => dir, runRecon: async () => brief,
    runCombined: async () => ({ episodeBrief: brief, lines: [original], speakerChangedIds: [] }),
    runDub: async () => ({
      dubTrackPath: 'dub.mp3', synthesizedIds: [original.id], inlineJudgeSummary: summary,
      segmentUpdates: [{ id: original.id, translatedText: updated.translatedText, speakingStyle: updated.speakingStyle, volume: updated.volume }]
    }),
    runDubFeedbackRepair: async () => assert.fail('Autopilot should complete after Dub'),
    onUpdated: (state) => { if (state.status === 'completed' || state.status === 'error') finished.resolve(); },
    appendSeriesNote: () => {}
  });
  service.startUnifiedPipeline({
    projectId: 'ep11', duration: 2, mode: 'autopilot', sourceLang: 'en', targetLang: 'tr',
    segments: [{ id: original.id, start: 0, end: 2, text: 'I will never forget this.' }]
  });
  await finished.promise;
  const state = service.getPipelineState('ep11');
  assert.equal(state?.status, 'completed', state?.error);
  assert.deepEqual(state?.output?.lines, [updated]);
  assert.deepEqual(state?.output?.dub?.inlineJudgeSummary, summary);
  assert.equal(state?.judgeReport, undefined);
  assert.ok(state?.activityLog?.some(({ message }) => message.includes('5 tarandı · 3 hızlı onay · 1 onarım · 1 çakışma grubu, 1 ayar')));
  const stored = JSON.parse(readFileSync(join(dir, 'pipeline-checkpoint.json'), 'utf8'));
  assert.deepEqual(stored.output.lines, [updated]);
});
