import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { FALLBACK_OPENROUTER_DECISION_MODELS } from '../../shared/studio-presets';
import { RateLimitError } from '../modules/ai/ai.types';
import {
  buildAudioStatePart, buildImageStatePart, DEFAULT_OPENROUTER_DECISION_MODEL,
  fetchOpenRouterDecisionModels, readChoiceAnswer, readNoulAnswer, readScoreAnswer,
  requestOpenRouterDecision, type DecisionCallOptions, type DecisionResponse
} from '../modules/ai/decision-client.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, STUDIO_PRESETS } from '../services/config.service';
import { llmTraceService, type LlmTraceRecordInput } from '../services/llm-trace.service';
import { SetupService } from '../services/setup.service';
import { usageLedger, type RecordUsageInput } from '../services/usage-ledger.service';

const options: DecisionCallOptions = {
  state: 'Check the reference.',
  questions: { match: { type: 'noul', instructions: 'Does the voice match?' } }
};

function mockServices(t: TestContext, model?: string) {
  t.mock.method(ConfigService, 'get', (key: string) => {
    if (key === 'openRouterToken') return 'sk-or-test';
    assert.equal(key, 'studioSettings');
    return model === undefined ? undefined : { dubbing: { openRouterDecisionModel: model } };
  });
  const usage: RecordUsageInput[] = [];
  const traces: LlmTraceRecordInput[] = [];
  t.mock.method(usageLedger, 'record', (entry: RecordUsageInput) => { usage.push(entry); });
  t.mock.method(llmTraceService, 'record', (entry: LlmTraceRecordInput) => { traces.push(entry); });
  return { usage, traces };
}

