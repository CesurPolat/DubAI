import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test, type TestContext } from 'node:test';
import type { CombinedBatchItem, CombinedLineResult } from '../modules/ai/ai.types';
import type { DecisionCallOptions, DecisionResponse } from '../modules/ai/decision-client.service';
import { CombinedPipelineService } from '../modules/dubbing/combined-pipeline.service';
import type { DiarizationService } from '../modules/dubbing/diarization.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import {
  applyDualVoiceHints,
  runEpisodeRecon,
  snapTimestampToDialogue,
  summarizeSubtitles,
  type EpisodeBrief,
  type EpisodeReconChatRequest
} from '../modules/dubbing/episode-recon.service';
import {
  detectOpeningVisualCast,
  openingTimestamps,
  type SceneVerificationCast
} from '../modules/dubbing/scene-speaker-verifier.service';
import type { CaptureSceneFramesOptions } from '../modules/dubbing/video-frame-capture.service';
import type { EpisodeSharedContext, ResolveEpisodeContextRequest, WikiEpisodeBlueprint } from '../modules/series-brain/series-brain.types';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, DEFAULT_TRANSLATION_RULES } from '../services/config.service';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const syntheticFrames = async ({ timestampsSec }: CaptureSceneFramesOptions) =>
  timestampsSec.map((timestampSec) => ({
    timestampSec, path: 'synthetic.jpg', buffer: jpeg, mimeType: 'image/jpeg' as const
  }));

beforeEach((t) => {
  assert('mock' in t);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  t.mock.method(ConfigService, 'getTranslationRules', () => DEFAULT_TRANSLATION_RULES);
});

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dub93-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceFilePath = join(dir, 'ep11.mp4');
  await writeFile(sourceFilePath, 'synthetic video');
  return { dir, sourceFilePath };
}

test('summarizeSubtitles includes all 269 lines when <= 450 and caps/strides cleanly when > 450', () => {
  const epSegments = Array.from({ length: 269 }, (_, i) => ({
    start: i * 4.25,
    end: i * 4.25 + 2.5,
    text: i === 123 ? 'Your name is Kurt?' : `Dialogue line ${i + 1} with some extra text`
  }));
  const full = summarizeSubtitles(epSegments);
  assert.equal(full.count, 269);
  assert.equal(full.samples.length, 269);
  assert.deepEqual(full.samples[123], [124, Number((123 * 4.25).toFixed(1)), 'Your name is Kurt?']);
  assert.equal(full.samples[0][0], 1);
  assert.equal(full.samples[268][0], 269);

  const movieSegments = Array.from({ length: 1200 }, (_, i) => ({
    start: i * 5.04,
    end: i * 5.04 + 2,
    text: `Movie line ${i + 1} `.repeat(15)
  }));
  const strided = summarizeSubtitles(movieSegments);
  assert.equal(strided.count, 1200);
  assert.equal(strided.samples.length, 450);
  assert.equal(strided.samples[0][0], 1);
  assert.equal(strided.samples.at(-1)?.[0], 1200);
  assert.ok(strided.samples.every(([, , text]) => String(text).length <= 120));
  const indices = strided.samples.map(([n]) => Number(n));
  for (let i = 1; i < indices.length; i++) {
    assert.ok(indices[i] > indices[i - 1], 'Strided indices must be strictly increasing');
  }
});

