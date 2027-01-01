import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { STUDIO_PRESETS } from '../../shared/studio-presets';
import type { CombinedBatchItem, CombinedLineResult, TranslationInputItem } from '../modules/ai/ai.types';
import { CombinedPipelineService, type CombinedEpisodeRequest } from '../modules/dubbing/combined-pipeline.service';
import { resolveVoiceprintsPath, type DubbingContext } from '../modules/dubbing/dubbing-context';
import { DiarizationService, type DiarizationDeps } from '../modules/dubbing/diarization.service';
import { execFilePromise } from '../modules/dubbing/dubbing.types';
import { runEpisodeRecon, type EpisodeBrief } from '../modules/dubbing/episode-recon.service';
import { selectUncertainLinesForFrameVerification, type SceneSpeakerVerifierDeps } from '../modules/dubbing/scene-speaker-verifier.service';
import { TtsReferenceService } from '../modules/dubbing/tts-reference.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, type VoiceprintScope } from '../services/config.service';

const paul = 'Paul Greyrat';
const brief: EpisodeBrief = {
  episodeSummary: 'Paul speaks during a trip.',
  characters: [{ canonicalName: paul, voiceAgeMode: 'single' }],
  scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
};

function subtitle(id: string, start: number) {
  return { id, start, end: start + 3, text: 'I am glad you are here.' };
}

function line(id: string, speaker: string, voice = 'onyx'): CombinedLineResult {
  return {
    id, speaker, voice, speakingStyle: 'Speaking calmly', speakerReason: 'Dialogue in the scene.',
    translatedText: 'I am glad you are here.'
  };
}

async function tempRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dub91-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function combinedFixture(
  t: TestContext, voiceprintScope: VoiceprintScope,
  inputs: Array<{ subtitle: ReturnType<typeof subtitle>; line: CombinedLineResult; pitch?: number; cluster?: string }>,
  frames?: SceneSpeakerVerifierDeps
) {
  const root = await tempRoot(t);
  const getVoiceprintsPath: DubbingContext['getVoiceprintsPath'] = (seriesId, projectId, scope) => {
    const path = resolveVoiceprintsPath(root, seriesId, projectId, scope);
    if (path) mkdirSync(dirname(path), { recursive: true });
    return path;
  };
  const ctx = {
    getVideosRoot: () => root, getVoiceprintsPath,
    cleanSubtitleText: (text: string) => text,
    beginJob: () => new AbortController(), endJob: () => {},
    waitIfPaused: async () => {}, emitProgress: () => {}, runWithRateLimitRetry: (fn: () => unknown) => fn(),
    gptService: {
      setActiveUsageContext: () => {},
      analyzeAndTranslateCombinedBatch: async (items: CombinedBatchItem[]) =>
        items.map(({ id }) => inputs.find(({ line }) => line.id === id)!.line),
      translateBatch: async (items: TranslationInputItem[]) => Object.fromEntries(items.map(({ id, text }) => [id, text]))
    }
  } as unknown as DubbingContext;
  const diarization = new DiarizationService(ctx, {} as DiarizationDeps);
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker, camMode: 'hint-only', voiceprintScope,
      sceneFrameVerification: frames ? 'on-demand' : 'off', autoDuckOverlap: false }
  }));
  t.mock.method(ConfigService, 'getTranslationRules', () => []);
  const enriched = inputs.map(({ subtitle, pitch = 125, cluster = 'SPK_1' }) => ({
    ...subtitle, pitchHz: pitch, clusterId: cluster, audioGenderHint: pitch >= 210 ? 'female' : 'male'
  }));
  t.mock.method(diarization, 'prepareEpisodeAcoustics', async () => ({
    enriched,
    diarization: {
      segments: Object.fromEntries(enriched.map((segment) => [segment.id, {
        clusterId: segment.clusterId, voiceprintEligible: segment.pitchHz < 210
      }])),
      clusters: [{
        clusterId: 'SPK_1', medianPitchHz: 125, voiceprintCentroid: [0.6, 0.8], voiceprintSampleCount: 2
      }]
    }
  }));
  const sourceFilePath = join(root, 'scene.mp4');
  await writeFile(sourceFilePath, 'Synthetic file for mocked frame capture');
  const request: CombinedEpisodeRequest = {
    projectId: 'episode-1', seriesId: 'series-1', sourceLang: 'en', targetLang: 'en', sourceFilePath,
    episodeBrief: brief, segments: inputs.map(({ subtitle }) => subtitle)
  };
  const pipeline = new CombinedPipelineService(ctx, diarization, frames);
  return { pipeline, request, diarization, root };
}

