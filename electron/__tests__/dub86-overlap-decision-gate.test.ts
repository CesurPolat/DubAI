import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CombinedLineResult, TranslationInputItem } from '../modules/ai/ai.types';
import type { DecisionCallOptions, DecisionResponse } from '../modules/ai/decision-client.service';
import { CombinedPipelineService } from '../modules/dubbing/combined-pipeline.service';
import { computeOverlapVolumes } from '../modules/dubbing/diarization.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import type { EpisodeBrief } from '../modules/dubbing/episode-recon.service';
import { applyOverlapDecisionGate, findOverlappingDialoguePairs } from '../modules/dubbing/overlap-decision-gate.service';
import { PipelineOrchestratorService } from '../modules/dubbing/pipeline-orchestrator.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, DEFAULT_TRANSLATION_RULES } from '../services/config.service';

const eris = 'Eris Greyrat';
const rudeus = 'Adult Rudeus Greyrat';
const ruijerd = 'Ruijerd Superdia';
const model = 'google/gemini-decision-2';
const overlapDuckLevel = 0.45;
const settings = { autoDuckOverlap: true, overlapDuckLevel };
const episodeBrief: EpisodeBrief = {
  episodeSummary: 'The group talks while Rudeus reflects in an inner monologue.',
  characters: [
    { canonicalName: eris, voiceAgeMode: 'single' },
    { canonicalName: 'Rudeus Greyrat', voiceAgeMode: 'dual' },
    { canonicalName: ruijerd, voiceAgeMode: 'single' }
  ],
  scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
};
const segments = [
  [232, 90, 91], [233, 93, 94], [234, 104, 106.1], [235, 104.8, 108], [236, 105.6, 107],
  [237, 110, 111], [238, 114, 115], [239, 117, 118], [240, 120, 121]
].map(([n, start, end]) => ({ id: String(n), start, end, text: `Synthetic dialogue ${n}.` }));
const speakers = ['Child Rudeus Greyrat', eris, eris, rudeus, ruijerd, eris, ruijerd, eris, ruijerd];
const lines: CombinedLineResult[] = segments.map(({ id }, index) => ({
  id, speaker: speakers[index],
  voice: speakers[index] === eris || id === '232' ? 'nova' : 'echo', speakingStyle: id === '235' ? 'Reflective' : 'Natural',
  speakerReason: id === '235' ? 'Inner monologue' : 'Foreground dialogue', translatedText: 'Bu bir test repliğidir.'
}));
const baseline = computeOverlapVolumes(lines, segments, settings);
const gateOptions = { lines: baseline, segments, overlapDuckLevel, episodeSummary: episodeBrief.episodeSummary, decisionModel: model };
const volumes = (result: CombinedLineResult[]) => result.slice(2, 5).map(({ volume }) => volume);

function priorityResponse(request: DecisionCallOptions): DecisionResponse {
  const state = JSON.parse(String(request.state)) as {
    pairs: Array<{ id: string; a: { speaker: string }; b: { speaker: string } }>;
  };
  return { model, answers: Object.fromEntries(state.pairs.map(({ id, a, b }) =>
    [id, { type: 'choice', choice: a.speaker === rudeus ? 'duck_a' : b.speaker === rudeus ? 'duck_b' : 'equal', confidence: 0.55 }])) };
}

test('no eligible overlaps cause zero API calls, including same speakers and non-dialogue meta', async (t) => {
  const requestDecision = t.mock.fn(async () => assert.fail('No overlaps to evaluate'));
  const eligible = { ...lines[0], speaker: eris };
  const input = [
    eligible,
    { ...lines[1], speaker: '  ERIS GREYRAT  ' },
    { ...lines[2], translatedText: '[ORİJİNAL]' },
    { ...lines[3], speaker: 'OP' },
    { ...lines[4], speaker: 'ED' },
    lines[5],
    lines[6]
  ];
  const timeline = input.map(({ id }, index) => ({
    id,
    start: index === 6 ? 0.66 : 0,
    end: index === 6 ? 2 : 1,
    text: 'Test.',
    ...(index === 5 && { speaker: 'Title Card' })
  }));
  const result = await applyOverlapDecisionGate({ ...gateOptions, lines: input, segments: timeline }, { requestDecision });
  assert.equal(result.lines, input);
  assert.equal(result.evaluatedPairs, 0);
  assert.deepEqual(result.adjustedIds, []);
  assert.equal(requestDecision.mock.callCount(), 0);
});