test('request_scene_frames snaps silent/OP timestamps within ±15s to nearest dialogue midpoint and annotates frame captions', async () => {
  const segments = [
    { start: 0, end: 18, text: 'Opening theme song', speaker: 'OP' },
    { start: 24, end: 40, text: 'A list of the dead.' },
    { start: 155, end: 161, text: 'Are you Kurt?' }
  ];

  assert.equal(snapTimestampToDialogue(10, segments).snapped, true);
  assert.equal(snapTimestampToDialogue(10, segments).timestampSec, 32);
  assert.equal(snapTimestampToDialogue(150, segments).timestampSec, 158);
  assert.equal(snapTimestampToDialogue(95, segments).snapped, false);
  assert.equal(snapTimestampToDialogue(95, segments).timestampSec, 95);

  const captured: number[][] = [];
  const requests: EpisodeReconChatRequest[] = [];
  const brief: EpisodeBrief = {
    episodeSummary: 'Test summary.',
    characters: [{ canonicalName: 'Roxy Migurdia', voiceAgeMode: 'single' }],
    scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
  };
  await runEpisodeRecon({ segments }, {
    captureSceneFrames: async (timestampsSec) => {
      captured.push([...timestampsSec]);
      return syntheticFrames({ videoPath: 'ep11.mp4', timestampsSec });
    },
    chat: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'frames-1',
            type: 'function',
            function: {
              name: 'request_scene_frames',
              arguments: JSON.stringify({
                timestampsSec: [10, 150],
                reason: 'Check silent/OP gaps for speakers.'
              })
            }
          }]
        };
      }
      return { role: 'assistant', content: JSON.stringify(brief) };
    }
  });

  assert.deepEqual(captured, [[32, 158]]);
  const parts = requests[1].messages.at(-1)?.content;
  assert.ok(Array.isArray(parts));
  const captions = parts.filter((part): part is { type: 'text'; text: string } => part.type === 'text').map((p) => p.text);
  assert.deepEqual(captions, [
    'Episode frame at 32.0s (#2: "A list of the dead."). Use as visual evidence only.',
    'Episode frame at 158.0s (#3: "Are you Kurt?"). Use as visual evidence only.'
  ]);
});

test('openingTimestamps focuses on first 120s (fallback to full episode when <3 lines) and opening cast sends up to 8 reference images', async (t) => {
  const normal = [
    { start: 5, end: 10, text: 'Opening song', speaker: 'OP' },
    ...[20, 40, 60, 80, 100, 150, 220, 300].map((start) => ({ start, end: start + 4, text: 'Dialogue line.' }))
  ];
  const opening = openingTimestamps(normal);
  assert.equal(opening.length, 5);
  assert.ok(opening.every((ts) => ts >= 20 && ts <= 120));

  const sparseOpening = [
    { start: 30, end: 32, text: 'Line one.' },
    { start: 90, end: 92, text: 'Line two.' },
    { start: 180, end: 182, text: 'Line three.' },
    { start: 260, end: 262, text: 'Line four.' },
    { start: 340, end: 342, text: 'Line five.' }
  ];
  const fallback = openingTimestamps(sparseOpening);
  assert.ok(fallback.some((ts) => ts > 120), 'Should fall back to full episode when < 3 dialogue lines in first 120s');

  const { dir } = await tempDir(t);
  const cast: SceneVerificationCast[] = [];
  for (let i = 0; i < 10; i++) {
    const refImagePath = join(dir, `char-${i}.jpg`);
    await writeFile(refImagePath, jpeg);
    cast.push({ name: `Character ${i}`, aliases: [], gender: 'unknown', ageGroup: 'adult', refImagePath });
  }
  const requestDecision = t.mock.fn(async (_req: DecisionCallOptions): Promise<DecisionResponse> => ({
    model: 'google/gemini-decision-2',
    answers: {}
  }));
  await detectOpeningVisualCast({
    mode: 'on-demand',
    sourceFilePath: join(dir, 'ep11.mp4'),
    segments: normal,
    wikiCast: cast
  }, { captureFrames: syntheticFrames, requestDecision });

  assert.equal(requestDecision.mock.callCount(), 1);
  const state = requestDecision.mock.calls[0].arguments[0].state;
  assert.ok(Array.isArray(state));
  const refLabels = state.filter((part): part is string => typeof part === 'string' && part.startsWith('Character reference image for '));
  assert.equal(refLabels.length, 8);
  assert.deepEqual(refLabels, Array.from({ length: 8 }, (_, i) => `Character reference image for Character ${i}:`));
});

