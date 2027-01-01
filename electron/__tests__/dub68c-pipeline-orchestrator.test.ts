import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CombinedLineResult } from '../modules/ai/ai.types';
import { selectClipsForAudioJudge, type AudioJudgeReport } from '../modules/dubbing/audio-judge.service';
import type { EpisodeBrief } from '../modules/dubbing/episode-recon.service';
import {
  classifyPipelineFeedback, PipelineOrchestratorService,
  type PipelineCheckpoint, type PipelineMode, type PipelineStatus
} from '../modules/dubbing/pipeline-orchestrator.service';
import { ConfigService } from '../services/config.service';
import { SeriesBrainService } from '../services/series-brain.service';
import { SeriesRegistry } from '../modules/series-brain/series-registry';

type Dependencies = ConstructorParameters<typeof PipelineOrchestratorService>[0];
const projectId = 'project-1';
const firstLine: CombinedLineResult = {
  id: 'line-a', translatedText: 'Merhaba', speaker: 'Roxy', voice: 'nova', speakingStyle: 'Warm', speakerReason: 'Dialogue'
};
const secondLine: CombinedLineResult = { ...firstLine, id: 'line-b', translatedText: 'Görüşürüz' };
const brief: EpisodeBrief = {
  episodeSummary: 'The reunion', characters: [], scenes: [], glossary: [], userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
};
const judgeReport: AudioJudgeReport = {
  dubTrackPath: 'repaired.mp3', autoRepair: true, tier1Passed: 1, selectedSuspectCount: 1, spotCheckCount: 0,
  selected: [], deferredSuspects: [], advice: [], repairs: [], repairRounds: 1,
  acceptedSegmentIds: [], fitBySegmentId: {}, appliedSegmentUpdates: [{ id: firstLine.id, translatedText: 'Selam', speakingStyle: 'Soft', volume: 0.7 }]
};

function request(mode: PipelineMode, seriesId?: string) {
  return {
    projectId, mode, seriesId, sourceLang: 'en', targetLang: 'tr', duration: 4,
    segments: [
      { id: firstLine.id, text: 'Hello', start: 0, end: 1 },
      { id: secondLine.id, text: 'Goodbye', start: 2, end: 3 }
    ]
  };
}

function fixture(t: TestContext, overrides: Partial<Dependencies> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dub68c-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const updates: PipelineCheckpoint[] = [];
  const calls: string[] = [];
  const deps: Dependencies = {
    projectDirectory: () => directory,
    runRecon: async () => { calls.push('recon'); return brief; },
    runCombined: async () => {
      calls.push('combined');
      return { episodeBrief: brief, lines: [firstLine, secondLine], speakerChangedIds: [secondLine.id] };
    },
    runDub: async (input) => {
      calls.push('dub');
      assert.equal(input.segments[0].translatedText, firstLine.translatedText);
      return { dubTrackPath: 'dub.mp3', synthesizedIds: [firstLine.id, secondLine.id] };
    },
    runDubFeedbackRepair: async (input) => {
      calls.push('feedback-repair');
      assert.equal(input.dubTrackPath, 'dub.mp3');
      assert.equal(input.autoRepair, true);
      return judgeReport;
    },
    appendSeriesNote: () => assert.fail('Unexpected series write'),
    onUpdated: (checkpoint) => updates.push(checkpoint),
    ...overrides
  };
  const create = () => new PipelineOrchestratorService(deps);
  return { service: create(), create, calls, updates, directory };
}

async function waitForStatus(service: PipelineOrchestratorService, status: PipelineStatus): Promise<PipelineCheckpoint> {
  // The fake stages resolve through promises only. Drain the current microtask queue.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const state = service.getPipelineState(projectId);
  assert.equal(state?.status, status, state?.error);
  assert.ok(state);
  return state;
}