test('overlap selection includes the inclusive threshold and caps requests to the 24 largest pairs', () => {
  const exact = [{ ...segments[0], start: 0, end: 1 }, { ...segments[1], start: 0.65, end: 2 }];
  assert.equal(findOverlappingDialoguePairs(lines, exact).length, 1);
  const many = Array.from({ length: 30 }, (_, i) => ({
    line: { ...lines[1], id: `short-${i}`, speaker: eris },
    segment: { id: `short-${i}`, start: i, end: i + 0.35 + i / 100, text: 'Test.' }
  }));
  const pairs = findOverlappingDialoguePairs(
    [{ ...lines[0], speaker: rudeus }, ...many.map(({ line }) => line)],
    [{ ...segments[0], start: 0, end: 31 }, ...many.map(({ segment }) => segment)]
  );
  assert.equal(pairs.length, 24);
  assert.deepEqual(pairs.map(({ b }) => b.id), many.slice(6).reverse().map(({ line }) => line.id));
});

test('ep11 lines 232–240 use one text-only Decisions call to put Rudeus beneath Eris and Ruijerd', async (t) => {
  const requestDecision = t.mock.fn(async (request: DecisionCallOptions) => priorityResponse(request));
  assert.notDeepEqual(volumes(baseline), [1, overlapDuckLevel, 1]);
  const result = await applyOverlapDecisionGate(gateOptions, { requestDecision });
  assert.equal(requestDecision.mock.callCount(), 1);
  const [{ arguments: [request] }] = requestDecision.mock.calls;
  assert.equal(request.model, model);
  assert.equal(typeof request.state, 'string');
  const { pairs, episodeSummary } = JSON.parse(String(request.state));
  assert.equal(episodeSummary, episodeBrief.episodeSummary);
  assert.deepEqual(Object.keys(request.questions), ['pair_0', 'pair_1', 'pair_2']);
  assert.deepEqual(pairs.map(({ a, b }: { a: { id: string }; b: { id: string } }) => [a.id, b.id]).sort(),
    [['234', '235'], ['234', '236'], ['235', '236']]);
  assert.deepEqual(pairs.find(({ b }: { b: { id: string } }) => b.id === '235').b, {
    id: '235', speaker: rudeus, start: 104.8, end: 108, text: 'Synthetic dialogue 235.',
    translatedText: 'Bu bir test repliğidir.', speakingStyle: 'Reflective', speakerReason: 'Inner monologue'
  });
  assert.equal(result.evaluatedPairs, 3);
  assert.deepEqual(volumes(result.lines), [1, overlapDuckLevel, 1]);
  assert.deepEqual(result.adjustedIds, baseline.filter(({ volume }, index) => volume !== result.lines[index].volume).map(({ id }) => id));
});

test('existing quieter levels survive a priority decision while any duck decision wins across pairs', async () => {
  const input = baseline.map((line) => line.id === '234' ? { ...line, volume: 0.3 } :
    line.id === '235' ? { ...line, volume: 0.2 } : line);
  const result = await applyOverlapDecisionGate({ ...gateOptions, lines: input }, { requestDecision: async (request) => {
    const response = priorityResponse(request);
    const { pairs } = JSON.parse(String(request.state));
    const reversed = pairs.find(({ a, b }: { a: { id: string }; b: { id: string } }) => a.id === '235' && b.id === '236');
    response.answers[reversed.id] = { type: 'choice', choice: 'duck_b', confidence: 0.9 };
    return response;
  } });
  assert.deepEqual(volumes(result.lines), [0.3, 0.2, overlapDuckLevel]);
});

