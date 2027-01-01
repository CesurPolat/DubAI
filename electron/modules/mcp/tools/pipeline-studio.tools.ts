import { ConfigService } from '../../../services/config.service';
import type { PipelineCheckpoint } from '../../dubbing/pipeline-orchestrator.service';
import type { McpTool, McpToolArguments, McpToolHandlerContext, WorkspaceProject } from '../mcp.types';

const projectIdProperty = { type: 'string', description: 'Optional project ID. Defaults to the active project.' };
const pipelineModes = ['stepped', 'autopilot'];
const feedbackStages = ['recon', 'combined', 'dub'];

export const pipelineStudioTools: McpTool[] = [
  {
    name: 'get_studio_settings',
    description: 'Read active providers, model names, and Studio settings.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => getStudioSettings()
  },
  {
    name: 'get_pipeline_state',
    description: 'Inspect Pipeline v2 progress, UVR status, inline audio judging, and feedback repair results for a project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: projectIdProperty,
        includeActivityLog: { type: 'boolean', description: 'Include the last 25 activity entries.' },
        includeBrief: { type: 'boolean', description: 'Include the episode brief when available.' }
      }
    },
    handler: (context, args) => {
      const project = resolveStudioProject(context, args);
      return summarizePipeline(project.id, context.dubbingService.pipeline.getPipelineState(project.id), args);
    }
  },
  {
    name: 'control_pipeline',
    description: 'Start, resume, pause, or reset Pipeline v2, or submit feedback for its current review stage.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: projectIdProperty,
        action: { type: 'string', enum: ['start', 'resume', 'pause', 'reset', 'feedback'] },
        mode: { type: 'string', enum: pipelineModes, default: 'stepped' },
        feedbackText: { type: 'string', description: 'Required when action is feedback.' },
        feedbackStage: { type: 'string', enum: feedbackStages, description: 'Defaults to the current stage. For Dub feedback, include subtitle line numbers such as #12.' }
      },
      required: ['action']
    },
    handler: (context, args) => controlPipeline(context, args)
  },
  {
    name: 'preview_speaker_refs',
    description: 'Preview primary clips and ranked reference candidates for each speaker.',
    inputSchema: { type: 'object', properties: { projectId: projectIdProperty } },
    handler: async (context, args) => {
      const project = resolveStudioProject(context, args);
      const media = getActiveMedia(project);
      const bank = await context.dubbingService.previewSpeakerReferenceBank({
        projectId: project.id,
        seriesId: project.seriesId,
        sourceFilePath: media?.localFilePath || media?.filePath,
        vocalPath: media?.vocalPath,
        segments: project.segments ?? []
      });
      return {
        projectId: project.id,
        speakers: bank.map(({ speakerKey, displayName, primaryPath, overridden, candidates }) => ({
          speakerKey,
          displayName,
          primaryPath,
          overridden,
          candidates: candidates.map(({ path, bucket, qualityScore, durationSec, camCosine, sampleText, startSec }) => ({
            path, bucket, qualityScore, durationSec, camCosine, sampleText, startSec
          }))
        }))
      };
    }
  },
  {
    name: 'set_speaker_ref_override',
    description: 'Pin a reference candidate for a speaker, or clear the override by omitting clipPath or passing null.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: projectIdProperty,
        speakerKey: { type: 'string', description: 'Speaker key from preview_speaker_refs.' },
        clipPath: { type: ['string', 'null'] }
      },
      required: ['speakerKey']
    },
    handler: (context, args) => {
      const project = resolveStudioProject(context, args);
      const speakerKey = args['speakerKey'];
      const clipPath = args['clipPath'] ?? null;
      if (typeof speakerKey !== 'string' || !speakerKey.trim()) throw new Error('speakerKey is required.');
      if (clipPath !== null && (typeof clipPath !== 'string' || !clipPath.trim())) {
        throw new Error('clipPath must be a non-empty path or null.');
      }
      context.dubbingService.setSpeakerRefOverride(project.id, speakerKey, clipPath);
      return { projectId: project.id, speakerKey, clipPath, overridden: clipPath !== null };
    }
  }
];