async function reviewCombined(service: PipelineOrchestratorService) {
  service.startUnifiedPipeline({ ...request('stepped'), mediaId: 'episode' });
  await waitForStatus(service, 'waiting_review');
  service.resumePipeline(projectId);
  const state = await waitForStatus(service, 'waiting_review');
  assert.equal(state.currentStage, 'combined');
  return state;
}

test('DUB-79 reloads saved edits by id at both review boundaries, including after restart', async (t) => {
  const edit = { speaker: 'Eris', voice: 'alloy', translatedText: 'Dur!', speakingStyle: 'Urgent' };
  const expected = { ...firstLine, ...edit };
  const { service, create, directory } = fixture(t, {
    runDub: async ({ segments }) => {
      assert.deepEqual(segments[0], { ...expected, originalText: 'Hello', start: 0, end: 1 });
      return { dubTrackPath: 'dub.mp3', synthesizedIds: [firstLine.id] };
    },
    runDubFeedbackRepair: async ({ segments }) => {
      assert.equal(segments[0].voice, 'echo');
      assert.equal(segments[0].translatedText, edit.translatedText);
      return judgeReport;
    }
  });
  const save = (state: PipelineCheckpoint, voice: string) => writeFileSync(join(directory, 'project.json'), JSON.stringify({
    id: projectId, mediaAssets: [{ id: 'episode' }],
    appliedPipelineOutput: { runId: state.runId, revision: state.output!.revision },
    segments: [{ id: 'unrelated' }, { id: firstLine.id, ...edit, voice, start: 99, speakerReason: 'old' }]
  }));
  save(await reviewCombined(service), edit.voice);
  const resumed = create();
  resumed.resumePipeline(projectId);
  const dub = await waitForStatus(resumed, 'waiting_review');
  assert.deepEqual(dub.output?.lines, [expected, secondLine]);
  save(dub, 'echo');
  resumed.submitPipelineFeedback(projectId, { stage: 'dub', text: '#1 daha yumuşak olsun.' });
  resumed.resumePipeline(projectId);
  const repaired = await waitForStatus(resumed, 'waiting_review');
  assert.deepEqual(repaired.output?.lines[0], {
    ...expected, voice: 'echo', translatedText: 'Selam', speakingStyle: 'Soft', volume: 0.7
  });
});

for (const mismatch of ['run', 'revision', 'media']) {
  test(`DUB-79 ignores saved lines from a different ${mismatch}`, async (t) => {
    const { service, directory } = fixture(t);
    const state = await reviewCombined(service);
    writeFileSync(join(directory, 'project.json'), JSON.stringify({
      id: projectId, mediaAssets: [{ id: mismatch === 'media' ? 'other' : 'episode' }],
      appliedPipelineOutput: {
        runId: mismatch === 'run' ? 'other' : state.runId,
        revision: state.output!.revision - (mismatch === 'revision' ? 1 : 0)
      },
      segments: [{ ...firstLine, translatedText: 'stale' }]
    }));
    service.resumePipeline(projectId);
    const dub = await waitForStatus(service, 'waiting_review');
    assert.deepEqual(dub.output?.lines, [firstLine, secondLine]);
  });
}

test('DUB-68C stepped runs Recon, Combined and Dub with durable review boundaries', async (t) => {
  const { service, create, calls, updates, directory } = fixture(t);
  assert.equal(service.getPipelineState(projectId), null);
  service.startUnifiedPipeline(request('stepped'));
  const file = join(directory, 'pipeline-checkpoint.json');

  let current = service;
  for (const stage of ['recon', 'combined', 'dub']) {
    const state = await waitForStatus(current, 'waiting_review');
    assert.equal(state.currentStage, stage);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.currentStage, stage);
    assert.equal(stored.status, 'waiting_review');
    assert.ok(stored.request.segments.length);
    assert.equal(Object.hasOwn(state, 'request'), false);
    current = create();
    assert.deepEqual(current.getPipelineState(projectId), state);
    current.resumePipeline(projectId);
  }
  const final = await waitForStatus(current, 'completed');
  assert.deepEqual(calls, ['recon', 'combined', 'dub']);
  assert.deepEqual(final.combinedSummary, { totalSegments: 2, speakerChangedCount: 1, deltaRetranslatedCount: 1, speakerChangedIds: ['line-b'] });
  assert.ok((final.activityLog?.length ?? 0) >= 4);
  assert.equal(final.output?.dub?.dubTrackPath, 'dub.mp3');
  assert.deepEqual(final.output?.lines, [firstLine, secondLine]);
  assert.equal(final.judgeReport, undefined);
  assert.equal(updates.filter(({ status }) => status === 'waiting_review').length, 3);
  assert.deepEqual(readdirSync(directory), ['pipeline-checkpoint.json']);
  assert.equal(current.resetPipeline(projectId), true);
  assert.equal(current.getPipelineState(projectId), null);
});

