import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SceneFrameVerificationMode } from '../../shared/studio-presets';
import type { CombinedBatchItem, CombinedLineResult, TranslationContextWindow, TranslationInputItem } from '../modules/ai/ai.types';
import type { DecisionCallOptions, DecisionResponse } from '../modules/ai/decision-client.service';
import { CombinedPipelineService } from '../modules/dubbing/combined-pipeline.service';
import { createCastNameResolver, type DiarizationService } from '../modules/dubbing/diarization.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import { runEpisodeRecon, type EpisodeBrief, type EpisodeReconChatRequest } from '../modules/dubbing/episode-recon.service';
import { PipelineOrchestratorService } from '../modules/dubbing/pipeline-orchestrator.service';
import { pcm16leToWavBuffer } from '../modules/dubbing/prosody-emotion.service';
import {
  selectUncertainGroupsForFrameVerification, selectUncertainLinesForFrameVerification,
  verifyGroupSpeakerWithDecision2, verifyLineSpeakerWithDecision2,
  type SceneSpeakerVerifierDeps, type SceneVerificationCast
} from '../modules/dubbing/scene-speaker-verifier.service';
import { captureSceneFrames, type CaptureSceneFramesOptions } from '../modules/dubbing/video-frame-capture.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, DEFAULT_TRANSLATION_RULES } from '../services/config.service';
import { GptService } from '../services/gpt.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

const paul = 'Paul Greyrat';
const roxy = 'Roxy Migurdia';
const elinalise = 'Elinalise Dragonroad';
const eris = 'Eris Greyrat';
const rudeus = 'Rudeus Greyrat';
const child = `Child ${rudeus}`;
const adult = `Adult ${rudeus}`;
const brief: EpisodeBrief = {
  episodeSummary: 'Two travelers appear before a letter is read. Later a boy apologizes.',
  characters: [
    { canonicalName: paul, voiceAgeMode: 'single' },
    { canonicalName: eris, voiceAgeMode: 'single' },
    { canonicalName: rudeus, voiceAgeMode: 'dual' }
  ],
  scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
};
const wikiCast: SceneVerificationCast[] = [
  { name: paul, aliases: ['Paul'], ageGroup: 'adult', gender: 'male', preferredVoice: 'onyx' },
  { name: eris, aliases: ['Eris'], ageGroup: 'teen', gender: 'female', preferredVoice: 'shimmer' },
  { name: rudeus, aliases: ['Rudy', 'Rudeus'], ageGroup: 'varies', gender: 'male' },
  { name: roxy, aliases: ['Roxy'], ageGroup: 'adult', gender: 'female', preferredVoice: 'nova' },
  { name: elinalise, aliases: ['Elinalise'], ageGroup: 'adult', gender: 'female', preferredVoice: 'coral' }
];
const canonicalName = createCastNameResolver(wikiCast);
const syntheticFrames = async ({ timestampsSec }: CaptureSceneFramesOptions) => timestampsSec.map((timestampSec) => ({
  timestampSec, path: 'synthetic.jpg', buffer: Buffer.from('synthetic JPEG scene evidence'), mimeType: 'image/jpeg' as const
}));
const shot = { start: 15, end: 17, text: 'Who is there?' };
const briefReply = () => ({ role: 'assistant' as const, content: JSON.stringify(brief) });
const frameRequest = (id: string, timestampsSec: number[]) => ({
  id, type: 'function' as const, function: { name: 'request_scene_frames', arguments: JSON.stringify({
    timestampsSec, reason: 'Check the unnamed character in the opening scene.'
  }) }
});

async function tempFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dub81-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('Recon exposes the optional tool and never captures or sends images without a tool call', async () => {
  const result = await runEpisodeRecon({ segments: [shot] }, {
    captureSceneFrames: async () => assert.fail('No capture requested'),
    chat: async ({ tools, messages }) => {
      assert.deepEqual(tools?.map(({ function: fn }) => fn.name), ['search_ln', 'lookup_wiki', 'request_scene_frames']);
      assert.ok(messages.every(({ content }) => typeof content === 'string'));
      assert.match(String(messages[0].content), /unnamed speakers in opening scenes/);
      assert.match(String(messages[0].content), /Separate who is visible on screen from who is actually speaking/);
      return briefReply();
    }
  });
  assert.deepEqual(result.frameCaptureTrace, []);
});

