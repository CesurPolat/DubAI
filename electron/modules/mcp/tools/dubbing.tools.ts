import { GEMINI_VOICE_CATALOG, OPENAI_VOICE_CATALOG } from '../../../services/voice-catalog';
import { llmTraceService, type LlmTraceStage } from '../../../services/llm-trace.service';
import type { McpTool, McpToolArguments, McpToolHandlerContext, WorkspaceSubtitleSegment } from '../mcp.types';

export const dubbingTools: McpTool[] = [
  {
    name: 'list_projects',
    description:
      'List all DubAI dubbing projects with active project ID, language pair, linked seriesId, and segment counts.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    handler: (context) => toolListProjects(context)
  },
  {
    name: 'get_project_summary',
    description:
      'Get detailed metadata, media paths, speaker breakdown (counts & voices), and status summary for a project (defaults to active project).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' }
      }
    },
    handler: (context, args) =>
      toolGetProjectSummary(context, args['projectId'] as string | undefined)
  },
  {
    name: 'read_subtitles',
    description:
      'Read subtitle segments with optional pagination and filters for speaker, status, text, and dub fit.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' },
        offset: { type: 'number', description: 'Start index (0-based, default 0).' },
        limit: { type: 'number', description: 'Max segments to return (1-200, default 50).' },
        speaker: { type: 'string', description: 'Filter by speaker name (substring, case-insensitive).' },
        status: {
          type: 'string',
          enum: ['draft', 'translated', 'dubbed'],
          description: 'Filter by segment status.'
        },
        needsReviewOnly: { type: 'boolean', description: 'Only include segments flagged for review.' },
        clippedOnly: { type: 'boolean', description: 'Only include segments with clipped dub audio.' },
        query: {
          type: 'string',
          description: 'Filter by substring in originalText or translatedText (case-insensitive).'
        }
      }
    },
    handler: (context, args) => toolReadSubtitles(context, args)
  },
  {
    name: 'update_subtitles',
    description:
      'Update subtitle text, speaker, voice, speaking style, volume, forceInstructions, or status and live-sync DubAI Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' },
        updates: {
          type: 'array',
          description: 'List of segment updates.',
          items: {
            type: 'object',
            properties: {
              segmentId: { type: 'string', description: 'Exact segment ID from read_subtitles.' },
              translatedText: { type: 'string' },
              speaker: { type: 'string' },
              voice: { type: 'string' },
              speakingStyle: { type: 'string' },
              volume: { type: 'number' },
              forceInstructions: { type: 'boolean' },
              status: { type: 'string', enum: ['draft', 'translated', 'dubbed'] }
            },
            required: ['segmentId']
          }
        }
      },
      required: ['updates']
    },
    handler: (context, args) => toolUpdateSubtitles(context, args)
  },
  {
    name: 'assign_speaker_voice',
    description:
      'Assign a TTS voice (and optional speakingStyle) to all segments belonging to a speaker in a project, and live-sync the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' },
        speaker: { type: 'string', description: 'Speaker name (case-insensitive match).' },
        voice: { type: 'string', description: 'Voice ID from list_voices (e.g. nova, echo, Kore).' },
        speakingStyle: { type: 'string', description: 'Optional speaking style / instruction.' }
      },
      required: ['speaker', 'voice']
    },
    handler: (context, args) => toolAssignSpeakerVoice(context, args)
  },
  {
    name: 'list_voices',
    description:
      'List all available OpenAI and Gemini TTS voices in DubAI with gender, age group, estimated pitch (Hz), and cross-provider mappings.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ['all', 'openai', 'gemini'],
          description: 'Filter by provider (default all).'
        }
      }
    },
    handler: (_context, args) => toolListVoices(args['provider'] as string | undefined)
  },
  {
    name: 'run_partial_dub',
    description:
      'Run surgical partial dubbing for specific segment IDs or a single speaker in a project, patching the existing dub track and live-syncing the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' },
        segmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific segment IDs to re-dub.'
        },
        speaker: {
          type: 'string',
          description: 'Alternative to segmentIds: re-dub all translated segments of this speaker.'
        },
        forceRegenerate: {
          type: 'boolean',
          description: 'Force TTS regeneration even if cached (default true).'
        }
      }
    },
    handler: (context, args) => toolRunPartialDub(context, args)
  },
  {
    name: 'translate_segments',
    description:
      'Run DubAI translation pipeline (with linked Series Brain context) on specific segment IDs or all untranslated segments, save and live-sync.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID; defaults to active project.' },
        segmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of segment IDs; if omitted, translates untranslated segments.'
        }
      }
    },
    handler: (context, args) => toolTranslateSegments(context, args)
  }
];