for (const scope of ['series', 'project', 'off'] as const) {
  test('Combined saves finalized named voiceprints with scope ' + scope, async (t) => {
    const { pipeline, request, diarization, root } = await combinedFixture(t, scope, [
      { subtitle: subtitle('first', 0), line: line('first', 'Paul') },
      { subtitle: subtitle('second', 4), line: line('second', 'Paul') }
    ]);
    const result = await pipeline.runCombinedAnalyzeAndTranslate(request);
    assert.deepEqual(result.lines.map(({ speaker }) => speaker), [paul, paul]);
    const seriesFile = resolveVoiceprintsPath(root, request.seriesId, request.projectId, 'series')!;
    const projectFile = resolveVoiceprintsPath(root, request.seriesId, request.projectId, 'project')!;
    assert.equal(existsSync(seriesFile), scope === 'series');
    assert.equal(existsSync(projectFile), scope === 'project');
    const entries = diarization.listVoiceprints();
    if (scope === 'off') return assert.deepEqual(entries, []);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], {
      name: paul, voice: 'onyx', gender: 'male', embedding: [0.6, 0.8], samples: 2, scope,
      ...(scope === 'series' ? { seriesId: request.seriesId } : { projectId: request.projectId })
    });
    assert.deepEqual(diarization.listVoiceprints({ seriesId: request.seriesId, projectId: request.projectId }), entries);
    assert.deepEqual(diarization.listVoiceprints({ seriesId: 'other', projectId: 'other' }), []);
    assert.equal(diarization.deleteVoiceprint({ speakerName: 'Paul', scope, ...request }), false);
    assert.equal(diarization.deleteVoiceprint({ speakerName: paul.toUpperCase(), scope, ...request }), true);
    assert.equal(diarization.deleteVoiceprint({ speakerName: paul, scope, ...request }), false);
    assert.deepEqual(diarization.listVoiceprints(), []);
  });
}

test('Combined does not register a pure cluster carrying a generic speaker label', async (t) => {
  const generic = 'Unidentified Guild Official';
  const { pipeline, request, diarization } = await combinedFixture(t, 'series', [
    { subtitle: subtitle('first', 0), line: line('first', generic) },
    { subtitle: subtitle('second', 4), line: line('second', generic) }
  ]);
  await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.deepEqual(diarization.listVoiceprints(), []);
});

test('DUB-81 selects prefixed unidentified speaker labels for frame verification', () => {
  const labels = ['Unidentified adventurer 1', 'Unidentified Guild Official', 'Unknown Male 2',
    'Unknown Male', 'Bilinmeyen 1', 'Belirsiz ki\u015fi', 'Macerac\u0131 1', paul];
  const lines = labels.map((label, index) => line(String(index), label));
  const segments = lines.map(({ id }, index) => subtitle(id, index * 4));
  const selected = selectUncertainLinesForFrameVerification({
    mode: 'on-demand', sourceFilePath: 'test.mp4', lines, segments, episodeBrief: brief, canonicalName: (name) => name
  });
  assert.deepEqual(selected.map(({ id }) => lines[Number(id)].speaker), labels.slice(0, -1));
});

test('DUB-81 propagates a verified name to compatible unidentified lines in the same CAM++ cluster', async (t) => {
  const checked: string[] = [];
  const frames: SceneSpeakerVerifierDeps = {
    captureFrames: async ({ timestampsSec }) => timestampsSec.map((timestampSec) => ({
      timestampSec, path: 'synthetic.jpg', buffer: Buffer.from('fixture'), mimeType: 'image/jpeg'
    })),
    extractAudio: async () => new Map(),
    requestDecision: async ({ segmentIds, model = 'google/gemini-decision-2' }) => {
      checked.push(...segmentIds ?? []);
      return { model, answers: {
        is_offscreen_or_narration: { type: 'noul', noul: 0.05 },
        visible_matches_speaker: { type: 'noul', noul: 0.94 },
        speaker: { type: 'choice', choice: paul, confidence: 0.94, probabilities: { [paul]: 0.94, unknown: 0.06 } }
      } };
    }
  };
  const { pipeline, request, diarization } = await combinedFixture(t, 'series', [
    { subtitle: subtitle('verified', 0), line: line('verified', 'Unidentified Guild Official') },
    { subtitle: subtitle('same', 90), line: line('same', 'Unknown Male 2') },
    { subtitle: subtitle('different-pitch', 110), line: line('different-pitch', 'Unidentified adventurer 1', 'nova'), pitch: 220 },
    { subtitle: subtitle('different-cluster', 130), line: line('different-cluster', 'Bilinmeyen 1'), cluster: 'SPK_2' }
  ], frames);
  const result = await pipeline.runCombinedAnalyzeAndTranslate(request);
  assert.deepEqual(checked, ['verified']);
  assert.deepEqual(result.lines.map(({ speaker }) => speaker),
    [paul, paul, 'Unidentified adventurer 1', 'Bilinmeyen 1']);
  assert.deepEqual(result.speakerChangedIds, ['verified', 'same']);
  assert.equal(diarization.listVoiceprints({ seriesId: request.seriesId })[0]?.name, paul);
});