test('DUB-90 autopilot runs UVR, Recon, Combined and Dub and completes directly', async (t) => {
  const { service, calls, updates } = fixture(t, {
    ensureUvr: async () => {
      calls.push('uvr');
      return { vocalPath: 'voice.mp3' };
    }
  });
  service.startUnifiedPipeline({ ...request('autopilot'), sourceFilePath: 'episode.mkv' });
  const final = await waitForStatus(service, 'completed');
  assert.deepEqual(calls, ['uvr', 'recon', 'combined', 'dub']);
  assert.deepEqual([...new Set(updates.map(({ currentStage }) => currentStage))], ['recon', 'combined', 'dub', 'completed']);
  assert.equal(final.uvrStatus, 'done');
  assert.equal(final.stageProgress?.subStage, 'dub');
  assert.equal(final.judgeReport, undefined);
});

test('DUB-90 repairs only newly requested lines after Dub and can retry without a full re-dub', async (t) => {
  const { service, calls } = fixture(t, {
    runDubFeedbackRepair: async (input) => {
      calls.push('feedback-repair');
      assert.deepEqual(input.feedbackSegmentIds, ['line-a']);
      assert.deepEqual(input.userFeedbackNotes, ['#1 [subtitle ID: line-a] daha yumuşak olsun.']);
      assert.equal(input.dubTrackPath, 'dub.mp3');
      assert.equal(input.feedbackOnly, true);
      assert.equal(input.maxSuspectClips, 0);
      assert.equal(input.randomSpotCheckCount, 0);
      assert.equal(input.autoRepair, true);
      if (calls.filter((call) => call === 'feedback-repair').length === 1) throw new Error('Temporary repair failure');
      return judgeReport;
    }
  });
  await reviewCombined(service);
  service.submitPipelineFeedback(projectId, { stage: 'combined', text: '#2 daha kısa olsun.' });
  service.resumePipeline(projectId);
  await waitForStatus(service, 'waiting_review');
  service.resumePipeline(projectId);
  const dub = await waitForStatus(service, 'waiting_review');
  service.submitPipelineFeedback(projectId, { stage: 'dub', text: '#1 daha yumuşak olsun.' });

  service.resumePipeline(projectId);
  assert.equal((await waitForStatus(service, 'error')).currentStage, 'dub');
  service.resumePipeline(projectId);
  const repaired = await waitForStatus(service, 'waiting_review');
  assert.equal(repaired.currentStage, 'dub');
  assert.equal(repaired.output?.revision, dub.output!.revision + 1);
  assert.equal(repaired.output?.dub?.dubTrackPath, 'repaired.mp3');
  assert.deepEqual(repaired.output?.lines, [
    { ...firstLine, translatedText: 'Selam', speakingStyle: 'Soft', volume: 0.7 }, secondLine
  ]);
  assert.deepEqual(repaired.judgeReport, judgeReport);
  service.resumePipeline(projectId);
  await waitForStatus(service, 'completed');
  assert.deepEqual(calls, ['recon', 'combined', 'combined', 'dub', 'feedback-repair', 'feedback-repair']);
});