test('an API error, timeout, or any refusal preserves all deterministic volumes', async () => {
  for (const fail of [new Error('Decisions unavailable'), new DOMException('Timed out', 'TimeoutError'), 'refusal']) {
    const result = await applyOverlapDecisionGate(gateOptions, { requestDecision: async (request) => {
      if (fail !== 'refusal') throw fail;
      const response = priorityResponse(request);
      response.answers['pair_2'] = { type: 'refusal' };
      return response;
    } });
    assert.equal(result.lines, baseline);
    assert.deepEqual(result.adjustedIds, []);
    assert.equal(result.evaluatedPairs, 0);
  }
});

test('Combined applies the enabled gate and persists the adjustment count in the pipeline checkpoint', async (t) => {
  let audioJudgeMode: 'off' | 'decision-hybrid' = 'off';
  let mode: 'off' | 'on-demand' = 'off';
  let autoDuckOverlap = true;
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker, ...settings, autoDuckOverlap, sceneFrameVerification: mode },
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, audioJudgeMode, openRouterDecisionModel: model }
  }));
  t.mock.method(ConfigService, 'getTranslationRules', () => DEFAULT_TRANSLATION_RULES);
  const ctx = {
    cleanSubtitleText: (text: string) => text, beginJob: () => new AbortController(), endJob: () => {},
    waitIfPaused: async () => {}, emitProgress: () => {}, runWithRateLimitRetry: (run: () => unknown) => run(),
    gptService: {
      setActiveUsageContext: () => {}, analyzeAndTranslateCombinedBatch: async () => lines.map((line) => ({ ...line })),
      translateBatch: async (items: TranslationInputItem[]) => Object.fromEntries(items.map(({ id }) => [id, 'Tamam.']))
    }
  } as unknown as DubbingContext;
  const requestDecision = t.mock.fn(async (request: DecisionCallOptions) => priorityResponse(request));
  const pipeline = new CombinedPipelineService(ctx, {
    saveClusterVoiceprints: () => {},
    prepareEpisodeAcoustics: async (_request, input) => ({
      diarization: null,
      enriched: input.map((segment) => ({
        ...segment, loudnessDb: undefined, pitchHz: undefined, audioGenderHint: 'uncertain' as const,
        clusterId: undefined, matchedSpeaker: undefined, energyHint: undefined
      }))
    })
  }, { requestDecision });
  const request = { segments, sourceLang: 'ja', targetLang: 'tr', episodeBrief };
  const disabled = await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.equal(disabled.overlapDecisionAdjustedCount, undefined);
  assert.equal(requestDecision.mock.callCount(), 0);

  audioJudgeMode = 'decision-hybrid';
  autoDuckOverlap = false;
  assert.equal((await pipeline.runCombinedAnalyzeAndTranslate(request)).overlapDecisionAdjustedCount, undefined);
  assert.equal(requestDecision.mock.callCount(), 0);

  autoDuckOverlap = true;
  const enabled = await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.equal(requestDecision.mock.callCount(), 1);
  assert.deepEqual(volumes(enabled.lines), [1, overlapDuckLevel, 1]);
  assert.ok(enabled.overlapDecisionAdjustedCount && enabled.overlapDecisionAdjustedCount > 0);

  mode = 'on-demand';
  audioJudgeMode = 'off';
  assert.equal((await pipeline.runCombinedAnalyzeAndTranslate(request)).overlapDecisionAdjustedCount, enabled.overlapDecisionAdjustedCount);
  assert.equal(requestDecision.mock.callCount(), 2);

  const directory = await mkdtemp(join(tmpdir(), 'dub86-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const orchestrator = new PipelineOrchestratorService({
    projectDirectory: () => directory, runRecon: async () => episodeBrief, runCombined: async () => enabled,
    runDub: async () => assert.fail('Stepped mode waits for review'), runDubFeedbackRepair: async () => assert.fail('Stepped mode waits for review'),
    appendSeriesNote: () => assert.fail('Unexpected series note'), onUpdated: () => {}
  });
  orchestrator.startUnifiedPipeline({ ...request, projectId: 'ep11', mode: 'stepped', duration: 120 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  orchestrator.resumePipeline('ep11');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(orchestrator.getPipelineState('ep11')?.combinedSummary?.overlapDecisionAdjustedCount,
    enabled.overlapDecisionAdjustedCount);
});