test('episode recon keeps generic extras out of the brief and requests canonical narrator names', async () => {
  const result = await runEpisodeRecon({ segments: [subtitle('first', 0)] }, {
    chat: async ({ messages }) => {
      assert.match(String(messages[0].content), /always use the canonical character name/);
      return { role: 'assistant', content: JSON.stringify({
        ...brief, characters: [...brief.characters, { canonicalName: 'Unidentified kidnappers' }],
        scenes: [{ startSec: 0, endSec: 3, title: 'Letter', presentCharacters: [paul, 'Unidentified adventurers'] }]
      }) };
    }
  });
  assert.deepEqual(result.characters.map(({ canonicalName }) => canonicalName), [paul]);
  assert.deepEqual(result.scenes[0].presentCharacters, [paul]);
});

async function referenceFixture(t: TestContext) {
  const root = await tempRoot(t);
  const service = () => new TtsReferenceService({
    getVideosRoot: () => root,
    getProjectSubDir: (projectId) => {
      const path = join(root, 'projects', projectId, 'refs');
      mkdirSync(path, { recursive: true });
      return path;
    },
    probeAudioDuration: async () => 3
  });
  const sourcePath = join(root, 'clean.wav');
  await execFilePromise('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=180:sample_rate=44100:duration=15',
    '-af', 'volume=4', '-c:a', 'pcm_s16le', sourcePath
  ]);
  const timeline = [
    { ...subtitle('child', 0), ...line('child', 'Child Rudeus Greyrat', 'nova') },
    { ...subtitle('adult', 3), ...line('adult', 'Adult Rudeus Greyrat') },
    { ...subtitle('extra', 6), ...line('extra', 'Unidentified adventurers') },
    { ...subtitle('lead', 9), ...line('lead', paul) },
    { ...subtitle('shout', 12), ...line('shout', 'Lilia Greyrat'), speakingStyle: 'shouting' }
  ];
  return { root, service, sourcePath, timeline, projectId: 'ep2', seriesId: 'series-1' };
}

test('series ref CRUD stores normalized clips with distinct age identities and rejects generic speakers', async (t) => {
  const fixture = await referenceFixture(t);
  const { root, seriesId, sourcePath } = fixture;
  const refs = fixture.service();
  const child = refs.promoteSeriesGoldenRef({ seriesId, sourcePath, speakerName: 'Child Rudeus Greyrat', sampleText: 'Hello.' });
  const adult = refs.promoteSeriesGoldenRef({ seriesId, sourcePath, speakerName: 'Adult Rudeus Greyrat', pinned: false });
  assert.deepEqual(fixture.service().listSeriesGoldenRefs(seriesId), [child, adult]);
  assert.equal(child.speakerKey, 'child rudeus greyrat');
  assert.equal(adult.speakerKey, 'adult rudeus greyrat');
  assert.equal(child.pinned, true);
  assert.notEqual(child.path, adult.path);
  const manifest = JSON.parse(readFileSync(join(root, 'series-refs', seriesId, 'manifest.json'), 'utf8'));
  assert.equal(manifest[0].path, basename(child.path));
  const { stdout } = await execFilePromise('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', child.path
  ]);
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: 'pcm_s16le', sample_rate: '24000', channels: 1 }]);
  for (const speakerName of ['Unidentified adventurers', 'Unknown Male 2', 'Macerac\u0131 1', 'Guild Official', 'Adventurer']) {
    assert.throws(() => refs.promoteSeriesGoldenRef({ seriesId, sourcePath, speakerName }), /named speaker/);
  }
  assert.throws(() => refs.promoteSeriesGoldenRef({ seriesId: '../outside', sourcePath, speakerName: paul }), /series ID/);
  assert.equal(refs.deleteSeriesGoldenRef(seriesId, child.speakerKey), true);
  assert.equal(refs.deleteSeriesGoldenRef(seriesId, child.speakerKey), false);
  assert.equal(existsSync(child.path), false);
  assert.deepEqual(refs.listSeriesGoldenRefs(seriesId), [adult]);
  assert.deepEqual(refs.listSeriesGoldenRefs('other-series'), []);
  const replacement = refs.promoteSeriesGoldenRef({ seriesId, sourcePath, speakerName: 'Adult Rudeus Greyrat' });
  assert.deepEqual(refs.listSeriesGoldenRefs(seriesId), [replacement]);
  assert.equal(existsSync(adult.path), false);
});

