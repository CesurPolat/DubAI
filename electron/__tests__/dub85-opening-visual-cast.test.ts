import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SceneFrameVerificationMode } from '../../shared/studio-presets';
import type { DecisionCallOptions, DecisionResponse } from '../modules/ai/decision-client.service';
import { CombinedPipelineService } from '../modules/dubbing/combined-pipeline.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import type { EpisodeReconChatRequest } from '../modules/dubbing/episode-recon.service';
import { detectOpeningVisualCast, type SceneVerificationCast } from '../modules/dubbing/scene-speaker-verifier.service';
import type { CaptureSceneFramesOptions } from '../modules/dubbing/video-frame-capture.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const roxy = 'Roxy Migurdia Greyrat';
const elinalise = 'Elinalise Dragonroad';
const paul = 'Paul Greyrat';
const wikiCast: SceneVerificationCast[] = [
  { name: roxy, aliases: ['Roxy'], gender: 'female', ageGroup: 'adult', personality: 'Reserved' },
  { name: elinalise, aliases: ['Elinalise'], gender: 'female', ageGroup: 'adult' },
  { name: paul, aliases: ['Paul'], gender: 'male', ageGroup: 'adult' },
  { name: 'Eris Greyrat', aliases: ['Eris'], gender: 'female', ageGroup: 'teen' },
  { name: 'Ruijerd Superdia', aliases: ['Ruijerd'], gender: 'male', ageGroup: 'adult' }
];
const model = 'google/gemini-decision-2';
const segments = [
  { id: 'op', start: 4, end: 6, text: 'Opening credits', speaker: 'OP' },
  ...[35, 46, 56, 63, 110, 138, 170, 215, 264, 315, 351, 460].map((start) =>
    ({ id: String(start), start, end: start + 2, text: 'Synthetic dialogue without names.' }))
];
const reply = {
  episodeSummary: 'Paul reads his letter over images of the travelers.',
  characters: [roxy, elinalise, paul].map((canonicalName) => ({ canonicalName, voiceAgeMode: 'single' })),
  scenes: [{ startSec: 35, endSec: 60, title: 'Travelers', presentCharacters: [roxy, elinalise] }],
  glossary: []
};
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dub85-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceFilePath = join(dir, 'ep11.mp4');
  await writeFile(sourceFilePath, 'synthetic video');
  return { dir, sourceFilePath };
}

const frames = async ({ timestampsSec }: CaptureSceneFramesOptions) => timestampsSec.map((timestampSec) =>
  ({ timestampSec, path: 'synthetic.jpg', buffer: jpeg, mimeType: 'image/jpeg' as const }));

function pipelineFor(requestEpisodeReconChat: (request: EpisodeReconChatRequest) => Promise<{ role: 'assistant'; content: string }>,
  captureFrames: typeof frames, requestDecision: (request: DecisionCallOptions) => Promise<DecisionResponse>, paths = new Map<string, string>()) {
  const ctx = {
    cleanSubtitleText: (text: string) => text, beginJob: () => new AbortController(), endJob: () => {},
    emitProgress: () => {}, runWithRateLimitRetry: (run: () => unknown) => run(),
    gptService: { setActiveUsageContext: () => {}, requestEpisodeReconChat },
    seriesBrainService: {
      getSeries: () => ({ notes: '' }), buildAnimeCastContext: () => wikiCast,
      searchWiki: (_series: string, name: string) => [{ title: name, appearance: 'Visual cues', refImagePath: paths.get(name) }]
    }
  } as unknown as DubbingContext;
  return new CombinedPipelineService(ctx, {
    prepareEpisodeAcoustics: async () => assert.fail('Recon has no acoustics step'),
    saveClusterVoiceprints: () => assert.fail('Recon does not save voiceprints')
  },
    { captureFrames, requestDecision });
}

function mockStudio(t: TestContext, mode: SceneFrameVerificationMode) {
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker, sceneFrameVerification: mode },
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, openRouterDecisionModel: model }
  }));
}

test('disabled mode, missing video, and empty cast skip the opening scan entirely', async (t) => {
  const { dir, sourceFilePath } = await fixture(t);
  const captureFrames = t.mock.fn(frames);
  const requestDecision = t.mock.fn(async () => assert.fail('Opening scan must not call Decisions'));
  const options = { mode: 'on-demand' as const, sourceFilePath, segments, wikiCast };
  for (const overrides of [{ mode: 'off' as const }, { sourceFilePath: join(dir, 'missing.mp4') }, { wikiCast: [] }]) {
    assert.deepEqual(await detectOpeningVisualCast({ ...options, ...overrides }, { captureFrames, requestDecision }), []);
  }
  mockStudio(t, 'off');
  const brief = await pipelineFor(async ({ messages, tools }) => {
    assert.ok(!tools?.some(({ function: tool }) => tool.name === 'request_scene_frames'));
    assert.ok(!String(messages[1].content).includes('visualCastHints'));
    return { role: 'assistant', content: JSON.stringify(reply) };
  }, captureFrames, requestDecision).runEpisodeRecon({ sourceFilePath, seriesId: 'ep11-series', segments });
  assert.equal(brief.visualCastHints, undefined);
  assert.equal(captureFrames.mock.callCount(), 0);
  assert.equal(requestDecision.mock.callCount(), 0);
});