test('DUB-90 migrates unfinished and completed legacy Judge checkpoints on read', async (t) => {
  const { service, create, directory, calls } = fixture(t);
  await reviewCombined(service);
  service.resumePipeline(projectId);
  await waitForStatus(service, 'waiting_review');
  const file = join(directory, 'pipeline-checkpoint.json');
  const dub = JSON.parse(readFileSync(file, 'utf8'));
  for (const [status, stageComplete] of [['running', false], ['waiting_review', true], ['completed', false]] as const) {
    writeFileSync(file, JSON.stringify({
      ...dub, currentStage: 'judge', status, stageComplete,
      stageProgress: { ...dub.stageProgress, subStage: 'judge' },
      activityLog: [{ ts: 1, stage: 'judge', message: 'Old judge log' }],
      judgeReport
    }));
    const reopened = create();
    const migrated = reopened.getPipelineState(projectId);
    const finished = stageComplete || status === 'completed';
    assert.equal(migrated?.currentStage, finished ? 'completed' : 'dub');
    assert.equal(migrated?.status, finished ? 'completed' : 'paused');
    assert.equal(migrated?.stageProgress?.subStage, 'dub');
    assert.equal(migrated?.activityLog?.[0].stage, 'dub');
    assert.deepEqual(migrated?.judgeReport, judgeReport);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stageComplete, !finished);
    reopened.resumePipeline(projectId);
    await waitForStatus(reopened, 'completed');
  }
  assert.deepEqual(calls, ['recon', 'combined', 'dub']);
});

test('DUB-73 persists UVR timing updates before recon and carries them into Combined', async (t) => {
  const timing = { id: firstLine.id, start: 0.1, end: 0.6, recoveredTailSec: 0.4 };
  const { service, create } = fixture(t, {
    ensureUvr: async () => ({ instrumentalPath: 'background.mp3', vocalPath: 'voice.mp3', segmentTimingUpdates: [timing] }),
    runRecon: async (input) => {
      assert.equal(input.segments[0].end, timing.end);
      return brief;
    },
    runCombined: async (input) => {
      assert.equal(input.vocalPath, 'voice.mp3');
      assert.equal(input.segments[0].start, timing.start);
      assert.equal(input.segments[0].end, timing.end);
      assert.equal(input.segments[1].end, 3);
      return { episodeBrief: brief, lines: [firstLine, secondLine], speakerChangedIds: [] };
    }
  });
  service.startUnifiedPipeline({ ...request('stepped'), sourceFilePath: 'episode.mkv' });
  const recon = await waitForStatus(service, 'waiting_review');
  assert.deepEqual(recon.output?.uvr?.segmentTimingUpdates, [timing]);
  const reopened = create();
  reopened.resumePipeline(projectId);
  const combined = await waitForStatus(reopened, 'waiting_review');
  assert.equal(combined.currentStage, 'combined');
  assert.deepEqual(combined.output?.uvr?.segmentTimingUpdates, [timing]);
});

test('DUB-68C autopilot pauses at a stage boundary and resumes after reopening', async (t) => {
  const { promise, resolve } = Promise.withResolvers<EpisodeBrief>();
  const { service, create, calls } = fixture(t, { runRecon: () => promise });
  service.startUnifiedPipeline(request('autopilot'));
  assert.throws(() => service.startUnifiedPipeline({ ...request('autopilot'), projectId: 'other' }), /PIPELINE_BUSY/);
  assert.equal(service.pausePipeline(projectId).pauseRequested, true);
  assert.equal(service.getPipelineState(projectId)?.status, 'running');
  resolve(brief);
  assert.equal((await waitForStatus(service, 'paused')).currentStage, 'recon');
  assert.deepEqual(calls, []);

  const reopened = create();
  reopened.resumePipeline(projectId);
  await waitForStatus(reopened, 'completed');
  assert.deepEqual(calls, ['combined', 'dub']);
});