function getStudioSettings() {
  const { uvr, rag, speaker, diarization, dubbing, translation } = ConfigService.getStudioSettings();
  const { asrVerification, sttEngine, sttModel, openrouterSttModel } = dubbing;
  const aiProvider = ConfigService.get('aiProvider') || 'openai';
  return {
    aiProvider,
    ttsProvider: ConfigService.get('ttsProvider') || aiProvider,
    openRouterModel: ConfigService.resolveOpenRouterModel(),
    openRouterTaskModels: ConfigService.getOpenRouterTaskModels(),
    openRouterTtsModel: ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15',
    openRouterAudioModel: dubbing.openRouterAudioModel || diarization.openrouterEmotionModel,
    uvrModel: ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx',
    studioSettings: {
      uvr, rag, speaker, diarization, dubbing, translation,
      stt: { asrVerification, sttEngine, sttModel, openrouterSttModel }
    }
  };
}

function resolveStudioProject(context: McpToolHandlerContext, args: McpToolArguments) {
  const projectId = args['projectId'];
  if (projectId !== undefined && typeof projectId !== 'string') throw new Error('projectId must be a string.');
  const requestedId = projectId?.trim();
  const project = context.resolveProject(context.loadWorkspace(), requestedId);
  if (requestedId && requestedId !== project.id) throw new Error(`Project not found: ${requestedId}`);
  return project;
}

function getActiveMedia(project: WorkspaceProject) {
  return project.mediaAssets?.find((media) => media.id === project.activeMediaId) ?? project.mediaAssets?.[0];
}

function summarizePipeline(projectId: string, state: PipelineCheckpoint | null, args?: McpToolArguments) {
  if (!state) return { projectId, status: 'idle', currentStage: null };
  const { status, mode, currentStage, pauseRequested, uvrStatus, stageProgress, combinedSummary, judgeReport, error } = state;
  return {
    projectId, status, mode, currentStage, pauseRequested, uvrStatus, stageProgress, combinedSummary, error,
    inlineJudgeSummary: state.output?.dub?.inlineJudgeSummary,
    judgeReport: judgeReport && {
      acceptedCount: judgeReport.acceptedSegmentIds.length,
      repairCount: judgeReport.repairs.length,
      repairRounds: judgeReport.repairRounds,
      repairFailure: judgeReport.repairFailure
    },
    ...(args?.['includeBrief'] === true && state.episodeBrief ? { episodeBrief: state.episodeBrief } : {}),
    ...(args?.['includeActivityLog'] === true ? { activityLog: state.activityLog?.slice(-25) ?? [] } : {})
  };
}

function controlPipeline(context: McpToolHandlerContext, args: McpToolArguments) {
  const project = resolveStudioProject(context, args);
  const pipeline = context.dubbingService.pipeline;
  switch (args['action']) {
    case 'start': {
      const mode = args['mode'] ?? 'stepped';
      if (mode !== 'stepped' && mode !== 'autopilot') throw new Error('Invalid pipeline mode.');
      const media = getActiveMedia(project);
      const sourceFilePath = media?.localFilePath || media?.filePath;
      if (!media || !sourceFilePath) throw new Error('Active media file not found.');
      const segments = project.segments ?? [];
      const duration = media.duration || segments.reduce((end, segment) => Math.max(end, segment.end), 0);
      pipeline.startUnifiedPipeline({
        projectId: project.id,
        projectName: project.name,
        seriesId: project.seriesId,
        episodeKey: project.episodeKey,
        volumeTag: project.volumeTag,
        sourceLang: project.sourceLang,
        targetLang: project.targetLang,
        mediaId: media.id,
        sourceFilePath,
        vocalPath: media.vocalPath,
        existingDubTrackPath: media.dubTrackPath,
        duration,
        mode,
        segments: segments.map((segment) => ({
          ...segment,
          text: segment.originalText?.trim() || segment.translatedText?.trim() || ''
        }))
      });
      break;
    }
    case 'resume':
      pipeline.resumePipeline(project.id);
      break;
    case 'pause':
      pipeline.pausePipeline(project.id);
      break;
    case 'reset':
      if (!pipeline.resetPipeline(project.id)) throw new Error('Could not reset the pipeline checkpoint.');
      break;
    case 'feedback': {
      const text = args['feedbackText'];
      const stage = args['feedbackStage'] ?? pipeline.getPipelineState(project.id)?.currentStage;
      if (typeof text !== 'string' || !text.trim()) throw new Error('feedbackText is required.');
      if (stage !== 'recon' && stage !== 'combined' && stage !== 'dub') {
        throw new Error('feedbackStage must be recon, combined, or dub.');
      }
      pipeline.submitPipelineFeedback(project.id, { text, stage });
      break;
    }
    default:
      throw new Error('Invalid pipeline action.');
  }
  return summarizePipeline(project.id, pipeline.getPipelineState(project.id));
}