test('Recon sends tool metadata before low-detail images and caps total captures across tool calls', async () => {
  const requests: EpisodeReconChatRequest[] = [];
  const captured: number[][] = [];
  const result = await runEpisodeRecon({
    segments: [0, 1, 2, 3, 10, 11].map((start) => ({ start, end: start + 0.9, text: 'Who is there?' }))
  }, {
    captureSceneFrames: async (timestampsSec, reason) => {
      assert.match(reason, /Check the unnamed character/);
      captured.push(timestampsSec);
      return syntheticFrames({ videoPath: 'test.mp4', timestampsSec });
    },
    chat: async (request) => {
      requests.push(request);
      if (requests.length === 1) return { role: 'assistant', content: null, tool_calls: [
        frameRequest('frames-first', [-1, 1, 1, 2, 3, 4]), frameRequest('frames-next', [10, 11, 12])
      ] };
      return briefReply();
    }
  });
  assert.deepEqual(captured, [[0, 1, 2, 3], [10, 11]]);
  const messages = requests[1].messages;
  assert.deepEqual(messages.slice(-3).map(({ role }) => role), ['tool', 'tool', 'user']);
  assert.ok(messages.every((message) => message.role !== 'tool' || !message.content.includes('base64')));
  const parts = messages.at(-1)?.content;
  assert.ok(Array.isArray(parts));
  const images = parts.filter((part) => part.type === 'image_url');
  assert.equal(images.length, 6);
  assert.ok(images.every(({ image_url }) => image_url.url.startsWith('data:image/jpeg;base64,') && image_url.detail === 'low'));
  assert.deepEqual(result.frameCaptureTrace?.map(({ timestampsSec, status, capturedCount }) =>
    [timestampsSec, status, capturedCount]), [[[0, 1, 2, 3], 'captured', 4], [[10, 11], 'captured', 2]]);
});

test('Recon discards rejected images, disables repeated frame requests, and retries with text', async () => {
  const requests: EpisodeReconChatRequest[] = [];
  const result = await runEpisodeRecon({ segments: [shot] }, {
    captureSceneFrames: (timestampsSec) => syntheticFrames({ videoPath: 'test.mp4', timestampsSec }),
    chat: async (request) => {
      requests.push(request);
      if (requests.length === 1) return { role: 'assistant', content: null, tool_calls: [frameRequest('frames', [16])] };
      if (requests.length === 2) throw new Error('openrouter (404): No endpoints found for image input');
      assert.ok(request.messages.every(({ content }) => !Array.isArray(content)));
      assert.ok(!request.tools?.some(({ function: fn }) => fn.name === 'request_scene_frames'));
      assert.match(String(request.messages.at(-1)?.content), /vision_unsupported/);
      return briefReply();
    }
  });
  assert.equal(requests.length, 3);
  assert.equal(result.episodeSummary, brief.episodeSummary);
  assert.deepEqual(result.frameCaptureTrace?.map(({ status, capturedCount }) => [status, capturedCount]), [['vision_unsupported', 1]]);
});

test('Recon keeps going when an on-demand capture fails', async () => {
  let callCount = 0;
  const result = await runEpisodeRecon({ segments: [shot] }, {
    captureSceneFrames: async () => { throw new Error('ffmpeg unavailable'); },
    chat: async ({ messages }) => {
      if (!callCount++) return { role: 'assistant', content: null, tool_calls: [frameRequest('frames', [16])] };
      assert.equal(messages.at(-1)?.role, 'tool');
      assert.match(String(messages.at(-1)?.content), /unavailable/);
      return briefReply();
    }
  });
  assert.equal(result.frameCaptureTrace?.[0].status, 'unavailable');
  assert.equal(result.frameCaptureTrace[0].capturedCount, 0);
});

test('Recon chat sends its image but stores only a compact image marker in the trace', async (t) => {
  t.mock.method(ConfigService, 'get', (key: string) => key === 'aiProvider' ? 'openrouter'
    : key === 'openRouterToken' ? 'sk-or-v1-mock' : undefined);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  t.mock.method(usageLedger, 'record', () => {});
  const trace = t.mock.method(llmTraceService, 'record', (_entry: Parameters<typeof llmTraceService.record>[0]) => {});
  const url = 'data:image/jpeg;base64,c2VjcmV0LWltYWdl';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(JSON.parse(String(init.body)).messages[2].content[1].image_url.url, url);
    return Response.json({ choices: [{ message: briefReply() }] });
  });
  await new GptService().requestEpisodeReconChat({ messages: [
    { role: 'system', content: 'Prepare a brief.' }, { role: 'user', content: 'Episode credits.' },
    { role: 'user', content: [{ type: 'text', text: 'Frame at 16s' }, { type: 'image_url', image_url: { url, detail: 'low' } }] }
  ] });
  const payload = trace.mock.calls[0].arguments[0].userPayload;
  assert.match(payload ?? '', /Episode credits.\nFrame at 16s\n\[image omitted\]/);
  assert.ok(!JSON.stringify(trace.mock.calls[0].arguments[0]).includes('c2VjcmV0LWltYWdl'));
});

function detectedLine(id: string, speaker: string, voice: string, reason = 'Dialogue assignment.'): CombinedLineResult {
  return { id, speaker, voice, speakerReason: reason, speakingStyle: 'Speak naturally.', translatedText: 'Bu bir test repliğidir.' };
}

function decisionResult(speaker: string, runnerUp: string, settings: {
  offscreen?: number; confidence?: number; probability?: number; sameSpeaker?: number | 'refusal';
} = {}): DecisionResponse {
  const { offscreen = 0.06, confidence = 0.94, probability = 0.9, sameSpeaker } = settings;
  return { model: 'google/gemini-decision-2', answers: {
    is_offscreen_or_narration: { type: 'noul', noul: offscreen },
    visible_matches_speaker: { type: 'noul', noul: offscreen >= 0.65 ? 0.1 : 0.93 },
    speaker: { type: 'choice', choice: speaker, confidence, probabilities: { [speaker]: probability, [runnerUp]: 1 - probability } },
    ...(sameSpeaker !== undefined && { all_lines_same_speaker: sameSpeaker === 'refusal'
      ? { type: 'refusal' as const } : { type: 'noul' as const, noul: sameSpeaker } })
  } };
}