test('CombinedPipelineService.reconEpisode wires resolveEpisodeSharedContext, subtitle title inference, volumeTag, and episodeCharacters priority', async (t) => {
  const { dir, sourceFilePath } = await tempDir(t);
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker, sceneFrameVerification: 'on-demand' }
  }));

  const refPaths = new Map<string, string>();
  const wikiCast: SceneVerificationCast[] = [
    ...Array.from({ length: 7 }, (_, i) => ({
      name: `Extra Hero ${i}`, aliases: [], gender: 'male' as const, ageGroup: 'adult'
    })),
    { name: 'Roxy Migurdia', aliases: ['Roxy'], gender: 'female', ageGroup: 'adult' },
    { name: 'Elinalise Dragonroad', aliases: ['Elinalise'], gender: 'female', ageGroup: 'adult' },
    { name: 'Talhand', aliases: [], gender: 'male', ageGroup: 'adult' }
  ];
  for (const c of wikiCast) {
    const p = join(dir, `${c.name.replace(/\s+/g, '_')}.jpg`);
    await writeFile(p, jpeg);
    refPaths.set(c.name, p);
  }

  const wikiEpisodes: WikiEpisodeBlueprint[] = [{
    key: 'S1E11', season: 1, episode: 11, title: 'Children and Warriors',
    adaptationRaw: 'Light Novel Vol. 3 Chapter 8', volumeTags: ['Vol 3'], chapterSpecs: [],
    plot: 'Roxy searches for missing Greyrats with Elinalise and Talhand.',
    characters: ['Roxy Migurdia', 'Elinalise Dragonroad', 'Talhand']
  }];
  let resolveArgs: ResolveEpisodeContextRequest | undefined;
  let searchLnVol: string | undefined;
  let reconPayload: Record<string, unknown> | undefined;
  let openingRefLabels: string[] = [];

  const ctx = {
    cleanSubtitleText: (text: string) => text,
    beginJob: () => new AbortController(),
    endJob: () => {},
    emitProgress: () => {},
    runWithRateLimitRetry: (fn: () => unknown) => fn(),
    seriesBrainService: {
      getSeries: () => ({ notes: 'Rudeus Greyrat has dual voice (Child Rudeus / Adult Rudeus).' }),
      buildAnimeCastContext: () => wikiCast,
      listWikiEpisodes: () => wikiEpisodes,
      guessEpisodeKeyFromName: () => null,
      resolveEpisodeSharedContext: async (req: ResolveEpisodeContextRequest): Promise<EpisodeSharedContext> => {
        resolveArgs = req;
        return {
          version: 1, createdAt: 1, seriesId: req.seriesId, seriesName: 'Mushoku Tensei',
          projectId: req.projectId, episodeKey: 'S1E11', episodeTitle: 'Children and Warriors',
          volumeTag: undefined, mode: 'episode-span', confidence: 0.9,
          adaptationRaw: 'Light Novel Vol. 3 Chapter 8',
          plot: 'Roxy searches for missing Greyrats with Elinalise and Talhand.',
          episodeCharacters: [
            { name: 'Roxy Migurdia', gender: 'female' },
            { name: 'Elinalise Dragonroad', gender: 'female' },
            { name: 'Talhand', gender: 'male' }
          ],
          lnSpans: [{
            docId: 'doc-3', docTitle: 'LN Vol 3', volumeTag: 'Vol 3',
            startChunk: 10, endChunk: 20, chunkCount: 11, hitCount: 3, avgScore: 0.8, kind: 'primary-span'
          }],
          lnContextText: '', estimatedTokens: 0, probeCount: 3, probeHits: 3, fingerprint: 'fp'
        };
      },
      searchWiki: (_seriesId: string, name: string) => [{
        title: name, type: 'character', aliases: [], gender: 'unknown',
        appearance: '', personality: '', summary: '', relations: [], refImagePath: refPaths.get(name)
      }],
      queryRag: async (_seriesId: string, _q: string, _topK: number, volumeTag?: string) => {
        searchLnVol = volumeTag;
        return [];
      }
    },
    gptService: {
      setActiveUsageContext: () => {},
      requestEpisodeReconChat: async ({ messages }: EpisodeReconChatRequest) => {
        const userText = String(messages[1].content);
        if (!reconPayload) {
          reconPayload = JSON.parse(userText) as Record<string, unknown>;
          return {
            role: 'assistant' as const,
            content: null,
            tool_calls: [{
              id: 'ln-1',
              type: 'function' as const,
              function: { name: 'search_ln', arguments: JSON.stringify({ query: 'Dead End' }) }
            }]
          };
        }
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            episodeSummary: 'Roxy searches for Rudeus.',
            characters: [{ canonicalName: 'Rudeus Greyrat', voiceAgeMode: 'single' }],
            scenes: [], glossary: []
          })
        };
      }
    }
  } as unknown as DubbingContext;

  const pipeline = new CombinedPipelineService(
    ctx,
    {
      prepareEpisodeAcoustics: async () => assert.fail('not used'),
      saveClusterVoiceprints: () => assert.fail('not used')
    },
    {
      captureFrames: syntheticFrames,
      requestDecision: async (req) => {
        assert.ok(Array.isArray(req.state));
        openingRefLabels = req.state.filter(
          (part): part is string => typeof part === 'string' && part.startsWith('Character reference image for ')
        );
        return { model: 'google/gemini-decision-2', answers: {} };
      }
    }
  );

  const brief = await pipeline.runEpisodeRecon({
    projectId: 'ep11-3',
    projectName: 'Untitled Export',
    seriesId: 'mt',
    sourceFilePath,
    segments: [
      { id: '1', start: 20, end: 23, text: 'Children and Warriors' },
      { id: '2', start: 35, end: 38, text: 'We should check the guild board.' },
      { id: '3', start: 60, end: 63, text: 'Your name is Kurt?' }
    ]
  });

  assert.equal(resolveArgs?.episodeKey, 'S1E11');
  assert.deepEqual(resolveArgs?.originalLines, [
    'Children and Warriors', 'We should check the guild board.', 'Your name is Kurt?'
  ]);
  assert.equal(searchLnVol, 'Vol 3');
  assert.deepEqual(reconPayload?.['episodeBlueprint'], {
    episodeKey: 'S1E11',
    episodeTitle: 'Children and Warriors',
    adaptationRaw: 'Light Novel Vol. 3 Chapter 8',
    episodeSummary: 'Roxy searches for missing Greyrats with Elinalise and Talhand.',
    episodeCharacters: ['Roxy Migurdia', 'Elinalise Dragonroad', 'Talhand']
  });
  assert.equal(reconPayload?.['volumeTag'], 'Vol 3');
  assert.deepEqual(openingRefLabels.slice(0, 3), [
    'Character reference image for Roxy Migurdia:',
    'Character reference image for Elinalise Dragonroad:',
    'Character reference image for Talhand:'
  ]);
  assert.equal(brief.characters[0].voiceAgeMode, 'dual');
});