export const llmTracesTool: McpTool = {
  name: 'get_llm_traces',
  description:
    'Inspect recorded LLM & RAG traces (translate, analyze, shorten) for a DubAI project or specific segmentId, including RAG query, scores, hits/no-hit, Wiki characters, active rules, model, tokens, cost, and optional full prompt/raw response.',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: {
        type: 'string',
        description: 'Optional DubAI project ID (uses active project if omitted).'
      },
      segmentId: {
        type: 'string',
        description: 'Optional subtitle segment ID to filter traces containing that segment.'
      },
      stage: {
        type: 'string',
        enum: ['translate', 'analyze', 'shorten', 'combined'],
        description: 'Optional pipeline stage filter.'
      },
      limit: {
        type: 'number',
        description: 'Max traces to return (1-50, default 15, newest first).'
      },
      includePayloads: {
        type: 'boolean',
        description: 'Include full systemPrompt, userPayload, and rawResponse (default false).'
      }
    }
  },
  handler: (context, args) => toolGetLlmTraces(context, args)
};

function toolListProjects(context: McpToolHandlerContext): unknown {
  const ws = context.loadWorkspace();
  return {
    activeProjectId: ws.activeProjectId,
    projects: ws.projects.map((p) => ({
      id: p.id,
      name: p.name,
      sourceLang: p.sourceLang,
      targetLang: p.targetLang,
      seriesId: p.seriesId || null,
      volumeTag: p.volumeTag || null,
      segmentCount: p.segments?.length || 0,
      mediaCount: p.mediaAssets?.length || 0,
      updatedAt: p.updatedAt || null
    }))
  };
}

function toolGetLlmTraces(context: McpToolHandlerContext, args: McpToolArguments): unknown {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(
    ws,
    typeof args['projectId'] === 'string' ? args['projectId'] : undefined
  );
  const segmentId = typeof args['segmentId'] === 'string' ? args['segmentId'].trim() : undefined;
  const rawStage = typeof args['stage'] === 'string' ? args['stage'].trim() : undefined;
  const stage = (
    rawStage && ['translate', 'analyze', 'shorten', 'combined'].includes(rawStage)
      ? rawStage
      : undefined
  ) as LlmTraceStage | undefined;
  const limit = Math.max(1, Math.min(50, Number(args['limit']) || 15));
  const includePayloads = Boolean(args['includePayloads']);

  const traces = llmTraceService.query({
    projectId: proj.id,
    segmentId,
    stage,
    limit
  });

  return {
    projectId: proj.id,
    projectName: proj.name,
    count: traces.length,
    ragNoHitCount: traces.filter((t) => t.rag?.mode === 'no-hit').length,
    fallbackCount: traces.filter((t) => t.fallbackUsed).length,
    traces: traces.map((t) => ({
      id: t.id,
      ts: t.ts,
      stage: t.stage,
      provider: t.provider,
      model: t.model,
      batchSize: t.batchSize,
      segmentIds: segmentId ? [segmentId] : t.segmentIds,
      activeRules: t.activeRules,
      rag: t.rag,
      contextCounts: t.contextCounts,
      savedOutputForSegment: segmentId ? t.savedOutputs?.[segmentId] : undefined,
      savedOutputCount: t.savedOutputs ? Object.keys(t.savedOutputs).length : 0,
      fallbackUsed: Boolean(t.fallbackUsed),
      error: t.error,
      promptTokens: t.promptTokens,
      completionTokens: t.completionTokens,
      reasoningTokens: t.reasoningTokens,
      totalTokens: t.totalTokens,
      costUsd: t.costUsd,
      latencyMs: t.latencyMs,
      ...(includePayloads
        ? {
            systemPrompt: t.systemPrompt,
            userPayload: t.userPayload,
            rawResponse: t.rawResponse,
            savedOutputs: t.savedOutputs
          }
        : {})
    }))
  };
}

