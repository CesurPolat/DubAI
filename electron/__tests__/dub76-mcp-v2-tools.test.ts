import assert from 'node:assert/strict';
import test from 'node:test';
import type { PipelineCheckpoint } from '../modules/dubbing/pipeline-orchestrator.service';
import type { McpToolArguments, McpToolHandlerContext, McpToolDefinition, WorkspaceStateSnapshot } from '../modules/mcp/mcp.types';
import { dubbingTools } from '../modules/mcp/tools/dubbing.tools';
import { pipelineStudioTools } from '../modules/mcp/tools/pipeline-studio.tools';
import { ConfigService } from '../services/config.service';
import { McpServerService } from '../services/mcp-server.service';

const clipPath = 'refs/paul/clip.wav';

function fixture() {
  const workspace: WorkspaceStateSnapshot = {
    activeProjectId: 'episode',
    projects: [{
      id: 'episode', name: 'Episode', episodeKey: 's01e02', seriesId: 'series',
      sourceLang: 'en', targetLang: 'tr', activeMediaId: 'video',
      mediaAssets: [
        { id: 'other', name: 'Other', filePath: 'other.mp4' },
        {
          id: 'video', name: 'Episode', filePath: 'fallback.mp4', localFilePath: 'local.mp4',
          vocalPath: 'vocals.wav', dubTrackPath: 'dub.wav', duration: 120
        }
      ],
      segments: [
        {
          id: 'a', start: 0, end: 2, status: 'dubbed', speaker: 'Paul', voice: 'nova',
          originalText: 'Hello', translatedText: 'Merhaba', speakerReason: 'Recognized voice',
          dubFit: { status: 'clipped', tempo: 1.1, needsReview: true },
          prosodyHint: 'soft', audioEmotion: 'calm', volume: 1.2, forceInstructions: true
        },
        {
          id: 'b', start: 2, end: 4, status: 'dubbed', speaker: 'Paul', voice: 'nova',
          originalText: 'Goodbye', translatedText: 'Hoşça kal', dubFit: { status: 'clipped', tempo: 1.1 }
        },
        {
          id: 'c', start: 4, end: 5, status: 'draft', speaker: '', voice: '',
          originalText: '', translatedText: 'Evet'
        }
      ]
    }]
  };
  const project = workspace.projects[0];
  const saves: WorkspaceStateSnapshot[] = [];
  const context: McpToolHandlerContext = {
    dubbingService: {} as McpToolHandlerContext['dubbingService'],
    seriesBrainService: {} as McpToolHandlerContext['seriesBrainService'],
    mangaService: {} as McpToolHandlerContext['mangaService'],
    loadWorkspace: () => workspace,
    resolveProject: () => project,
    saveWorkspace: (saved) => saves.push(saved),
    emitSync: () => {}
  };
  const invoke = (name: string, args: McpToolArguments = {}) => {
    const tool = [...pipelineStudioTools, ...dubbingTools].find((item) => item.name === name);
    assert.ok(tool, name);
    return tool.handler(context, args);
  };
  return { context, project, saves, invoke };
}

test('tools/list preserves all 17 existing names and appends the five Studio tools', async () => {
  // Avoid real Electron IPC and network listeners while exercising the JSON-RPC listing.
  const getListing = McpServerService.prototype['handleJsonRpcMessage'];
  const outcome = await getListing.call(Object.create(McpServerService.prototype), {
    jsonrpc: '2.0', id: 1, method: 'tools/list'
  }, '');
  const { tools } = outcome.response?.result as { tools: McpToolDefinition[] };
  assert.deepEqual(tools.map(({ name }) => name), [
    'list_projects', 'get_project_summary', 'read_subtitles', 'update_subtitles',
    'assign_speaker_voice', 'list_voices', 'run_partial_dub', 'translate_segments',
    'list_series', 'get_series', 'create_series', 'search_series_wiki', 'search_series_rag',
    'get_llm_traces', 'get_manga_state', 'capture_video_frames', 'capture_anicli_frames',
    'get_studio_settings', 'get_pipeline_state', 'control_pipeline', 'preview_speaker_refs',
    'set_speaker_ref_override'
  ]);
});

test('get_studio_settings exposes normalized UVR and STT settings without credentials', (t) => {
  const { invoke } = fixture();
  const config: Record<string, unknown> = {
    aiProvider: 'openrouter',
    openRouterModel: 'openai/example',
    openRouterTaskModels: { translate: 'google/example', openRouterApiKey: 'dummy-secret' },
    openRouterToken: 'dummy-secret',
    openRouterApiKey: 'dummy-secret',
    openaiApiKey: 'dummy-secret',
    gptToken: 'dummy-secret',
    studioSettings: {
      uvr: { karaokePass: 'auto', tailRecoveryMode: 'post_uvr', apiKey: 'dummy-secret' },
      dubbing: { asrVerification: 'smart', openRouterAudioModel: 'google/audio-example' }
    }
  };
  t.mock.method(ConfigService, 'get', (key: string) => config[key]);
  t.mock.method(ConfigService, 'getAll', () => config);
  const settings = JSON.stringify(invoke('get_studio_settings'));
  assert.doesNotMatch(settings, /apiKey|openRouterToken|gptToken|dummy-secret/i);
  const result = JSON.parse(settings);
  assert.equal(result.aiProvider, 'openrouter');
  assert.equal(result.ttsProvider, 'openrouter');
  assert.equal(result.openRouterModel, 'openai/example');
  assert.deepEqual(result.openRouterTaskModels, { translate: 'google/example' });
  assert.equal(result.openRouterAudioModel, 'google/audio-example');
  assert.equal(result.studioSettings.uvr.karaokePass, 'auto');
  assert.equal(result.studioSettings.uvr.tailRecoveryMode, 'post_uvr');
  assert.equal(result.studioSettings.stt.asrVerification, 'smart');
});