test('one Decisions request sends up to five early frames and up to eight references, then feeds visible cast to Recon', async (t) => {
  const { dir, sourceFilePath } = await fixture(t);
  mockStudio(t, 'on-demand');
  const paths = new Map<string, string>();
  for (const [index, { name }] of wikiCast.entries()) {
    const path = join(dir, `character-${index}.jpg`);
    await writeFile(path, jpeg);
    paths.set(name, path);
  }
  const captureFrames = t.mock.fn(frames);
  const requestDecision = t.mock.fn(async (_request: DecisionCallOptions): Promise<DecisionResponse> => ({
    model, answers: {
      frame_0_character: { type: 'choice', choice: roxy, confidence: 0.60 },
      frame_1_character: { type: 'choice', choice: elinalise, confidence: 0.55 },
      frame_2_character: { type: 'choice', choice: roxy, confidence: 0.89 },
      frame_3_character: { type: 'choice', choice: paul, confidence: 0.54 },
      frame_4_character: { type: 'choice', choice: 'unknown', confidence: 0.98 }
    }
  }));
  const hints = [
    { timestampSec: 36, characterName: roxy, confidence: 0.89 },
    { timestampSec: 47, characterName: elinalise, confidence: 0.55 }
  ];
  const chat = t.mock.fn(async ({ messages }: EpisodeReconChatRequest) => {
    assert.match(String(messages[0].content), /visualCastHints.*visually spotted in opening frames/);
    assert.match(String(messages[0].content), /Keep off-screen narrators and letter readers \(such as Paul reading his letter\)/);
    assert.deepEqual(JSON.parse(String(messages[1].content)).visualCastHints, hints);
    return { role: 'assistant' as const, content: JSON.stringify({ ...reply, visualCastHints: [{ characterName: paul }] }) };
  });
  const brief = await pipelineFor(chat, captureFrames, requestDecision, paths)
    .runEpisodeRecon({ sourceFilePath, seriesId: 'ep11-series', segments });
  assert.equal(chat.mock.callCount(), 1);
  assert.equal(captureFrames.mock.callCount(), 1);
  const [{ arguments: [capture] }] = captureFrames.mock.calls;
  assert.equal(capture.maxWidth, 640);
  assert.equal(capture.videoPath, sourceFilePath);
  assert.equal(capture.timestampsSec.length, 5);
  assert.equal(new Set(capture.timestampsSec).size, 5);
  assert.ok(capture.timestampsSec.every((timestamp) => timestamp >= 35 && timestamp <= 120));
  assert.equal(requestDecision.mock.callCount(), 1);
  const [{ arguments: [request] }] = requestDecision.mock.calls;
  assert.equal(request.model, model);
  assert.ok(Array.isArray(request.state));
  assert.equal(request.state.filter((part) => typeof part !== 'string' && part.type === 'image_url').length, 10);
  assert.equal(request.state.filter((part) => typeof part === 'string' && part.startsWith('Character reference image')).length, 5);
  assert.deepEqual(Object.keys(request.questions), capture.timestampsSec.map((_, index) => `frame_${index}_character`));
  const question = request.questions['frame_0_character'];
  assert.equal(question.type, 'choice');
  assert.deepEqual(Object.keys(question.criteria), [...wikiCast.map(({ name }) => name), 'unknown']);
  assert.match(question.criteria[roxy]!, /female.*Aliases: Roxy.*Visual cues.*Reserved/);
  assert.deepEqual(brief.visualCastHints, hints);
  assert.deepEqual(brief.scenes[0].presentCharacters, [roxy, elinalise]);
  assert.ok(brief.characters.some(({ canonicalName }) => canonicalName === paul));
});

test('capture failure and image rejection leave Recon running with its letter narration rule', async (t) => {
  const { sourceFilePath } = await fixture(t);
  mockStudio(t, 'decision-hybrid');
  for (const captureFails of [true, false]) {
    const chat = t.mock.fn(async ({ messages }: EpisodeReconChatRequest) => {
      assert.match(String(messages[0].content), /Paul reading his letter/);
      assert.ok(!String(messages[1].content).includes('visualCastHints'));
      return { role: 'assistant' as const, content: JSON.stringify(reply) };
    });
    const captureFrames = t.mock.fn(async (request: CaptureSceneFramesOptions) => {
      if (captureFails) throw new Error('ffmpeg failed');
      return frames(request);
    });
    const requestDecision = t.mock.fn(async () => { throw new Error('OpenRouter Decisions HTTP 400: Images are not supported'); });
    const brief = await pipelineFor(chat, captureFrames, requestDecision)
      .runEpisodeRecon({ sourceFilePath, seriesId: 'ep11-series', segments });
    assert.equal(chat.mock.callCount(), 1);
    assert.equal(captureFrames.mock.callCount(), 1);
    assert.equal(requestDecision.mock.callCount(), captureFails ? 0 : 1);
    assert.equal(brief.visualCastHints, undefined);
    assert.equal(brief.episodeSummary, reply.episodeSummary);
  }
});