function toolGetProjectSummary(context: McpToolHandlerContext, projectId?: string): unknown {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, projectId);
  const speakers: Record<string, { count: number; voices: Record<string, number> }> = {};
  const statusCounts: Record<string, number> = { draft: 0, translated: 0, dubbed: 0 };
  let clippedCount = 0;
  let needsReviewCount = 0;

  for (const seg of proj.segments || []) {
    if (seg.dubFit?.status === 'clipped') clippedCount++;
    if (seg.dubFit?.needsReview) needsReviewCount++;
    statusCounts[seg.status] = (statusCounts[seg.status] || 0) + 1;
    const sp = seg.speaker || 'Bilinmiyor';
    if (!speakers[sp]) speakers[sp] = { count: 0, voices: {} };
    speakers[sp].count++;
    if (seg.voice) {
      speakers[sp].voices[seg.voice] = (speakers[sp].voices[seg.voice] || 0) + 1;
    }
  }

  const activeMedia =
    proj.mediaAssets?.find((m) => m.id === proj.activeMediaId) || proj.mediaAssets?.[0] || null;

  return {
    id: proj.id,
    name: proj.name,
    isActive: proj.id === ws.activeProjectId,
    sourceLang: proj.sourceLang,
    targetLang: proj.targetLang,
    seriesId: proj.seriesId || null,
    episodeKey: proj.episodeKey || null,
    volumeTag: proj.volumeTag || null,
    totalSegments: proj.segments?.length || 0,
    statusCounts,
    clippedCount,
    needsReviewCount,
    speakers,
    activeMedia: activeMedia
      ? {
          id: activeMedia.id,
          name: activeMedia.name,
          filePath: activeMedia.filePath,
          duration: activeMedia.duration || 0,
          dubTrackPath: activeMedia.dubTrackPath || null,
          instrumentalPath: activeMedia.instrumentalPath || null,
          vocalPath: activeMedia.vocalPath || null
        }
      : null
  };
}

function toolReadSubtitles(context: McpToolHandlerContext, args: McpToolArguments): unknown {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, args['projectId'] as string | undefined);
  const offset = Math.max(0, Number(args['offset']) || 0);
  const limit = Math.max(1, Math.min(200, Number(args['limit']) || 50));
  const speakerFilter = String(args['speaker'] || '').trim().toLowerCase();
  const statusFilter = String(args['status'] || '').trim().toLowerCase();
  const queryFilter = String(args['query'] || '').trim().toLowerCase();

  let rows = (proj.segments || []).map((s, idx) => ({ index: idx + 1, ...s }));
  if (speakerFilter) {
    rows = rows.filter((r) => (r.speaker || '').toLowerCase().includes(speakerFilter));
  }
  if (statusFilter) {
    rows = rows.filter((r) => (r.status || '').toLowerCase() === statusFilter);
  }
  if (queryFilter) {
    rows = rows.filter(
      (r) =>
        (r.originalText || '').toLowerCase().includes(queryFilter) ||
        (r.translatedText || '').toLowerCase().includes(queryFilter)
    );
  }
  if (args['needsReviewOnly'] === true) {
    rows = rows.filter((r) => r.dubFit?.needsReview === true);
  }
  if (args['clippedOnly'] === true) {
    rows = rows.filter((r) => r.dubFit?.status === 'clipped');
  }

  const slice = rows.slice(offset, offset + limit);
  return {
    projectId: proj.id,
    projectName: proj.name,
    totalInProject: proj.segments?.length || 0,
    matchedCount: rows.length,
    offset,
    returned: slice.length,
    segments: slice
  };
}