test('get_pipeline_state returns a compact checkpoint with opt-in brief and last 25 activity entries', () => {
  const { context, invoke } = fixture();
  const state: PipelineCheckpoint = {
    projectId: 'episode', runId: 'run', status: 'waiting_review', mode: 'stepped', currentStage: 'dub',
    pauseRequested: false, uvrStatus: 'done', stageProgress: { percent: 100, detail: 'Dubbed' },
    combinedSummary: { totalSegments: 3, speakerChangedCount: 1, deltaRetranslatedCount: 1 },
    feedbackHistory: [], updatedAt: 100,
    activityLog: Array.from({ length: 30 }, (_, ts) => ({ ts, stage: 'dub', message: `Entry ${ts}` })),
    episodeBrief: {
      episodeSummary: 'Brief', characters: [], scenes: [], glossary: [],
      userFeedbackNotes: [], toolCallTrace: [], generatedAt: 1
    },
    output: {
      revision: 2, lines: [], dub: {
        dubTrackPath: 'dub.wav', synthesizedIds: ['b'],
        inlineJudgeSummary: { screenedCount: 3, fastAcceptedCount: 2, repairedCount: 1, overlapIslandsChecked: 1, overlapIslandsAdjusted: 0 }
      }
    },
    judgeReport: {
      acceptedSegmentIds: ['b'], repairs: [], repairRounds: 1, repairFailure: 'Failed',
      autoRepair: true, dubTrackPath: 'dub.wav', advice: [], appliedSegmentUpdates: [], fitBySegmentId: {},
      tier1Passed: 1, selectedSuspectCount: 0, spotCheckCount: 0, deferredSuspects: [], selected: []
    }
  };
  Object.assign(context.dubbingService, { pipeline: { getPipelineState: () => state } });
  const summary = JSON.parse(JSON.stringify(invoke('get_pipeline_state')));
  assert.deepEqual(summary.inlineJudgeSummary, state.output?.dub?.inlineJudgeSummary);
  assert.deepEqual(summary.judgeReport, { acceptedCount: 1, repairCount: 0, repairRounds: 1, repairFailure: 'Failed' });
  assert.equal(summary.status, 'waiting_review');
  assert.equal(summary.uvrStatus, 'done');
  assert.deepEqual(summary.combinedSummary, state.combinedSummary);
  assert.deepEqual(summary.stageProgress, state.stageProgress);
  assert.equal('episodeBrief' in summary, false);
  assert.equal('activityLog' in summary, false);
  const detailed = JSON.parse(JSON.stringify(invoke('get_pipeline_state', { includeBrief: true, includeActivityLog: true })));
  assert.deepEqual(detailed.episodeBrief, state.episodeBrief);
  assert.deepEqual(detailed.activityLog, state.activityLog?.slice(5));
});

test('control_pipeline starts from active media, resumes, pauses, forwards feedback, and clears state on reset', () => {
  const { context, invoke } = fixture();
  let state: PipelineCheckpoint | null = null;
  let startRequest: McpToolArguments | undefined;
  const calls: unknown[][] = [];
  Object.assign(context.dubbingService, {
    pipeline: {
      getPipelineState: () => state,
      startUnifiedPipeline: (request: McpToolArguments) => {
        startRequest = request;
        state = {
          projectId: 'episode', runId: 'run', status: 'running', mode: 'autopilot', currentStage: 'recon',
          pauseRequested: false, feedbackHistory: [], updatedAt: 100
        };
      },
      pausePipeline: (id: string) => {
        calls.push(['pause', id]);
        if (state) state.pauseRequested = true;
      },
      resumePipeline: (id: string) => calls.push(['resume', id]),
      submitPipelineFeedback: (id: string, feedback: unknown) => calls.push(['feedback', id, feedback]),
      resetPipeline: (id: string) => {
        calls.push(['reset', id]);
        state = null;
        return true;
      }
    }
  });
  const started = JSON.parse(JSON.stringify(invoke('control_pipeline', { action: 'start', mode: 'autopilot' })));
  assert.equal(started.status, 'running');
  assert.equal(startRequest?.['sourceFilePath'], 'local.mp4');
  assert.equal(startRequest?.['vocalPath'], 'vocals.wav');
  assert.equal(startRequest?.['episodeKey'], 's01e02');
  assert.equal(startRequest?.['existingDubTrackPath'], 'dub.wav');
  assert.equal(startRequest?.['mode'], 'autopilot');
  assert.deepEqual((startRequest?.['segments'] as Array<{ text: string }>).map(({ text }) => text),
    ['Hello', 'Goodbye', 'Evet']);
  const paused = JSON.parse(JSON.stringify(invoke('control_pipeline', { action: 'pause' })));
  assert.equal(paused.pauseRequested, true);
  invoke('control_pipeline', { action: 'feedback', feedbackText: '#2: softer delivery', feedbackStage: 'dub' });
  assert.throws(() => invoke('control_pipeline', { action: 'feedback', feedbackText: '#2', feedbackStage: 'judge' }),
    /feedbackStage must be recon, combined, or dub/);
  invoke('control_pipeline', { action: 'resume' });
  assert.throws(() => invoke('control_pipeline', { projectId: 'missing', action: 'reset' }), /Project not found/);
  assert.deepEqual(invoke('control_pipeline', { action: 'reset' }), {
    projectId: 'episode', status: 'idle', currentStage: null
  });
  assert.deepEqual(calls, [
    ['pause', 'episode'], ['feedback', 'episode', { text: '#2: softer delivery', stage: 'dub' }],
    ['resume', 'episode'], ['reset', 'episode']
  ]);
});