test('Recon system prompt enforces mentioned-vs-present, blueprint trust, and dual-voice preservation including post-Recon Combined guard', async () => {
  let systemPrompt = '';
  const result = await runEpisodeRecon({
    segments: [{ start: 10, end: 13, text: 'Zenith, Lilia, and Aisha are missing.' }],
    seriesNotes: 'Rudeus: çift ses — çocuk beden, yetişkin iç ses.',
    episodeBlueprint: {
      episodeKey: 'S1E11',
      episodeTitle: 'Children and Warriors',
      adaptationRaw: 'Vol. 3',
      episodeSummary: 'Paul reads his letter.',
      episodeCharacters: ['Rudeus Greyrat', 'Paul Greyrat']
    }
  }, {
    chat: async ({ messages }) => {
      systemPrompt = String(messages[0].content);
      return {
        role: 'assistant',
        content: JSON.stringify({
          episodeSummary: 'Summary.',
          characters: [
            { canonicalName: 'Rudeus Greyrat', voiceAgeMode: 'single' },
            { canonicalName: 'Paul Greyrat', voiceAgeMode: 'single' }
          ],
          scenes: [], glossary: []
        })
      };
    }
  });

  assert.match(systemPrompt, /MENTIONED in letters, missing-person lists, dialogue, or off-hand references/);
  assert.match(systemPrompt, /MUST NOT be listed in a scene's presentCharacters/);
  assert.match(systemPrompt, /episodeBlueprint is provided/);
  assert.match(systemPrompt, /voiceAgeMode: "dual" whenever seriesNotes explicitly documents a dual-voice character/);
  assert.equal(result.characters[0].voiceAgeMode, 'dual');
  assert.equal(result.characters[1].voiceAgeMode, 'single');

  const negated = applyDualVoiceHints(
    {
      episodeSummary: 'S',
      characters: [{ canonicalName: 'Rudeus Greyrat', voiceAgeMode: 'single' }],
      scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
    },
    'Rudeus is NOT dual-voice in this OVA; single voice only.'
  );
  assert.equal(negated.characters[0].voiceAgeMode, 'single');

  const combinedBriefSeen: EpisodeBrief[] = [];
  const ctx = {
    cleanSubtitleText: (text: string) => text,
    beginJob: () => new AbortController(),
    endJob: () => {},
    waitIfPaused: async () => {},
    runWithRateLimitRetry: (fn: () => unknown) => fn(),
    emitProgress: () => {},
    seriesBrainService: {
      getSeries: () => ({ notes: 'Keep Child Rudeus and Adult Rudeus separate.' }),
      buildAnimeCastContext: () => [{ name: 'Rudeus Greyrat', aliases: ['Rudy'], gender: 'male', ageGroup: 'varies' }],
      searchWiki: () => [],
      queryRag: async () => []
    },
    gptService: {
      setActiveUsageContext: () => {},
      analyzeAndTranslateCombinedBatch: async (items: CombinedBatchItem[], context: { episodeBrief: EpisodeBrief }): Promise<CombinedLineResult[]> => {
        combinedBriefSeen.push(context.episodeBrief);
        return items.map(({ id }) => ({
          id, speaker: 'Adult Rudeus', voice: 'echo',
          speakingStyle: 'Speak calmly', speakerReason: 'İç ses', translatedText: 'Test.'
        }));
      },
      translateBatch: async (items: Array<{ id: string }>) =>
        Object.fromEntries(items.map(({ id }) => [id, 'Sakin kalmalıyım.']))
    }
  } as unknown as DubbingContext;
  const diarization = {
    saveClusterVoiceprints: () => {},
    prepareEpisodeAcoustics: async (_req: unknown, segments: CombinedBatchItem[]) => ({ diarization: null, enriched: segments })
  } as unknown as Pick<DiarizationService, 'prepareEpisodeAcoustics' | 'saveClusterVoiceprints'>;

  const combined = await new CombinedPipelineService(ctx, diarization).runCombinedAnalyzeAndTranslate({
    seriesId: 'mt',
    sourceLang: 'en',
    targetLang: 'tr',
    segments: [{ id: '1', start: 0, end: 2, text: 'I should stay calm.' }],
    episodeBrief: {
      episodeSummary: 'S',
      characters: [{ canonicalName: 'Rudeus Greyrat', voiceAgeMode: 'single' }],
      scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
    }
  });
  assert.equal(combinedBriefSeen[0].characters[0].voiceAgeMode, 'dual');
  assert.equal(combined.episodeBrief.characters[0].voiceAgeMode, 'dual');
});