function toolUpdateSubtitles(context: McpToolHandlerContext, args: McpToolArguments): unknown {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, args['projectId'] as string | undefined);
  const updates = Array.isArray(args['updates'])
    ? (args['updates'] as Array<Record<string, unknown>>)
    : [];

  if (updates.length === 0) {
    throw new Error('updates dizisi boş olamaz.');
  }

  const byId = new Map<string, WorkspaceSubtitleSegment>();
  for (const seg of proj.segments || []) {
    byId.set(seg.id, seg);
  }

  const updatedIds: string[] = [];
  const missingIds: string[] = [];

  for (const item of updates) {
    const segId = String(item['segmentId'] || '').trim();
    const seg = byId.get(segId);
    if (!seg) {
      missingIds.push(segId);
      continue;
    }
    if (typeof item['translatedText'] === 'string') {
      seg.translatedText = item['translatedText'];
      if (seg.status === 'draft' && seg.translatedText.trim()) {
        seg.status = 'translated';
      }
    }
    if (typeof item['speaker'] === 'string') seg.speaker = item['speaker'].trim();
    if (typeof item['voice'] === 'string') seg.voice = item['voice'].trim();
    if (typeof item['speakingStyle'] === 'string') seg.speakingStyle = item['speakingStyle'];
    if (typeof item['volume'] === 'number' && Number.isFinite(item['volume'])) seg.volume = item['volume'];
    if (typeof item['forceInstructions'] === 'boolean') seg.forceInstructions = item['forceInstructions'];
    if (
      item['status'] === 'draft' ||
      item['status'] === 'translated' ||
      item['status'] === 'dubbed'
    ) {
      seg.status = item['status'];
    }
    updatedIds.push(segId);
  }

  if (updatedIds.length > 0) {
    proj.updatedAt = new Date().toLocaleTimeString('tr-TR', {
      hour: '2-digit',
      minute: '2-digit'
    });
    context.saveWorkspace(ws, proj.id, `MCP updated ${updatedIds.length} subtitle(s)`);
  }

  return {
    projectId: proj.id,
    updatedCount: updatedIds.length,
    updatedIds,
    missingIds
  };
}

function toolAssignSpeakerVoice(context: McpToolHandlerContext, args: McpToolArguments): unknown {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, args['projectId'] as string | undefined);
  const speaker = String(args['speaker'] || '').trim();
  const voice = String(args['voice'] || '').trim();
  const speakingStyle =
    typeof args['speakingStyle'] === 'string' ? args['speakingStyle'] : undefined;

  if (!speaker || !voice) {
    throw new Error('speaker ve voice alanları zorunludur.');
  }

  const targetLower = speaker.toLowerCase();
  let count = 0;
  for (const seg of proj.segments || []) {
    if ((seg.speaker || '').trim().toLowerCase() === targetLower) {
      seg.voice = voice;
      if (speakingStyle !== undefined) {
        seg.speakingStyle = speakingStyle;
      }
      count++;
    }
  }

  if (count > 0) {
    context.saveWorkspace(ws, proj.id, `MCP assigned voice ${voice} to ${speaker}`);
  }

  return { projectId: proj.id, speaker, voice, updatedSegmentCount: count };
}

function toolListVoices(provider?: string): unknown {
  const p = (provider || 'all').toLowerCase();
  if (p === 'openai') return { voices: OPENAI_VOICE_CATALOG };
  if (p === 'gemini') return { voices: GEMINI_VOICE_CATALOG };
  return {
    openai: OPENAI_VOICE_CATALOG,
    gemini: GEMINI_VOICE_CATALOG
  };
}