test('DUB-68C restores a running checkpoint as paused after an interrupted app session', async (t) => {
  const { service, create, directory, calls } = fixture(t);
  service.startUnifiedPipeline(request('stepped'));
  await waitForStatus(service, 'waiting_review');
  const file = join(directory, 'pipeline-checkpoint.json');
  const checkpoint = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...checkpoint, currentStage: 'combined', status: 'running', stageComplete: false }));
  const reopened = create();
  assert.equal(reopened.getPipelineState(projectId)?.status, 'paused');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'paused');
  reopened.resumePipeline(projectId);
  assert.equal((await waitForStatus(reopened, 'waiting_review')).currentStage, 'combined');
  assert.deepEqual(calls, ['recon', 'combined']);
});

test('DUB-68C autopilot persists a finished combined batch and skips its model work on resume', async (t) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const batchesProcessed: number[] = [];
  const { service, create, directory } = fixture(t, {
    runCombined: async (_request, options) => {
      await promise;
      const saved = options.completedBatches ?? [];
      const lines = [firstLine, secondLine];
      for (let index = saved.length; index < lines.length; index++) {
        batchesProcessed.push(index);
        await options.onBatchDone?.({ batchIndex: index, totalBatches: lines.length, lines: [lines[index]] });
      }
      return { episodeBrief: brief, lines, speakerChangedIds: [] };
    }
  });
  service.startUnifiedPipeline(request('autopilot'));
  assert.equal((await waitForStatus(service, 'running')).currentStage, 'combined');
  service.pausePipeline(projectId);
  resolve();
  const paused = await waitForStatus(service, 'paused');
  assert.equal(paused.currentStage, 'combined');
  assert.deepEqual(paused.combinedProgress, { completedBatches: 1, totalBatches: 2 });
  assert.deepEqual(batchesProcessed, [0]);
  const stored = JSON.parse(readFileSync(join(directory, 'pipeline-checkpoint.json'), 'utf8'));
  assert.deepEqual(stored.combinedBatches[0].lines, [firstLine]);

  const reopened = create();
  reopened.resumePipeline(projectId);
  await waitForStatus(reopened, 'completed');
  assert.deepEqual(batchesProcessed, [0, 1]);
});

test('DUB-68C retries the failed stage and routes review feedback before continuing', async (t) => {
  const combinedNotes: Array<readonly string[] | undefined> = [];
  const { service } = fixture(t, {
    runCombined: async (input) => {
      combinedNotes.push(input.userFeedbackNotes);
      if (combinedNotes.length === 1) throw new Error('temporary provider error');
      return { episodeBrief: brief, lines: [firstLine, secondLine], speakerChangedIds: [] };
    }
  });
  service.startUnifiedPipeline(request('stepped'));
  await waitForStatus(service, 'waiting_review');
  service.submitPipelineFeedback(projectId, { stage: 'recon', text: 'Bu sahnede Roxy daha yumuşak konuşsun.' });
  service.resumePipeline(projectId);
  assert.equal((await waitForStatus(service, 'error')).currentStage, 'combined');
  service.resumePipeline(projectId);
  assert.equal((await waitForStatus(service, 'waiting_review')).currentStage, 'combined');

  service.submitPipelineFeedback(projectId, { stage: 'combined', text: 'Satır 2 daha kısa olsun.' });
  service.resumePipeline(projectId);
  const rerun = await waitForStatus(service, 'waiting_review');
  assert.equal(rerun.currentStage, 'combined');
  assert.deepEqual(rerun.episodeBrief?.userFeedbackNotes, [
    'Bu sahnede Roxy daha yumuşak konuşsun.', 'Satır 2 daha kısa olsun.'
  ]);
  assert.deepEqual(combinedNotes.at(-1), [
    'Satır 2 [subtitle ID: line-b] daha kısa olsun.', 'Bu sahnede Roxy daha yumuşak konuşsun.'
  ]);
  service.resumePipeline(projectId);
  assert.equal((await waitForStatus(service, 'waiting_review')).currentStage, 'dub');
});