test('sends the exact multimodal Decisions request and records reported usage and redacted media', async (t) => {
  const { usage, traces } = mockServices(t);
  const image = Buffer.alloc(12_698, 1);
  const audio = Buffer.alloc(46_285, 2);
  const questions: DecisionCallOptions['questions'] = {
    match: { type: 'noul', instructions: 'Voice matches', criteria: { true: 'Same actor', false: 'Different actors' } },
    speaker: { type: 'choice', instructions: 'Choose the speaker', criteria: { a: 'Visible speaker', b: null } },
    quality: { type: 'score', instructions: 'Rate audio', criteria: ['broken', 'usable', 'clean'] }
  };
  const reply: DecisionResponse = {
    id: 'decision-1', model: DEFAULT_OPENROUTER_DECISION_MODEL, provider: 'Google AI Studio', truncated: false,
    answers: {
      match: { type: 'noul', noul: 0.8, confidence: 0.9 },
      speaker: { type: 'choice', choice: 'a', probabilities: { a: 0.8, b: 0.2 } },
      quality: { type: 'score', score: 1.75, legend: { 0: 'broken' } }
    },
    usage: { input_tokens: 2000, output_tokens: 4, cost: 0.0003, input_tokens_details: { cached_tokens: 50 } }
  };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/decisions');
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, {
      Authorization: 'Bearer sk-or-test', 'Content-Type': 'application/json',
      'HTTP-Referer': 'https://dubai.local', 'X-Title': 'DubAI Studio'
    });
    assert.deepEqual(JSON.parse(String(init.body)), {
      model: 'google/gemini-decision-2',
      state: [
        'Check the reference.',
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}`, detail: 'high' } },
        { type: 'input_audio', input_audio: { data: audio.toString('base64'), format: 'wav' } }
      ],
      questions
    });
    return Response.json(reply);
  });

  const result = await requestOpenRouterDecision({
    state: ['Check the reference.', buildImageStatePart(image, undefined, 'high'), buildAudioStatePart(audio, 'wav')],
    questions, projectId: 'episode', projectName: 'Episode', segmentIds: ['line-1']
  });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(result, reply);
  assert.deepEqual(readNoulAnswer(result.answers, 'match'), { probability: 0.8, confidence: 0.9 });
  assert.deepEqual(readChoiceAnswer(result.answers, 'speaker', ['a', 'b']), { choice: 'a', probabilities: { a: 0.8, b: 0.2 } });
  assert.deepEqual(readScoreAnswer(result.answers, 'quality', 2), { score: 1.75 });
  assert.deepEqual(usage, [{
    area: 'dubbing', op: 'decision', provider: 'openrouter', model: DEFAULT_OPENROUTER_DECISION_MODEL,
    projectId: 'episode', projectName: 'Episode', promptTokens: 2000, completionTokens: 4,
    costUsd: 0.0003, isEstimated: false, units: 1, unitLabel: 'istek'
  }]);
  assert.equal(traces.length, 1);
  const [trace] = traces;
  assert.equal(trace.stage, 'decision');
  assert.equal(trace.projectId, 'episode');
  assert.deepEqual(trace.segmentIds, ['line-1']);
  assert.equal(trace.costUsd, 0.0003);
  assert.deepEqual(JSON.parse(trace.userPayload!), {
    state: ['Check the reference.', '[image_url: 12.4 KB]', '[input_audio: wav 45.2 KB]'], questions
  });
  assert.ok(JSON.stringify(trace).length < 2000);
  assert.doesNotMatch(JSON.stringify(trace), /base64|AQEBAQEB|AgICAgIC/);
});

test('answer readers fail closed on missing, refused, and malformed answers', () => {
  for (const read of [readNoulAnswer, readChoiceAnswer, readScoreAnswer]) {
    assert.equal(read({}, 'missing'), null);
    assert.equal(read({ q: { type: 'refusal' } }, 'q'), null);
    assert.equal(read({ q: null }, 'q'), null);
    assert.equal(read(Object.create({ q: { type: 'noul', noul: 1 } }), 'q'), null);
  }
  for (const noul of [-0.01, 1.01, Infinity, NaN, '0.8']) {
    assert.equal(readNoulAnswer({ q: { type: 'noul', noul } }, 'q'), null);
  }
  for (const score of [-1, 3, Infinity, NaN, '1']) {
    assert.equal(readScoreAnswer({ q: { type: 'score', score } }, 'q', 2), null);
  }
  assert.deepEqual(readScoreAnswer({ q: { type: 'score', score: 0 } }, 'q', 0), { score: 0 });
  assert.equal(readChoiceAnswer({ q: { type: 'choice', choice: 'c' } }, 'q', new Set(['a', 'b'])), null);
  assert.equal(readChoiceAnswer({ q: { type: 'choice', choice: ' ' } }, 'q'), null);
  assert.deepEqual(readChoiceAnswer({ q: { type: 'choice', choice: 'a', probabilities: { a: NaN }, confidence: 'high' } }, 'q'), { choice: 'a' });
});

test('uses the configured model and token estimate, with explicit model and zero-cost overrides', async (t) => {
  const { usage } = mockServices(t, '  google/gemini-decision-1  ');
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const model = JSON.parse(String(init.body)).model;
    requests.push(model);
    return Response.json({ model, answers: {}, usage: { input_tokens: 30_000, ...(requests.length === 3 && { cost: 0 }) } });
  });
  await requestOpenRouterDecision(options);
  await requestOpenRouterDecision({ ...options, model: DEFAULT_OPENROUTER_DECISION_MODEL });
  await requestOpenRouterDecision({ ...options, model: DEFAULT_OPENROUTER_DECISION_MODEL, usageOp: 'audio-judge', units: 2, unitLabel: 'ses' });
  assert.deepEqual(requests, ['google/gemini-decision-1', DEFAULT_OPENROUTER_DECISION_MODEL, DEFAULT_OPENROUTER_DECISION_MODEL]);
  for (const entry of usage.slice(0, 2)) {
    assert.equal(entry.costUsd, 0.003);
    assert.equal(entry.isEstimated, true);
  }
  assert.equal(usage[0].completionTokens, 0);
  assert.equal(usage[2].costUsd, 0);
  assert.equal(usage[2].isEstimated, false);
  assert.equal(usage[2].op, 'audio-judge');
  assert.equal(usage[2].units, 2);
  assert.equal(usage[2].unitLabel, 'ses');
});

test('returns the paid answer when usage persistence fails', async (t) => {
  const { traces } = mockServices(t);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(usageLedger, 'record', () => { throw new Error('disk unavailable'); });
  const reply = { model: DEFAULT_OPENROUTER_DECISION_MODEL, answers: { match: { type: 'noul', noul: 0 } } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  assert.deepEqual(await requestOpenRouterDecision(options), reply);
  assert.equal(traces.length, 1);
});

test('reports rate-limit retry delays and capability errors', async (t) => {
  mockServices(t);
  const responses = [
    Response.json({ error: { message: 'Slow down' } }, { status: 429, headers: { 'Retry-After': '3' } }),
    Response.json({ error: { message: 'Requested endpoint does not support audio state items' } }, { status: 400 })
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  await assert.rejects(requestOpenRouterDecision(options), (error: unknown) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.retryAfterMs, 3000);
    assert.match(error.message, /429: Slow down/);
    return true;
  });
  await assert.rejects(requestOpenRouterDecision(options), /HTTP 400: Requested endpoint does not support audio state items/);
});

test('rejects empty questions and wrapped text before fetching', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch');
  await assert.rejects(requestOpenRouterDecision({ ...options, questions: {} }), /at least one question/);
  const state = [{ type: 'text', text: 'Invalid wrapper' }] as unknown as DecisionCallOptions['state'];
  await assert.rejects(requestOpenRouterDecision({ ...options, state }), /plain strings/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('forwards caller cancellation and combines it with a timeout', async (t) => {
  mockServices(t);
  const controller = new AbortController();
  const reason = new Error('cancelled');
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.notEqual(init.signal, controller.signal);
    controller.abort(reason);
    init.signal?.throwIfAborted();
    assert.fail('expected an aborted signal');
  });
  await assert.rejects(requestOpenRouterDecision({ ...options, signal: controller.signal, timeoutMs: 500 }), reason);
});

test('discovers Decisions models and falls back when the catalog is unavailable', async (t) => {
  let available = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/models?output_modalities=decisions');
    assert.deepEqual(init.headers, available ? { Authorization: 'Bearer sk-or-test' } : undefined);
    return available ? Response.json({ data: [{ id: 'other/decision' }, { id: 'other/decision' }, {}] }) : new Response(null, { status: 503 });
  });
  assert.deepEqual(await fetchOpenRouterDecisionModels('sk-or-test'), ['other/decision']);
  available = false;
  assert.deepEqual(await fetchOpenRouterDecisionModels(), [DEFAULT_OPENROUTER_DECISION_MODEL]);
});

test('loads all Decisions modalities and prices, caches the live catalog, and falls back offline', async (t) => {
  const setup = Object.create(SetupService.prototype) as SetupService;
  let online = false;
  const fetchCatalog = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/models?output_modalities=decisions');
    if (!online) throw new TypeError('network unavailable');
    return Response.json({ data: [
      { id: '~example/vision-latest', name: 'Vision Latest', architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0.000000021' } },
      { id: ' example/text ', architecture: { input_modalities: ['text'] }, pricing: { prompt: 0 } },
      { id: 'example/vision:free', name: 'Vision Free', architecture: { input_modalities: ['image'] } },
      { id: 'example/omni', name: 'A Omni', architecture: { input_modalities: ['image', 'audio'] } },
      { id: DEFAULT_OPENROUTER_DECISION_MODEL, name: 'Gemini Decision 2', architecture: { input_modalities: ['text', 'image', 'audio', 'video'] }, pricing: { prompt: '0.0000001' } },
      { id: '~example/vision-latest', name: 'Duplicate' },
      { id: '   ' },
      null
    ] });
  });

  assert.deepEqual(await setup.getOpenRouterDecisionModels(), FALLBACK_OPENROUTER_DECISION_MODELS);
  online = true;
  const [live, concurrent] = await Promise.all([setup.getOpenRouterDecisionModels(true), setup.getOpenRouterDecisionModels()]);
  assert.equal(live, concurrent);
  assert.deepEqual(live, [
    { id: DEFAULT_OPENROUTER_DECISION_MODEL, name: 'Gemini Decision 2', provider: 'google', supportsAudio: true, supportsImage: true, supportsVideo: true, isFree: false, pricingLabel: '$0.10/M' },
    { id: 'example/omni', name: 'A Omni', provider: 'example', supportsAudio: true, supportsImage: true, supportsVideo: false, isFree: false },
    { id: 'example/text', name: 'example/text', provider: 'example', supportsAudio: false, supportsImage: false, supportsVideo: false, isFree: true },
    { id: 'example/vision:free', name: 'Vision Free', provider: 'example', supportsAudio: false, supportsImage: true, supportsVideo: false, isFree: true },
    { id: '~example/vision-latest', name: 'Vision Latest', provider: 'example', supportsAudio: false, supportsImage: true, supportsVideo: false, isFree: false, pricingLabel: '$0.021/M' }
  ]);
  online = false;
  assert.equal(await setup.getOpenRouterDecisionModels(), live);
  assert.equal(fetchCatalog.mock.callCount(), 2);
  assert.deepEqual(await setup.getOpenRouterDecisionModels(true), FALLBACK_OPENROUTER_DECISION_MODELS);
  assert.equal(fetchCatalog.mock.callCount(), 3);
});

test('normalizes Decisions settings and applies opt-in Studio preset modes', (t) => {
  let saved: unknown = { dubbing: { voiceConsistencyCheck: true } };
  t.mock.method(ConfigService, 'get', () => saved);
  t.mock.method(ConfigService, 'set', (_key: string, value: unknown) => { saved = value; });
  assert.deepEqual(ConfigService.getStudioSettings(), DEFAULT_STUDIO_SETTINGS);
  assert.equal(DEFAULT_STUDIO_SETTINGS.speaker.sceneFrameVerification, 'off');
  assert.equal(DEFAULT_STUDIO_SETTINGS.dubbing.audioJudgeMode, 'decision-hybrid');
  assert.equal(DEFAULT_STUDIO_SETTINGS.dubbing.openRouterDecisionModel, 'google/gemini-decision-2');
  saved = { speaker: { sceneFrameVerification: 'invalid' }, dubbing: { audioJudgeMode: 'invalid', openRouterDecisionModel: '   ' } };
  assert.deepEqual(ConfigService.getStudioSettings(), DEFAULT_STUDIO_SETTINGS);
  const custom = ConfigService.setStudioSettings({ speaker: { sceneFrameVerification: 'on-demand' }, dubbing: { openRouterDecisionModel: '  custom/model  ' } });
  assert.equal(custom.speaker.sceneFrameVerification, 'on-demand');
  assert.equal(custom.dubbing.openRouterDecisionModel, 'custom/model');
  const studio = ConfigService.setStudioSettings(STUDIO_PRESETS.studio);
  assert.equal(studio.speaker.sceneFrameVerification, 'decision-hybrid');
  assert.equal(studio.dubbing.audioJudgeMode, 'decision-hybrid');
  assert.equal(studio.dubbing.openRouterDecisionModel, 'custom/model');
  const balanced = ConfigService.setStudioSettings(STUDIO_PRESETS.balanced);
  assert.equal(balanced.speaker.sceneFrameVerification, 'off');
  assert.equal(balanced.dubbing.audioJudgeMode, 'decision-hybrid');
  const fast = ConfigService.setStudioSettings(STUDIO_PRESETS.fast);
  assert.equal(fast.dubbing.audioJudgeMode, 'off');
});