async function toolRunPartialDub(context: McpToolHandlerContext, args: McpToolArguments): Promise<unknown> {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, args['projectId'] as string | undefined);
  const activeMedia =
    proj.mediaAssets?.find((m) => m.id === proj.activeMediaId) || proj.mediaAssets?.[0];
  if (!activeMedia) {
    throw new Error('Projede aktif medya dosyası bulunamadı.');
  }

  let targetIds: string[] = [];
  if (Array.isArray(args['segmentIds']) && args['segmentIds'].length > 0) {
    targetIds = args['segmentIds'].map((x) => String(x));
  } else if (typeof args['speaker'] === 'string' && args['speaker'].trim()) {
    const spLower = args['speaker'].trim().toLowerCase();
    targetIds = proj.segments
      .filter((s) => (s.speaker || '').trim().toLowerCase() === spLower && s.translatedText?.trim())
      .map((s) => s.id);
  }

  if (targetIds.length === 0) {
    throw new Error('Dublajlanacak hedef segment bulunamadı (segmentIds veya speaker verin).');
  }

  const duration =
    activeMedia.duration ||
    Math.max(1, ...proj.segments.map((s) => s.end || 0)) + 2;

  const result = await context.dubbingService.synthesizePartialDub({
    projectId: proj.id,
    sourceFilePath: activeMedia.filePath,
    targetLang: proj.targetLang,
    existingDubTrackPath: activeMedia.dubTrackPath,
    targetSegmentIds: targetIds,
    includeReviewFlagged: false,
    forceRegenerate: args['forceRegenerate'] !== false,
    duration,
    segments: proj.segments.map((s) => ({
      id: s.id,
      start: s.start,
      end: s.end,
      speaker: s.speaker,
      originalText: s.originalText,
      translatedText: s.translatedText,
      voice: s.voice || 'nova',
      speakingStyle: s.speakingStyle,
      volume: s.volume,
      forceInstructions: s.forceInstructions
    }))
  });

  activeMedia.dubTrackPath = result.dubTrackPath;
  const dubbedSet = new Set(result.synthesizedIds);
  for (const seg of proj.segments) {
    if (dubbedSet.has(seg.id)) {
      seg.status = 'dubbed';
    }
  }

  context.saveWorkspace(ws, proj.id, `MCP partial dub (${result.synthesizedIds.length} segments)`);

  return {
    projectId: proj.id,
    dubTrackPath: result.dubTrackPath,
    synthesizedIds: result.synthesizedIds,
    patchedExisting: result.patchedExisting
  };
}

async function toolTranslateSegments(context: McpToolHandlerContext, args: McpToolArguments): Promise<unknown> {
  const ws = context.loadWorkspace();
  const proj = context.resolveProject(ws, args['projectId'] as string | undefined);
  const activeMedia =
    proj.mediaAssets?.find((m) => m.id === proj.activeMediaId) || proj.mediaAssets?.[0];

  const explicitIds = Array.isArray(args['segmentIds'])
    ? new Set(args['segmentIds'].map((x) => String(x)))
    : null;

  const targets = proj.segments.filter((s) =>
    explicitIds ? explicitIds.has(s.id) : !s.translatedText?.trim()
  );

  if (targets.length === 0) {
    return { projectId: proj.id, translatedCount: 0, message: 'Çevrilecek segment yok.' };
  }

  const translated = await context.dubbingService.translateSegments({
    projectId: proj.id,
    projectName: proj.name,
    sourceFilePath: activeMedia?.filePath,
    seriesId: proj.seriesId,
    episodeKey: (proj as { episodeKey?: string }).episodeKey,
    volumeTag: proj.volumeTag,
    sourceLang: proj.sourceLang || 'en',
    targetLang: proj.targetLang || 'tr',
    segments: targets.map((s) => ({
      id: s.id,
      originalText: s.originalText,
      start: s.start,
      end: s.end,
      speaker: s.speaker,
      speakingStyle: s.speakingStyle,
      forceInstructions: s.forceInstructions
    }))
  });

  const map = new Map(translated.map((t) => [t.id, t.translatedText]));
  let count = 0;
  for (const seg of proj.segments) {
    const nextText = map.get(seg.id);
    if (nextText !== undefined) {
      seg.translatedText = nextText;
      if (seg.status === 'draft') seg.status = 'translated';
      count++;
    }
  }

  if (count > 0) {
    context.saveWorkspace(ws, proj.id, `MCP translated ${count} segments`);
  }

  return { projectId: proj.id, translatedCount: count };
}