test('DUB-68C prioritizes a requested clip even when a previous judge accepted it', () => {
  const result = selectClipsForAudioJudge([
    { groupId: 'accepted', segmentIds: ['line-b'], playStart: 1, playEnd: 2, judgeAccepted: true },
    { groupId: 'flagged', segmentIds: ['line-a'], playStart: 0, playEnd: 1, needsReview: true }
  ], {}, { feedbackSegmentIds: ['line-b'], maxSuspectClips: 1 });
  assert.equal(result.selected[0].groupId, 'accepted');
  assert.deepEqual(result.selected[0].reasons, ['user-feedback']);
  assert.equal(result.deferredSuspects[0].groupId, 'flagged');
});

test('DUB-68C classifies local and series feedback in Turkish and English', () => {
  for (const text of [
    '#76 için hitap daha resmî olsun.', 'Satır 12: terim yanlış.', 'Bu sahnede tek ses kullan.',
    'The tone on line 8 is too cold.', 'Bu cümle yanlış.'
  ]) assert.equal(classifyPipelineFeedback(text), 'episode', text);
  for (const text of [
    'Roxy için tek ses kullan.', 'Hitap her zaman resmî olsun.', 'Sözlük: mana → büyü gücü.',
    'Seri genelinde karakter tonu daha sıcak olsun.', 'Always use a single voice for Roxy.'
  ]) assert.equal(classifyPipelineFeedback(text), 'series_candidate', text);
});

test('DUB-68C only writes an approved series note and deduplicates approvals', async (t) => {
  let brain: SeriesBrainService;
  let linkedSeriesId: string;
  const { service, create, directory } = fixture(t, {
    appendSeriesNote: (id, note) => {
      assert.equal(id, projectId);
      brain.appendSeriesNote(linkedSeriesId, note);
    }
  });
  t.mock.method(ConfigService, 'getVideosDirectory', () => directory);
  brain = Object.assign(Object.create(SeriesBrainService.prototype), {
    registry: new SeriesRegistry(() => {})
  }) as SeriesBrainService;
  const series = brain.createSeries('Roxy');
  linkedSeriesId = series.id;
  brain.saveSeries({ ...series, notes: 'Existing rule' });
  service.startUnifiedPipeline(request('stepped', series.id));
  await waitForStatus(service, 'waiting_review');

  const first = service.submitPipelineFeedback(projectId, { stage: 'recon', text: 'Hitap her zaman\nresmî olsun.' });
  const approvedId = first.feedbackHistory[0].id;
  const second = service.submitPipelineFeedback(projectId, { stage: 'recon', text: 'hitap her zaman  resmî olsun.' });
  const duplicateId = second.feedbackHistory[1].id;
  const third = service.submitPipelineFeedback(projectId, { stage: 'recon', text: 'Roxy için tek ses kullan.' });
  const dismissedId = third.feedbackHistory[2].id;
  assert.equal(brain.getSeries(series.id)?.notes, 'Existing rule');
  assert.ok(third.feedbackHistory.every(({ seriesNoteDecision }) => seriesNoteDecision === 'pending'));

  const reopened = create();
  reopened.resolveSeriesNoteFeedback(projectId, approvedId, 'approve');
  reopened.resolveSeriesNoteFeedback(projectId, duplicateId, 'approve');
  const resolved = reopened.resolveSeriesNoteFeedback(projectId, dismissedId, 'dismiss');
  reopened.resolveSeriesNoteFeedback(projectId, dismissedId, 'approve');
  assert.equal(brain.getSeries(series.id)?.notes, 'Existing rule\nHitap her zaman resmî olsun.');
  assert.deepEqual(resolved.feedbackHistory.map(({ seriesNoteDecision }) => seriesNoteDecision),
    ['approved', 'approved', 'dismissed']);
  assert.deepEqual(create().getPipelineState(projectId), resolved);
});