test('speaker reference handlers preview the active media bank and pin or clear an override', async () => {
  const { context, project, invoke } = fixture();
  const candidate = {
    path: clipPath, bucket: 'neutral', qualityScore: 0.8, durationSec: 2, camCosine: 0.9,
    sampleText: 'Hello', startSec: 0
  };
  const speaker = { speakerKey: 'paul', displayName: 'Paul', primaryPath: clipPath, overridden: false };
  const calls: unknown[][] = [];
  Object.assign(context.dubbingService, {
    previewSpeakerReferenceBank: async (request: unknown) => {
      assert.deepEqual(request, {
        projectId: 'episode', seriesId: project.seriesId, sourceFilePath: 'local.mp4', vocalPath: 'vocals.wav', segments: project.segments
      });
      return [{ ...speaker, candidates: [{ ...candidate, meanDb: -16, maxDb: -2 }] }];
    },
    setSpeakerRefOverride: (...args: unknown[]) => calls.push(args)
  });
  assert.deepEqual(await invoke('preview_speaker_refs'), {
    projectId: 'episode', speakers: [{ ...speaker, candidates: [candidate] }]
  });
  assert.deepEqual(invoke('set_speaker_ref_override', { speakerKey: 'paul', clipPath }), {
    projectId: 'episode', speakerKey: 'paul', clipPath, overridden: true
  });
  assert.deepEqual(invoke('set_speaker_ref_override', { speakerKey: 'paul' }), {
    projectId: 'episode', speakerKey: 'paul', clipPath: null, overridden: false
  });
  assert.deepEqual(calls, [['episode', 'paul', clipPath], ['episode', 'paul', null]]);
});

test('summary and read_subtitles expose dub fit counts, filters, and segment metadata', () => {
  const { project, invoke } = fixture();
  const summary = JSON.parse(JSON.stringify(invoke('get_project_summary')));
  assert.equal(summary.episodeKey, 's01e02');
  assert.equal(summary.activeMedia.vocalPath, 'vocals.wav');
  assert.equal(summary.clippedCount, 2);
  assert.equal(summary.needsReviewCount, 1);
  const review = JSON.parse(JSON.stringify(invoke('read_subtitles', { needsReviewOnly: true })));
  assert.deepEqual(review.segments, [{ index: 1, ...project.segments[0] }]);
  const clipped = JSON.parse(JSON.stringify(invoke('read_subtitles', { clippedOnly: true, offset: 1, limit: 1 })));
  assert.equal(clipped.matchedCount, 2);
  assert.deepEqual(clipped.segments, [{ index: 2, ...project.segments[1] }]);
});

test('update_subtitles persists volume and false forceInstructions, and partial dub keeps explicit targets', async () => {
  const { context, project, saves, invoke } = fixture();
  assert.deepEqual(invoke('update_subtitles', {
    updates: [{ segmentId: 'a', volume: 0.75, forceInstructions: false }]
  }), { projectId: 'episode', updatedCount: 1, updatedIds: ['a'], missingIds: [] });
  assert.equal(saves.length, 1);
  assert.equal(project.segments[0].volume, 0.75);
  assert.equal(project.segments[0].forceInstructions, false);

  context.dubbingService.synthesizePartialDub = async (request) => {
    assert.deepEqual(request.targetSegmentIds, ['a']);
    assert.equal(request.includeReviewFlagged, false);
    assert.equal(request.segments[0].volume, 0.75);
    assert.equal(request.segments[0].forceInstructions, false);
    return { dubTrackPath: 'dub.wav', synthesizedIds: ['a'], patchedExisting: true };
  };
  await invoke('run_partial_dub', { segmentIds: ['a'] });
});