test('series scope inherits pinned refs, respects project overrides, and only promotes clean named samples', async (t) => {
  const fixture = await referenceFixture(t);
  const { seriesId, projectId, sourcePath, timeline } = fixture;
  const refs = fixture.service();
  const child = refs.promoteSeriesGoldenRef({
    seriesId, sourcePath, speakerName: 'Child Rudeus Greyrat', sampleText: 'Original line'
  });
  const key = child.speakerKey;
  const localSettings = { ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: 'fixed' as const };
  const seriesSettings = { ...localSettings, ttsRefScope: 'series' as const, sendRefTranscriptText: true };
  const missingSource = join(fixture.root, 'missing.wav');
  const options = { seriesId, settings: seriesSettings };
  const request = {
    projectId, seriesId, timeline, group: { start: 0, end: 3, segmentIds: ['child'] },
    speakerKey: key, fixedRefs: [], maxRefs: 1, settings: seriesSettings
  };
  assert.deepEqual((await refs.prepareSpeakerReferenceClips(projectId, missingSource, timeline, 1, undefined, options))
    .get(key), [child.path]);
  assert.deepEqual((await refs.resolveSegmentReferences(request)).refs, [{ path: child.path, text: 'Original line' }]);
  const perLine = await refs.resolveSegmentReferences({
    ...request, sourceFilePath: sourcePath, settings: { ...seriesSettings, ttsRefMode: 'per-line' }
  });
  assert.deepEqual(perLine.refs, [{ path: child.path, text: 'Original line' }]);

  let localPath = '';
  for (const ttsRefScope of ['project', 'off'] as const) {
    const settings = { ...localSettings, ttsRefScope };
    const local = await refs.prepareSpeakerReferenceClips(projectId, sourcePath, timeline, 1, undefined, { seriesId, settings });
    localPath = local.get(key)![0];
    assert.notEqual(localPath, child.path);
    assert.deepEqual((await refs.resolveSegmentReferences({ ...request, fixedRefs: [child.path], settings })).refs, []);
    assert.deepEqual(refs.listSeriesGoldenRefs(seriesId), [child]);
  }
  refs.setSpeakerRefOverride(projectId, key, localPath);
  const inherited = await refs.prepareSpeakerReferenceClips(projectId, sourcePath, timeline, 2, undefined, options);
  assert.deepEqual(inherited.get(key), [localPath, child.path]);
  assert.deepEqual((await refs.resolveSegmentReferences({ ...request, fixedRefs: inherited.get(key)! })).refs, [localPath]);
  const stored = refs.listSeriesGoldenRefs(seriesId);
  assert.equal(stored.find(({ speakerKey }) => speakerKey === key)?.path, child.path);
  assert.deepEqual(stored.filter(({ pinned }) => !pinned).map(({ speakerKey }) => speakerKey).sort(),
    ['adult rudeus greyrat', 'paul greyrat']);
  assert.ok(stored.filter(({ pinned }) => !pinned).every(({ bucket }) => bucket === 'neutral'));
  const paulRef = stored.find(({ speakerName }) => speakerName === paul)!;
  const nextEpisode = await fixture.service().prepareSpeakerReferenceClips('ep3', undefined, timeline, 1, undefined, options);
  assert.deepEqual(nextEpisode.get(paulRef.speakerKey), [paulRef.path]);
});

test('reference scopes normalize old settings and follow the studio presets', (t) => {
  let stored: unknown = { dubbing: { ttsRefScope: 'invalid' } };
  t.mock.method(ConfigService, 'get', () => stored);
  assert.equal(ConfigService.getStudioSettings().dubbing.ttsRefScope, 'project');
  for (const ttsRefScope of ['project', 'series', 'off'] as const) {
    stored = { dubbing: { ttsRefScope } };
    assert.equal(ConfigService.getStudioSettings().dubbing.ttsRefScope, ttsRefScope);
  }
  assert.equal(STUDIO_PRESETS.fast.dubbing?.ttsRefScope, 'project');
  assert.equal(STUDIO_PRESETS.balanced.dubbing?.ttsRefScope, 'project');
  assert.equal(STUDIO_PRESETS.studio.dubbing?.ttsRefScope, 'series');
});