test('Combined ep11 retries the live low-continuity opening and apology individually and protects Paul’s letter', async (t) => {
  const directory = await tempFixture(t);
  const sourceFilePath = join(directory, 'ep11.mp4');
  const referencePath = join(directory, 'roxy.jpg');
  await writeFile(sourceFilePath, 'synthetic fixture');
  await writeFile(referencePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  let mode: SceneFrameVerificationMode = 'off';
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS, speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker, sceneFrameVerification: mode }
  }));
  t.mock.method(ConfigService, 'getTranslationRules', () => DEFAULT_TRANSLATION_RULES);

  const segments = Array.from({ length: 210 }, (_, index) => {
    const n = index + 1;
    const start = n >= 201 ? 1071 + (n - 201) * 3 : n < 35 ? 27 + n * 4 : 163 + (n - 35) * 5;
    return { id: `subtitle-${n}`, start, end: start + (n === 203 ? 3 : 2.5),
      text: n >= 201 && n <= 205 ? 'I am sorry about earlier.' : 'This is dialogue.' };
  });
  const analyzed = new Map<string, CombinedLineResult>();
  const hints = new Map<string, Pick<CombinedBatchItem, 'pitchHz' | 'audioGenderHint' | 'matchedSpeaker' | 'clusterId'>>();
  for (const { id } of segments) {
    const n = Number(id.split('-').at(-1));
    if (n >= 2 && n <= 5) {
      analyzed.set(id, detectedLine(id, n === 4 ? eris : paul, n === 4 ? 'shimmer' : 'onyx', 'Probably a traveler.'));
      hints.set(id, { pitchHz: 236, audioGenderHint: 'female', clusterId: n >= 4 ? 'opening-roxy-2' : undefined });
    } else if (n === 8) {
      analyzed.set(id, detectedLine(id, child, 'nova', 'Possibly Rudeus in the opening.'));
      hints.set(id, { pitchHz: 215, audioGenderHint: 'female' });
    } else if (n >= 12 && n <= 35) {
      analyzed.set(id, detectedLine(id, paul, 'onyx', 'Paul reads his letter in voice-over.'));
      hints.set(id, { pitchHz: 122, audioGenderHint: 'male', matchedSpeaker: paul });
    } else if (n >= 201 && n <= 205) {
      analyzed.set(id, detectedLine(id, eris, 'shimmer', 'An apology in the exchange.'));
      hints.set(id, { pitchHz: 224, audioGenderHint: 'female', matchedSpeaker: child, clusterId: 'apology' });
    } else if (n === 210) {
      analyzed.set(id, detectedLine(id, adult, 'echo'));
      hints.set(id, { pitchHz: 121, audioGenderHint: 'male' });
    } else {
      analyzed.set(id, detectedLine(id, eris, 'shimmer'));
      hints.set(id, { pitchHz: 223, audioGenderHint: 'female' });
    }
  }
  const deltaCalls: string[] = [];
  const decisions: DecisionCallOptions[] = [];
  const captured: number[][] = [];
  const audioIds: string[] = [];
  const ctx = {
    cleanSubtitleText: (text: string) => text, beginJob: () => new AbortController(), endJob: () => {},
    waitIfPaused: async () => {}, emitProgress: () => {}, runWithRateLimitRetry: (fn: () => unknown) => fn(),
    seriesBrainService: {
      getSeries: () => ({ notes: '' }), buildAnimeCastContext: () => wikiCast,
      searchWiki: (_seriesId: string, name: string) => name === roxy ? [{ title: roxy, refImagePath: referencePath }] : []
    },
    gptService: {
      setActiveUsageContext: () => {},
      analyzeAndTranslateCombinedBatch: async (items: CombinedBatchItem[]) => items.map(({ id }) => analyzed.get(id)!),
      translateBatch: async (items: TranslationInputItem[], _source: string, _target: string,
        _signal: AbortSignal, context: TranslationContextWindow) => {
        if (context.speakerRefresh) deltaCalls.push(...items.map(({ id }) => id));
        return Object.fromEntries(items.map(({ id }) => [id, 'Düzeltilmiş test repliği.']));
      }
    }
  } as unknown as DubbingContext;
  const diarization = {
    saveClusterVoiceprints: () => {},
    prepareEpisodeAcoustics: async () => ({ diarization: null, enriched: segments.map((segment) => ({
      ...segment, ...hints.get(segment.id)
    })) })
  } as unknown as Pick<DiarizationService, 'prepareEpisodeAcoustics' | 'saveClusterVoiceprints'>;
  const pipeline = new CombinedPipelineService(ctx, diarization, {
    captureFrames: async (options) => { captured.push([...options.timestampsSec]); return syntheticFrames(options); },
    extractAudio: async (items) => new Map(items.map(({ id }) => {
      audioIds.push(id);
      return [id, pcm16leToWavBuffer(Buffer.alloc(2400))];
    })),
    requestDecision: async (options) => {
      decisions.push(options);
      const id = options.segmentIds?.[0] ?? '';
      const n = Number(id.split('-').at(-1));
      const target = n === 12 ? eris : n <= 5 ? roxy : n === 8 ? elinalise : child;
      const isGroup = (options.segmentIds?.length ?? 0) > 1;
      assert.equal(options.model, 'google/gemini-decision-2');
      assert.deepEqual(Object.keys(options.questions), ['is_offscreen_or_narration', 'visible_matches_speaker', 'speaker',
        ...(isGroup ? ['all_lines_same_speaker'] : [])]);
      const question = options.questions['speaker'];
      assert.equal(question.type, 'choice');
      assert.ok(question.criteria[target]);
      assert.ok(question.criteria['unknown']);
      assert.ok(Array.isArray(options.state));
      assert.ok(options.state.some((part) => typeof part !== 'string' && part.type === 'input_audio' &&
        Buffer.from(part.input_audio.data, 'base64').toString('ascii', 0, 4) === 'RIFF'));
      const refLabel = options.state.indexOf(`Character reference image for ${roxy}:`);
      assert.ok(refLabel >= 0);
      assert.deepEqual(options.state[refLabel + 1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==', detail: 'low' } });
      const previous = analyzed.get(id)!.speaker;
      const sameSpeaker = isGroup ? (n === 4 ? 0.452 : n === 201 ? 0.117 : 0.97) : undefined;
      const confidence = n === 4 ? 0.909 : n >= 201 ? 0.659 : 0.94;
      return decisionResult(target, previous, { offscreen: n === 12 ? 0.96 : 0.04, sameSpeaker, confidence });
    }
  });
  const apologyScene = { startSec: 1070, endSec: 1086, title: 'Apology', presentCharacters: [eris, child] };
  const request = { sourceFilePath, sourceLang: 'ja', targetLang: 'tr', seriesId: 'test-series',
    episodeBrief: { ...brief, scenes: [apologyScene] },
    userFeedbackNotes: ['Recheck #12 against the frames.'], segments };
  const off = await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.equal(off.frameVerificationTrace, undefined);
  assert.deepEqual(captured, []);
  assert.equal(decisions.length, 0);
  assert.deepEqual(deltaCalls, []);
  assert.deepEqual(off.lines.slice(1, 5).map(({ speaker }) => speaker), [paul, paul, eris, paul]);
  assert.equal(off.lines[7].speaker, child);
  assert.ok(off.lines.slice(200, 205).every(({ speaker }) => speaker === eris));

  mode = 'decision-hybrid';
  const on = await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.equal(captured.length, 10);
  assert.equal(decisions.length, 10);
  const openingIds = ['subtitle-4', 'subtitle-5'];
  const openingCalls = decisions.filter(({ segmentIds }) => segmentIds?.some((id) => openingIds.includes(id)));
  assert.deepEqual(openingCalls.map(({ segmentIds }) => segmentIds), [openingIds, ['subtitle-5'], ['subtitle-4']]);
  assert.match(openingCalls[0].questions['all_lines_same_speaker'].instructions, /Ignore prior speaker labels/);
  assert.ok(Array.isArray(openingCalls[0].state));
  const openingState = JSON.parse(String(openingCalls[0].state[0]));
  assert.ok(openingState.targetLines.every((line: Record<string, unknown>) => !('currentSpeaker' in line) && !('currentReason' in line)));
  assert.ok(openingState.nearbyDialogue.every((line: Record<string, unknown>) => !('speaker' in line)));
  const apologyIds = [201, 202, 203, 204, 205].map((n) => `subtitle-${n}`);
  const [apologyDecision, ...extraApologyDecisions] = decisions.filter(({ segmentIds }) => segmentIds?.some((id) => apologyIds.includes(id)));
  assert.deepEqual(extraApologyDecisions.map(({ segmentIds }) => segmentIds), [['subtitle-203'], ['subtitle-201'], ['subtitle-202']]);
  assert.deepEqual(apologyDecision.segmentIds, apologyIds);
  assert.deepEqual(audioIds.filter((id) => apologyIds.includes(id)), ['subtitle-203', 'subtitle-201', 'subtitle-202']);
  assert.ok(Array.isArray(apologyDecision.state));
  const apologyState = JSON.parse(String(apologyDecision.state[0]));
  assert.equal(apologyState.scene.title, 'Apology');
  assert.deepEqual(apologyState.targetLines.map(({ id, startSec, endSec, text }: Record<string, unknown>) =>
    ({ id, startSec, endSec, text })), segments.slice(200, 205).map(({ id, start, end, text }) =>
    ({ id, startSec: start, endSec: end, text })));
  assert.ok(apologyState.nearbyDialogue.length > 0);
  assert.deepEqual(on.lines.slice(1, 5).map(({ speaker, voice }) => [speaker, voice]), Array.from({ length: 4 }, () => [roxy, 'nova']));
  assert.equal(on.lines[7].speaker, elinalise);
  assert.equal(on.lines[7].voice, 'coral');
  assert.ok(on.lines.slice(200, 203).every(({ speaker, voice }) => speaker === child && voice === 'nova'));
  assert.ok(on.lines.slice(203, 205).every(({ speaker }) => speaker === eris));
  assert.ok(on.lines.slice(11, 35).every(({ speaker }) => speaker === paul));
  const trace = new Map(on.frameVerificationTrace?.map((record) => [record.segmentId, record]));
  assert.equal(trace.size, 11);
  const lineTwo = trace.get('subtitle-2')!;
  assert.deepEqual(lineTwo.timestampsSec, [35.1, 40.25, 41.4]);
  assert.equal(lineTwo.previousSpeaker, paul);
  assert.equal(lineTwo.verifiedSpeaker, roxy);
  assert.equal(lineTwo.changed, true);
  assert.match(on.lines[1].speakerReason, /Sahne karesi doğrulaması/);
  assert.equal(trace.get('subtitle-12')?.status, 'uncertain');
  assert.equal(trace.get('subtitle-12')?.isOffscreenOrNarration, 0.96);
  assert.equal(trace.get('subtitle-12')?.changed, false);
  assert.match(trace.get('subtitle-12')?.reason ?? '', /mektup/);
  for (const id of apologyIds.slice(0, 3)) {
    assert.equal(trace.get(id)?.confidence, 0.659);
    assert.equal(trace.get(id)?.verifiedSpeaker, child);
    assert.equal(trace.get(id)?.status, 'verified');
  }
  for (const id of apologyIds.slice(3)) {
    assert.equal(trace.get(id)?.status, 'uncertain');
    assert.equal(trace.get(id)?.changed, false);
  }
  assert.deepEqual(deltaCalls, [2, 3, 4, 5, 8, 201, 202, 203].map((n) => `subtitle-${n}`));
  assert.deepEqual(on.speakerChangedIds, deltaCalls);

  const missing = await pipeline.runCombinedAnalyzeAndTranslate({ ...request, sourceFilePath: join(directory, 'missing.mp4') });
  assert.equal(missing.frameVerificationTrace, undefined);
  assert.equal(captured.length, 10);

  const orchestrator = new PipelineOrchestratorService({
    projectDirectory: () => directory, runRecon: async () => brief,
    runCombined: async () => on, runDub: async () => assert.fail('Stepped mode should wait for review'),
    runDubFeedbackRepair: async () => assert.fail('Stepped mode should wait for review'),
    appendSeriesNote: () => assert.fail('Unexpected series note'), onUpdated: () => {}
  });
  orchestrator.startUnifiedPipeline({ ...request, projectId: 'ep11', mode: 'stepped', duration: 1200 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  orchestrator.resumePipeline('ep11');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const summary = orchestrator.getPipelineState('ep11')?.combinedSummary;
  assert.equal(summary?.frameVerifiedCount, 8);
  assert.equal(summary?.frameCorrectedCount, 8);
});

test('candidate selection respects mode, budget, genuine conflicts and stable narrated sequences', () => {
  const segments = Array.from({ length: 16 }, (_, i) => ({ id: `line-${i}`, start: i * 2, end: i * 2 + 1, text: 'Test.' }));
  const lines = segments.map(({ id }) => detectedLine(id, paul, 'onyx', 'Probably Paul.'));
  const options = { episodeBrief: brief, lines, segments, canonicalName, sourceFilePath: 'test.mp4' };
  assert.equal(selectUncertainLinesForFrameVerification({ ...options, mode: 'decision-hybrid' }).length, 12);
  assert.deepEqual(selectUncertainLinesForFrameVerification({ ...options, mode: 'on-demand' }), []);
  assert.deepEqual(selectUncertainLinesForFrameVerification({ ...options, mode: 'off', feedbackNotes: ['#2'] }), []);
  assert.deepEqual(selectUncertainLinesForFrameVerification({ ...options, mode: 'on-demand', feedbackNotes: ['Check #2–3.'] })
    .map(({ id }) => id), ['line-1', 'line-2']);
  assert.deepEqual(selectUncertainLinesForFrameVerification({ ...options, mode: 'on-demand',
    segments: segments.map((segment, index) => ({ ...segment, clusterId: 's', matchedSpeaker: index === 0 ? roxy : undefined })),
    clusterSpeakers: new Map([['s', eris]]), maxLines: 1
  }).map(({ id }) => id), ['line-0']);
  assert.deepEqual(selectUncertainLinesForFrameVerification({ ...options, mode: 'decision-hybrid',
    lines: segments.map(({ id }) => detectedLine(id, paul, 'onyx', 'Paul reads a letter in voice-over.')),
    segments: segments.map((segment) => ({ ...segment, clusterId: 's', pitchHz: 122 })),
    clusterSpeakers: new Map([['s', eris]])
  }), []);
});

test('group selection caps candidates and group size, then ranks by the highest uncertainty', () => {
  const segments = Array.from({ length: 50 }, (_, i) => ({ id: `line-${i}`, start: i * 2, end: i * 2 + 1,
    text: 'Dialogue.', audioGenderHint: 'female' as const }));
  const lines = segments.map(({ id }) => detectedLine(id, paul, 'onyx'));
  const options = { episodeBrief: brief, lines, segments, canonicalName, sourceFilePath: 'test.mp4', mode: 'decision-hybrid' as const };
  const groups = selectUncertainGroupsForFrameVerification(options);
  assert.deepEqual(groups.map((group) => group.segments.length), [5, 5, 5, 5, 5, 5, 5, 5, 5, 3]);
  assert.deepEqual(groups.flatMap((group) => group.segments.map(({ id }) => id)), segments.slice(0, 48).map(({ id }) => id));

  const spaced = segments.map((segment, i) => ({ ...segment, start: i * 8, end: i * 8 + 1 }));
  assert.deepEqual(selectUncertainGroupsForFrameVerification({ ...options, segments: spaced, feedbackNotes: ['Check #50.'] })
    .map((group) => group.segments[0].id), ['line-49', ...segments.slice(0, 11).map(({ id }) => id)]);
  assert.deepEqual(selectUncertainGroupsForFrameVerification({ ...options, segments: [...spaced].reverse(), feedbackNotes: ['Check #2.'] })
    .map((group) => group.segments[0].id), ['line-48', ...segments.slice(0, 11).map(({ id }) => id)]);
});

test('group selection respects scenes, intervening speakers, acoustic identity and protected narration', () => {
  const left = { ...shot, id: 'left', start: 10, end: 11 };
  const right = { ...shot, id: 'right', start: 12, end: 13 };
  const lines = [detectedLine(left.id, paul, 'onyx'), detectedLine(right.id, 'Paul', 'onyx')];
  const options = { episodeBrief: brief, lines, segments: [left, right], canonicalName, sourceFilePath: 'test.mp4',
    mode: 'on-demand' as const, feedbackNotes: ['[subtitle ID: left] [subtitle ID: right]'] };
  const sizes = (overrides: Partial<typeof options> = {}) => selectUncertainGroupsForFrameVerification({ ...options, ...overrides })
    .map(({ segments }) => segments.length);
  assert.deepEqual(sizes(), [2]);
  assert.deepEqual(sizes({ segments: [left, { ...right, start: 15, end: 16 }] }), [1, 1]);
  assert.deepEqual(sizes({ episodeBrief: { ...brief, scenes: [
    { startSec: 9, endSec: 11, title: 'Scene A', presentCharacters: [paul] },
    { startSec: 12, endSec: 13, title: 'Scene B', presentCharacters: [paul] }
  ] } }), [1, 1]);
  const clustered = (segment: typeof left, clusterId = 'cam-1'): CombinedBatchItem => ({ ...segment, clusterId });
  assert.deepEqual(sizes({ segments: [clustered(left), clustered(right, 'cam-2')] }), [1, 1]);
  const unclustered = (segment: typeof left, audioGenderHint: 'female' | 'male'): CombinedBatchItem => ({ ...segment, audioGenderHint });
  assert.deepEqual(sizes({ segments: [unclustered(left, 'male'), unclustered(right, 'female')] }), [1, 1]);
  assert.deepEqual(sizes({ segments: [clustered(left), clustered(right)],
    lines: [lines[0], detectedLine(right.id, paul, 'onyx', 'Paul reads his letter in voice-over.')] }), [1, 1]);

  const intervening = { ...shot, id: 'intervening', start: 11, end: 11.4 };
  const interrupted = { segments: [clustered(left), clustered(intervening), clustered(right)],
    lines: [...lines, detectedLine(intervening.id, eris, 'shimmer')] };
  assert.deepEqual(sizes(interrupted), [1, 1]);
  assert.deepEqual(sizes({ ...interrupted, segments: [clustered(left), clustered(intervening), clustered({ ...right, start: 11.5 })] }), [2]);
});

test('refused or missing continuity stays closed and two uncertain fallback answers preserve their original speakers', async (t) => {
  const lines = [detectedLine('a', paul, 'onyx'), detectedLine('b', eris, 'shimmer')];
  const targets = lines.map((line, i) => ({ line, segment: { ...shot, id: line.id, start: 15 + i * 2, end: 17 + i * 2, clusterId: 'cam-1' } }));
  const options = { targets, audioSegmentId: 'a', wikiCast, episodeBrief: brief, canonicalName, knownLines: lines,
    neighbors: [], sourceFilePath: 'scene.mp4' };
  for (const sameSpeaker of [0.30, undefined, 'refusal'] as const) {
    const requestDecision = t.mock.fn(async (request: DecisionCallOptions) => request.segmentIds?.length === 2
      ? decisionResult(roxy, paul, { sameSpeaker })
      : ({ model: 'decision', answers: { speaker: { type: 'refusal' as const } } }));
    const result = await verifyGroupSpeakerWithDecision2(options, { captureFrames: syntheticFrames, requestDecision });
    assert.equal(requestDecision.mock.callCount(), sameSpeaker === 0.30 ? 3 : 1);
    assert.deepEqual(result.map(({ line }) => line), lines);
    assert.ok(result.every(({ line, record }) => record.status === 'uncertain' && !record.changed && record.verifiedSpeaker === line.speaker));
  }
  const letterTargets = targets.map(({ line, segment }, i) => ({
    line: { ...line, speaker: i === 0 ? roxy : paul, voice: i === 0 ? 'nova' : 'onyx',
      speakerReason: 'The speaker reads a letter in voice-over.' }, segment
  }));
  const narrated = await verifyGroupSpeakerWithDecision2({ ...options, targets: letterTargets }, { captureFrames: syntheticFrames,
    requestDecision: async () => decisionResult(roxy, paul, { sameSpeaker: 0.95, offscreen: 0.65 }) });
  assert.deepEqual(narrated.map(({ line }) => line), letterTargets.map(({ line }) => line));
  assert.ok(narrated.every(({ record }) => record.status === 'uncertain' && !record.changed && record.reason.includes('mektup')));
});

test('group fallbacks stop on abort and require low valid continuity to be the only failed guard', async (t) => {
  const targets = ['a', 'b'].map((id) => ({ line: detectedLine(id, paul, 'onyx'), segment: { ...shot, id } }));
  const options = { targets, audioSegmentId: 'a', wikiCast, episodeBrief: brief, canonicalName,
    knownLines: targets.map(({ line }) => line), neighbors: [], sourceFilePath: 'scene.mp4' };
  for (const response of [
    decisionResult(roxy, paul, { sameSpeaker: 0.1, probability: 0.59 }),
    decisionResult('unknown', paul, { sameSpeaker: 0.1 }),
    { ...decisionResult(roxy, paul, { sameSpeaker: 0.1 }), truncated: true }
  ]) {
    const requestDecision = t.mock.fn(async () => response);
    const results = await verifyGroupSpeakerWithDecision2(options, { captureFrames: syntheticFrames, requestDecision });
    assert.equal(requestDecision.mock.callCount(), 1);
    assert.ok(results.every(({ record }) => record.status === 'uncertain'));
  }
  const controller = new AbortController();
  const requestDecision = t.mock.fn(async (request: DecisionCallOptions) => {
    if (request.segmentIds?.length === 1) controller.abort();
    return decisionResult(roxy, paul, { sameSpeaker: 0.45 });
  });
  await assert.rejects(verifyGroupSpeakerWithDecision2({ ...options, signal: controller.signal },
    { captureFrames: syntheticFrames, requestDecision }), { name: 'AbortError' });
  assert.equal(requestDecision.mock.callCount(), 2);
});

test('multi-line verification retries with the same image evidence when Decisions rejects audio', async (t) => {
  const directory = await tempFixture(t);
  const refImagePath = join(directory, 'roxy.jpg');
  await writeFile(refImagePath, Buffer.from('/9j/2Q==', 'base64'));
  const lines = [detectedLine('a', paul, 'onyx'), detectedLine('b', roxy, 'shimmer')];
  const targets = lines.map((line, i) => ({ line, segment: { ...shot, id: line.id, start: 15 + i * 2, end: 17 + i * 2 } }));
  const requests: DecisionCallOptions[] = [];
  const getAudio = t.mock.fn(async () => pcm16leToWavBuffer(Buffer.alloc(2400)));
  const results = await verifyGroupSpeakerWithDecision2({
    targets, audioSegmentId: 'a', wikiCast, episodeBrief: brief, canonicalName, knownLines: lines,
    neighbors: [], sourceFilePath: 'scene.mp4', getAudio,
    getReferenceImagePath: (name) => name === roxy ? refImagePath : undefined,
    decisionModel: 'perplexity/pplx-decider-v1.3:free'
  }, {
    captureFrames: syntheticFrames,
    requestDecision: async (request) => {
      requests.push(request);
      if (requests.length === 1) throw new Error('OpenRouter Decisions HTTP 400: This endpoint does not support input_audio state items');
      return decisionResult(roxy, paul, { sameSpeaker: 0.65 });
    }
  });
  assert.equal(getAudio.mock.callCount(), 1);
  assert.equal(requests.length, 2);
  const [first, retried] = requests;
  assert.ok(Array.isArray(first.state) && Array.isArray(retried.state));
  assert.equal(first.state.filter((part) => typeof part !== 'string' && part.type === 'input_audio').length, 1);
  assert.deepEqual(retried.state, [first.state[0], ...first.state.slice(3)]);
  assert.equal(retried.state.filter((part) => typeof part !== 'string' && part.type === 'image_url').length, 4);
  assert.deepEqual(retried.segmentIds, ['a', 'b']);
  assert.equal(retried.questions, first.questions);
  assert.ok(results.every(({ line, record }) => line.speaker === roxy && line.voice === 'nova' &&
    record.status === 'verified' && line.speakerReason.endsWith(record.reason)));
  assert.deepEqual(results.map(({ record }) => record.changed), [true, false]);
});

test('retries image-only Decisions with the same scene frames, references and acoustic hints', async (t) => {
  const directory = await tempFixture(t);
  const refImagePath = join(directory, 'roxy.jpg');
  await writeFile(refImagePath, Buffer.from('/9j/2Q==', 'base64'));
  const line = detectedLine('audio-fallback', paul, 'onyx');
  const segment = { ...shot, id: line.id, pitchHz: 250, audioGenderHint: 'female' as const, matchedSpeaker: roxy };
  const model = 'perplexity/pplx-decider-v1.3:free';
  const calls: DecisionCallOptions[] = [];
  const options = {
    line, segment, wikiCast, episodeBrief: brief, canonicalName, knownLines: [line],
    neighbors: [{ ...segment, id: 'previous-line', text: 'Nearby dialogue.' }], sourceFilePath: 'scene.mp4',
    getAudio: async () => pcm16leToWavBuffer(Buffer.alloc(2400)),
    getReferenceImagePath: (name: string) => name === roxy ? refImagePath : undefined,
    decisionModel: model
  };
  const result = await verifyLineSpeakerWithDecision2(options, {
    captureFrames: syntheticFrames,
    requestDecision: async (request) => {
      calls.push(request);
      if (calls.length === 1) throw new Error(`OpenRouter Decisions (${model}) HTTP 400: This endpoint does not support input_audio state items`);
      return decisionResult(roxy, paul);
    }
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, model);
  assert.equal(calls[0].questions, calls[1].questions);
  assert.ok(Array.isArray(calls[0].state) && Array.isArray(calls[1].state));
  const firstState = calls[0].state;
  const retriedState = calls[1].state;
  assert.equal(firstState.filter((part) => typeof part !== 'string' && part.type === 'input_audio').length, 1);
  assert.deepEqual(retriedState, [firstState[0], ...firstState.slice(3)]);
  assert.equal(retriedState.filter((part) => typeof part !== 'string' && part.type === 'image_url').length, 4);
  assert.match(String(retriedState[0]), /"pitchHz":250.*Nearby dialogue\./);
  assert.equal(result.line.speaker, roxy);
  assert.equal(result.record.status, 'verified');

  const textOnly = t.mock.fn(async () => { throw new Error('OpenRouter Decisions HTTP 400: Images are not supported'); });
  const unsupported = await verifyLineSpeakerWithDecision2(options, { captureFrames: syntheticFrames, requestDecision: textOnly });
  assert.equal(unsupported.line, line);
  assert.equal(unsupported.record.status, 'uncertain');
  assert.equal(textOnly.mock.callCount(), 1);

  const rejectsBoth = t.mock.fn(async () => { throw new Error('OpenRouter Decisions HTTP 400: Unsupported media type'); });
  const rejected = await verifyLineSpeakerWithDecision2(options, { captureFrames: syntheticFrames, requestDecision: rejectsBoth });
  assert.equal(rejected.record.status, 'uncertain');
  assert.equal(rejectsBoth.mock.callCount(), 2);
});

test('missing video, ffmpeg failure, refusal, low confidence and tight margins keep the original assignment', async (t) => {
  const directory = await tempFixture(t);
  const badVideo = join(directory, 'invalid.mp4');
  await writeFile(badVideo, 'not a video');
  const unusedDir = join(directory, 'unused');
  assert.deepEqual(await captureSceneFrames({ videoPath: badVideo, timestampsSec: [], outDir: unusedDir }), []);
  await assert.rejects(access(unusedDir), { code: 'ENOENT' });
  const line = detectedLine('a', paul, 'onyx');
  const segment = { id: line.id, start: 16, end: 16.5, text: shot.text };
  const options = { line, segment, wikiCast, episodeBrief: brief, canonicalName,
    knownLines: [line], neighbors: [], sourceFilePath: badVideo };
  const cannotCall = t.mock.fn(async () => assert.fail('Decision 2 must not be called without frames'));
  const withFrames = (requestDecision: NonNullable<SceneSpeakerVerifierDeps['requestDecision']>): SceneSpeakerVerifierDeps =>
    ({ captureFrames: syntheticFrames, requestDecision });
  const cases = [
    await verifyLineSpeakerWithDecision2({ ...options, sourceFilePath: join(directory, 'missing.mp4') }, { requestDecision: cannotCall }),
    await verifyLineSpeakerWithDecision2(options, { requestDecision: cannotCall }),
    await verifyLineSpeakerWithDecision2(options, withFrames(async () => { throw new Error('Decision unavailable'); })),
    await verifyLineSpeakerWithDecision2(options, withFrames(async () => ({ model: 'decision', answers: { speaker: { type: 'refusal' } } }))),
    await verifyLineSpeakerWithDecision2(options, withFrames(async () => decisionResult(roxy, paul, { confidence: 0.619 }))),
    await verifyLineSpeakerWithDecision2(options, withFrames(async () => decisionResult(roxy, paul, { probability: 0.59 }))),
    await verifyLineSpeakerWithDecision2(options, withFrames(async () => decisionResult('unknown', paul)))
  ];
  assert.ok(cases.every((result) => result.line === line && result.record.status === 'uncertain' && !result.record.changed));
  assert.equal(cannotCall.mock.callCount(), 0);
  assert.deepEqual(cases[0].record.timestampsSec, []);
  assert.deepEqual(cases[2].record.timestampsSec, [16.25]);
  assert.equal(cases[4].record.confidence, 0.619);
  const accepted = await verifyLineSpeakerWithDecision2(options,
    withFrames(async () => decisionResult(roxy, paul, { confidence: 0.62, probability: 0.60 })));
  assert.equal(accepted.record.status, 'verified');
  assert.equal(accepted.line.speaker, roxy);
});
