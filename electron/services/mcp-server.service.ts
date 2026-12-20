import * as http from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { app, ipcMain, WebContents } from 'electron';
import { ConfigService } from './config.service';
import { DubbingService } from './dubbing.service';
import { SeriesBrainService } from './series-brain.service';
import { MangaService } from './manga.service';
import {
  GEMINI_VOICE_CATALOG,
  OPENAI_VOICE_CATALOG
} from './voice-catalog';
import { llmTraceService, type LlmTraceStage } from './llm-trace.service';

export interface McpServerStatus {
  running: boolean;
  host: string;
  port: number;
  url: string;
  toolCount: number;
  lastToolCall?: {
    toolName: string;
    at: number;
    ok: boolean;
  };
}

export interface McpSyncEvent {
  scope: 'workspace' | 'series' | 'manga';
  projectId?: string;
  seriesId?: string;
  reason?: string;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

interface WorkspaceSubtitleSegment {
  id: string;
  start: number;
  end: number;
  speaker: string;
  originalText: string;
  translatedText: string;
  voice: string;
  speakingStyle?: string;
  forceInstructions?: boolean;
  status: 'draft' | 'translated' | 'dubbed';
}

interface WorkspaceMediaAsset {
  id: string;
  name: string;
  filePath: string;
  duration?: number;
  dubTrackPath?: string;
  instrumentalPath?: string;
}

interface WorkspaceProject {
  id: string;
  name: string;
  sourceLang: string;
  targetLang: string;
  seriesId?: string;
  volumeTag?: string;
  updatedAt?: string;
  activeMediaId: string | null;
  mediaAssets: WorkspaceMediaAsset[];
  segments: WorkspaceSubtitleSegment[];
}

interface PersistedWorkspace {
  projects: WorkspaceProject[];
  activeProjectId: string;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4891;
const MAX_PORT_ATTEMPTS = 20;
const MCP_PROTOCOL_VERSION = '2025-03-26';

const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_projects',
    description:
      'List all DubAI dubbing projects with active project ID, language pair, linked seriesId, and segment counts.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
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
    }
  },
  {
    name: 'read_subtitles',
    description:
      'Read subtitle segments from a project with optional pagination and filtering by speaker, status, or text query.',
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
        query: {
          type: 'string',
          description: 'Filter by substring in originalText or translatedText (case-insensitive).'
        }
      }
    }
  },
  {
    name: 'update_subtitles',
    description:
      'Update one or more subtitle segments (translatedText, speaker, voice, speakingStyle, status) and live-sync the open DubAI Studio UI.',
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
              status: { type: 'string', enum: ['draft', 'translated', 'dubbed'] }
            },
            required: ['segmentId']
          }
        }
      },
      required: ['updates']
    }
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
    }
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
    }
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
    }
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
    }
  },
  {
    name: 'list_series',
    description:
      'List all Series Brain profiles (Wiki-first anime/manga knowledge graph, visual catalog, and LN RAG docs).',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_series',
    description:
      'Read a Series Brain profile (Wiki JSONL path, visual catalog config, and indexed LN documents).',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string', description: 'Series ID from list_series.' }
      },
      required: ['seriesId']
    }
  },
  {
    name: 'create_series',
    description: 'Create a new Wiki-first Series Brain profile and live-sync the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Series name.' },
        description: { type: 'string', description: 'Optional short description.' }
      },
      required: ['name']
    }
  },
  {
    name: 'search_series_wiki',
    description:
      'Search characters and locations directly in the series linked Wiki JSONL (returns gender, appearance, personality, relations, and visual catalog ref image).',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        query: { type: 'string', description: 'Optional search term (empty returns top characters/locations).' },
        type: { type: 'string', enum: ['all', 'character', 'location'] },
        limit: { type: 'number', description: 'Max hits (1-50, default 15).' }
      },
      required: ['seriesId']
    }
  },
  {
    name: 'search_series_rag',
    description:
      'Search indexed Light Novel documents in a Series Brain using hybrid/BM25 RAG.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        query: { type: 'string' },
        topK: { type: 'number', description: 'Number of hits (1-15, default 5).' },
        volumeTag: { type: 'string', description: 'Optional volume tag filter.' }
      },
      required: ['seriesId', 'query']
    }
  },
  {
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
    }
  },
  {
    name: 'get_manga_state',
    description:
      'Inspect Manga Colorization Studio chapters, page statuses, linked series, and character/style lock metadata.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'capture_video_frames',
    description:
      'Capture scene screenshots from a local DubAI project video (or any local videoPath) using ffmpeg at specified timestampsSec or subtitle segmentIds.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional DubAI project ID (uses active project if omitted and videoPath is not given).' },
        videoPath: { type: 'string', description: 'Optional absolute path to a local video file.' },
        timestampsSec: {
          type: 'array',
          items: { type: 'number' },
          description: 'Timestamps in seconds to capture (max 10 frames).'
        },
        segmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subtitle segment IDs from the project; captures each segment midpoint.'
        },
        maxWidth: { type: 'number', description: 'Optional max image width in px (default 1280).' }
      }
    }
  },
  {
    name: 'capture_anicli_frames',
    description:
      'Resolve an anime episode stream via ani-cli and capture scene screenshots at specified timestampsSec using ffmpeg. Useful when a scene reference is not in the local visual catalog.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Anime title search query (e.g. "mushoku tensei").' },
        episode: { type: 'string', description: 'Episode number (e.g. "5" or "12").' },
        timestampsSec: {
          type: 'array',
          items: { type: 'number' },
          description: 'Timestamps in seconds to capture (1-8 frames, e.g. [180, 420, 720]).'
        },
        selectNth: { type: 'number', description: 'Which search result entry to select (-S flag, default 1).' },
        quality: { type: 'string', description: 'Preferred stream quality (default "720p", e.g. "1080p", "720p", "360p").' },
        dub: { type: 'boolean', description: 'Use dubbed stream (--dub, default false).' },
        maxWidth: { type: 'number', description: 'Optional max image width in px (default 1280).' }
      },
      required: ['query', 'episode', 'timestampsSec']
    }
  }
];

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

export class McpServerService {
  private server: http.Server | null = null;
  private host = DEFAULT_HOST;
  private port = DEFAULT_PORT;
  private running = false;
  private readonly sessions = new Set<string>();
  private lastToolCall: McpServerStatus['lastToolCall'];

  constructor(
    private readonly webContents: WebContents,
    private readonly dubbingService: DubbingService,
    private readonly seriesBrainService: SeriesBrainService,
    private readonly mangaService: MangaService
  ) {
    this.initIpc();
    void this.start();
  }

  private initIpc(): void {
    ipcMain.handle('mcp:getStatus', () => this.getStatus());
  }

  public getStatus(): McpServerStatus {
    return {
      running: this.running,
      host: this.host,
      port: this.port,
      url: `http://${this.host}:${this.port}/mcp`,
      toolCount: MCP_TOOLS.length,
      lastToolCall: this.lastToolCall
    };
  }

  public async start(preferredPort = DEFAULT_PORT): Promise<McpServerStatus> {
    if (this.running && this.server) {
      return this.getStatus();
    }

    for (let offset = 0; offset < MAX_PORT_ATTEMPTS; offset++) {
      const candidatePort = preferredPort + offset;
      try {
        await this.listenOnPort(candidatePort);
        this.port = candidatePort;
        this.running = true;
        this.emitStatus();
        console.log(`[DubAI MCP] Listening on http://${this.host}:${this.port}/mcp`);
        return this.getStatus();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE') {
          console.error('[DubAI MCP] Failed to start:', err);
          break;
        }
      }
    }

    this.running = false;
    this.emitStatus();
    return this.getStatus();
  }

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        this.running = false;
        resolve();
        return;
      }
      const srv = this.server;
      this.server = null;
      this.running = false;
      srv.close(() => resolve());
    });
  }

  private listenOnPort(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      srv.once('error', (err) => {
        reject(err);
      });
      srv.listen(port, this.host, () => {
        this.server = srv;
        resolve();
      });
    });
  }

  private emitStatus(): void {
    if (!this.webContents.isDestroyed()) {
      this.webContents.send('mcp:status', this.getStatus());
    }
  }

  private emitSync(event: McpSyncEvent): void {
    if (!this.webContents.isDestroyed()) {
      this.webContents.send('mcp:sync', event);
    }
  }

  private setCorsHeaders(res: http.ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    this.setCorsHeaders(res);

    const method = (req.method || 'GET').toUpperCase();
    const urlPath = (req.url || '/').split('?')[0];

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlPath === '/health' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          server: 'dubai-studio',
          version: '1.0.0',
          ...this.getStatus()
        })
      );
      return;
    }

    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Use POST /mcp or GET /health.' }));
      return;
    }

    if (method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] || '');
      if (sid) this.sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET') {
      // Streamable HTTP allows 405 if server does not offer a standalone GET SSE stream
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' });
      res.end(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp for JSON-RPC.' }));
      return;
    }

    if (method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    let rawBody = '';
    try {
      rawBody = await this.readBody(req);
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' }
      };
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(errResp));
      return;
    }

    const incomingSessionId = String(req.headers['mcp-session-id'] || '').trim();

    if (Array.isArray(parsed)) {
      const responses: JsonRpcResponse[] = [];
      let createdSessionId: string | null = null;
      for (const item of parsed) {
        const outcome = await this.handleJsonRpcMessage(item as JsonRpcRequest, incomingSessionId);
        if (outcome.sessionId) createdSessionId = outcome.sessionId;
        if (outcome.response) responses.push(outcome.response);
      }
      if (createdSessionId) {
        res.setHeader('Mcp-Session-Id', createdSessionId);
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responses));
      return;
    }

    const outcome = await this.handleJsonRpcMessage(parsed as JsonRpcRequest, incomingSessionId);
    if (outcome.sessionId) {
      res.setHeader('Mcp-Session-Id', outcome.sessionId);
    }
    if (!outcome.response) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(outcome.response));
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const MAX_BYTES = 10 * 1024 * 1024;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BYTES) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      req.on('error', reject);
    });
  }

  private async handleJsonRpcMessage(
    msg: JsonRpcRequest,
    incomingSessionId: string
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
        }
      };
    }

    if (msg.method === 'initialize') {
      const sid = incomingSessionId || crypto.randomUUID();
      this.sessions.add(sid);
      const clientVersion =
        typeof msg.params?.['protocolVersion'] === 'string'
          ? (msg.params['protocolVersion'] as string)
          : MCP_PROTOCOL_VERSION;
      return {
        sessionId: sid,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion || MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: {
              name: 'dubai-studio',
              version: '1.0.0'
            },
            instructions:
              'DubAI Studio MCP server. Manage dubbing projects, subtitles, TTS voice assignments, partial dubbing, Series Brain lore/glossary/LN RAG, and Manga Studio state with live UI synchronization.'
          }
        }
      };
    }

    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return { response: null };
    }

    if (msg.method === 'ping') {
      return {
        response: isNotification ? null : { jsonrpc: '2.0', id, result: {} }
      };
    }

    if (msg.method === 'tools/list') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: MCP_TOOLS
          }
        }
      };
    }

    if (msg.method === 'tools/call') {
      const toolName = String(msg.params?.['name'] || '');
      const toolArgs = (msg.params?.['arguments'] as Record<string, unknown>) || {};
      try {
        const resultData = await this.executeTool(toolName, toolArgs);
        this.lastToolCall = { toolName, at: Date.now(), ok: true };
        this.emitStatus();
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(resultData, null, 2)
                }
              ]
            }
          }
        };
      } catch (err) {
        this.lastToolCall = { toolName, at: Date.now(), ok: false };
        this.emitStatus();
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ error: (err as Error).message || String(err) })
                }
              ]
            }
          }
        };
      }
    }

    if (isNotification) {
      return { response: null };
    }

    return {
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` }
      }
    };
  }

  // ==================== Workspace Helpers ====================

  private loadWorkspace(): PersistedWorkspace {
    const raw = this.dubbingService.loadWorkspaceState();
    if (!raw) {
      return { projects: [], activeProjectId: '' };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspace>;
    const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
    const activeProjectId = parsed.activeProjectId || projects[0]?.id || '';
    return { projects, activeProjectId };
  }

  private saveWorkspace(ws: PersistedWorkspace, projectId?: string, reason?: string): void {
    this.dubbingService.saveWorkspaceState(JSON.stringify(ws));
    this.emitSync({ scope: 'workspace', projectId: projectId || ws.activeProjectId, reason });
  }

  private resolveProject(ws: PersistedWorkspace, projectId?: string): WorkspaceProject {
    const targetId = (projectId || '').trim() || ws.activeProjectId;
    const found = ws.projects.find((p) => p.id === targetId) || ws.projects[0];
    if (!found) {
      throw new Error('Workspace içinde proje bulunamadı.');
    }
    return found;
  }

  // ==================== Tool Dispatcher ====================

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'list_projects':
        return this.toolListProjects();
      case 'get_project_summary':
        return this.toolGetProjectSummary(args['projectId'] as string | undefined);
      case 'read_subtitles':
        return this.toolReadSubtitles(args);
      case 'update_subtitles':
        return this.toolUpdateSubtitles(args);
      case 'assign_speaker_voice':
        return this.toolAssignSpeakerVoice(args);
      case 'list_voices':
        return this.toolListVoices(args['provider'] as string | undefined);
      case 'run_partial_dub':
        return this.toolRunPartialDub(args);
      case 'translate_segments':
        return this.toolTranslateSegments(args);
      case 'list_series':
        return this.seriesBrainService.listSeries();
      case 'get_series':
        return this.toolGetSeries(String(args['seriesId'] || ''));
      case 'create_series':
        return this.toolCreateSeries(
          String(args['name'] || ''),
          typeof args['description'] === 'string' ? args['description'] : ''
        );
      case 'search_series_wiki':
        return this.toolSearchSeriesWiki(args);
      case 'search_series_rag':
        return this.toolSearchSeriesRag(args);
      case 'get_llm_traces':
        return this.toolGetLlmTraces(args);
      case 'get_manga_state':
        return this.toolGetMangaState();
      case 'capture_video_frames':
        return this.toolCaptureVideoFrames(args);
      case 'capture_anicli_frames':
        return this.toolCaptureAnicliFrames(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  // ==================== Tool Implementations ====================

  private toolListProjects(): unknown {
    const ws = this.loadWorkspace();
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

  private toolGetLlmTraces(args: Record<string, unknown>): unknown {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(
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

  private toolGetProjectSummary(projectId?: string): unknown {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, projectId);
    const speakers: Record<string, { count: number; voices: Record<string, number> }> = {};
    const statusCounts: Record<string, number> = { draft: 0, translated: 0, dubbed: 0 };

    for (const seg of proj.segments || []) {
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
      volumeTag: proj.volumeTag || null,
      totalSegments: proj.segments?.length || 0,
      statusCounts,
      speakers,
      activeMedia: activeMedia
        ? {
            id: activeMedia.id,
            name: activeMedia.name,
            filePath: activeMedia.filePath,
            duration: activeMedia.duration || 0,
            dubTrackPath: activeMedia.dubTrackPath || null,
            instrumentalPath: activeMedia.instrumentalPath || null
          }
        : null
    };
  }

  private toolReadSubtitles(args: Record<string, unknown>): unknown {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, args['projectId'] as string | undefined);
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

  private toolUpdateSubtitles(args: Record<string, unknown>): unknown {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, args['projectId'] as string | undefined);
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
      this.saveWorkspace(ws, proj.id, `MCP updated ${updatedIds.length} subtitle(s)`);
    }

    return {
      projectId: proj.id,
      updatedCount: updatedIds.length,
      updatedIds,
      missingIds
    };
  }

  private toolAssignSpeakerVoice(args: Record<string, unknown>): unknown {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, args['projectId'] as string | undefined);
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
      this.saveWorkspace(ws, proj.id, `MCP assigned voice ${voice} to ${speaker}`);
    }

    return { projectId: proj.id, speaker, voice, updatedSegmentCount: count };
  }

  private toolListVoices(provider?: string): unknown {
    const p = (provider || 'all').toLowerCase();
    if (p === 'openai') return { voices: OPENAI_VOICE_CATALOG };
    if (p === 'gemini') return { voices: GEMINI_VOICE_CATALOG };
    return {
      openai: OPENAI_VOICE_CATALOG,
      gemini: GEMINI_VOICE_CATALOG
    };
  }

  private async toolRunPartialDub(args: Record<string, unknown>): Promise<unknown> {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, args['projectId'] as string | undefined);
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

    const result = await this.dubbingService.synthesizePartialDub({
      projectId: proj.id,
      sourceFilePath: activeMedia.filePath,
      existingDubTrackPath: activeMedia.dubTrackPath,
      targetSegmentIds: targetIds,
      forceRegenerate: args['forceRegenerate'] !== false,
      duration,
      segments: proj.segments.map((s) => ({
        id: s.id,
        start: s.start,
        end: s.end,
        speaker: s.speaker,
        translatedText: s.translatedText,
        voice: s.voice || 'nova',
        speakingStyle: s.speakingStyle,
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

    this.saveWorkspace(ws, proj.id, `MCP partial dub (${result.synthesizedIds.length} segments)`);

    return {
      projectId: proj.id,
      dubTrackPath: result.dubTrackPath,
      synthesizedIds: result.synthesizedIds,
      patchedExisting: result.patchedExisting
    };
  }

  private async toolTranslateSegments(args: Record<string, unknown>): Promise<unknown> {
    const ws = this.loadWorkspace();
    const proj = this.resolveProject(ws, args['projectId'] as string | undefined);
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

    const translated = await this.dubbingService.translateSegments({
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
      this.saveWorkspace(ws, proj.id, `MCP translated ${count} segments`);
    }

    return { projectId: proj.id, translatedCount: count };
  }

  private toolGetSeries(seriesId: string): unknown {
    const series = this.seriesBrainService.getSeries(seriesId);
    if (!series) throw new Error(`Seri bulunamadı: ${seriesId}`);
    return series;
  }

  private toolCreateSeries(name: string, description = ''): unknown {
    const clean = name.trim();
    if (!clean) throw new Error('Seri adı boş olamaz.');
    const created = this.seriesBrainService.createSeries(clean, description);
    this.emitSync({ scope: 'series', seriesId: created.id, reason: `MCP created series ${clean}` });
    return created;
  }

  private toolSearchSeriesWiki(args: Record<string, unknown>): unknown {
    const seriesId = String(args['seriesId'] || '').trim();
    if (!seriesId) throw new Error('seriesId zorunludur.');
    const query = typeof args['query'] === 'string' ? args['query'] : '';
    const type =
      args['type'] === 'character' || args['type'] === 'location' ? args['type'] : 'all';
    const limit = Math.max(1, Math.min(50, Number(args['limit']) || 15));
    const hits = this.seriesBrainService.searchWiki(seriesId, query, type, limit);
    return { seriesId, query, type, count: hits.length, hits };
  }

  private async toolSearchSeriesRag(args: Record<string, unknown>): Promise<unknown> {
    const seriesId = String(args['seriesId'] || '').trim();
    const query = String(args['query'] || '').trim();
    const topK = Math.max(1, Math.min(15, Number(args['topK']) || 5));
    const volumeTag = typeof args['volumeTag'] === 'string' ? args['volumeTag'] : undefined;

    if (!seriesId || !query) throw new Error('seriesId ve query zorunludur.');
    const hits = await this.seriesBrainService.queryRag(seriesId, query, topK, volumeTag);
    return { seriesId, query, count: hits.length, hits };
  }

  private toolGetMangaState(): unknown {
    const raw = this.mangaService.loadState();
    if (!raw) return { chapters: [], activeChapterId: null };
    const parsed = JSON.parse(raw) as {
      activeChapterId?: string;
      chapters?: Array<{
        id: string;
        name: string;
        seriesId?: string;
        volumeTag?: string;
        pages?: Array<{
          id: string;
          fileName: string;
          status?: string;
          colorizedPath?: string;
          originalPath?: string;
        }>;
      }>;
    };

    return {
      activeChapterId: parsed.activeChapterId || null,
      chapters: (parsed.chapters || []).map((ch) => ({
        id: ch.id,
        name: ch.name,
        seriesId: ch.seriesId || null,
        volumeTag: ch.volumeTag || null,
        pageCount: ch.pages?.length || 0,
        pages: (ch.pages || []).map((pg) => ({
          id: pg.id,
          fileName: pg.fileName,
          status: pg.status || 'idle',
          originalPath: pg.originalPath || null,
          colorizedPath: pg.colorizedPath || null
        }))
      }))
    };
  }

  private getCapturesDir(): string {
    const base =
      (ConfigService.getVideosDirectory() || '').trim() ||
      path.join(app.getPath('videos'), 'DubAI');
    const dir = path.join(base, '.dubai-work', '_captures');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private resolveGitBashPath(): string {
    const home = os.homedir();
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      path.join(home, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'bash';
  }

  private resolveAniCliScriptPath(): string | null {
    const home = os.homedir();
    const candidates = [
      path.join(home, 'scoop', 'apps', 'ani-cli', 'current', 'ani-cli'),
      '/usr/local/bin/ani-cli',
      '/usr/bin/ani-cli'
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  private toPosixPath(winPath: string): string {
    const normalized = winPath.replace(/\\/g, '/');
    const driveMatch = normalized.match(/^([A-Za-z]):\/(.*)$/);
    if (driveMatch) {
      return `/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
    }
    return normalized;
  }

  private runProcess(
    cmd: string,
    args: string[],
    opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        env: opts.env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error(`Komut zaman aşımına uğradı (${Math.round((opts.timeoutMs || 30000) / 1000)}s): ${cmd}`));
      }, opts.timeoutMs || 30000);

      child.stdout.on('data', (d) => (stdout += d.toString('utf-8')));
      child.stderr.on('data', (d) => (stderr += d.toString('utf-8')));
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }

  private async extractFrameWithFfmpeg(
    inputUrlOrPath: string,
    timestampSec: number,
    outPath: string,
    maxWidth = 1280,
    referer?: string
  ): Promise<void> {
    const safeSec = Math.max(0, Number.isFinite(timestampSec) ? timestampSec : 0);
    const ffArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (/^https?:\/\//i.test(inputUrlOrPath)) {
      ffArgs.push(
        '-extension_picky',
        '0',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '3'
      );
      if (referer) {
        ffArgs.push('-referer', referer);
      }
    }
    ffArgs.push(
      '-ss',
      safeSec.toFixed(3),
      '-i',
      inputUrlOrPath,
      '-frames:v',
      '1',
      '-vf',
      `scale='min(${Math.max(320, Math.min(1920, Math.round(maxWidth)))},iw)':-2`,
      '-q:v',
      '2',
      outPath
    );

    const res = await this.runProcess('ffmpeg', ffArgs, { timeoutMs: 40000 });
    if (res.code !== 0 || !fs.existsSync(outPath)) {
      throw new Error(`ffmpeg kare yakalayamadı (${safeSec}s): ${res.stderr.trim().slice(0, 260) || 'çıktı oluşmadı'}`);
    }
  }

  private async toolCaptureVideoFrames(args: Record<string, unknown>): Promise<unknown> {
    let videoPath = typeof args['videoPath'] === 'string' ? args['videoPath'].trim() : '';
    const maxWidth = Number(args['maxWidth']) || 1280;
    const rawTimestamps = Array.isArray(args['timestampsSec'])
      ? (args['timestampsSec'] as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
      : [];
    const segmentIds = Array.isArray(args['segmentIds'])
      ? (args['segmentIds'] as unknown[]).map((s) => String(s).trim()).filter(Boolean)
      : [];

    const targets: Array<{ timestampSec: number; segmentId?: string }> = rawTimestamps.map((t) => ({
      timestampSec: t
    }));

    let projectIdUsed: string | null = null;
    if (!videoPath || segmentIds.length > 0) {
      const ws = this.loadWorkspace();
      const proj = this.resolveProject(ws, typeof args['projectId'] === 'string' ? args['projectId'] : undefined);
      projectIdUsed = proj.id;
      if (!videoPath) {
        const asset =
          proj.mediaAssets.find((m) => m.id === proj.activeMediaId) || proj.mediaAssets[0];
        videoPath = asset?.filePath || '';
      }
      if (segmentIds.length > 0) {
        const idSet = new Set(segmentIds);
        for (const seg of proj.segments || []) {
          if (idSet.has(seg.id)) {
            const mid = Math.max(0, (Number(seg.start) + Number(seg.end)) / 2);
            targets.push({ timestampSec: Math.round(mid * 100) / 100, segmentId: seg.id });
          }
        }
      }
    }

    if (!videoPath || !fs.existsSync(videoPath)) {
      throw new Error(`Video dosyası bulunamadı: ${videoPath || '(boş)'}`);
    }
    if (targets.length === 0) {
      throw new Error('En az bir timestampsSec veya segmentIds değeri vermelisiniz.');
    }

    const capped = targets.slice(0, 10);
    const outDir = this.getCapturesDir();
    const baseSlug = path
      .basename(videoPath, path.extname(videoPath))
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 32);

    const frames: Array<{ timestampSec: number; segmentId?: string; path: string }> = [];
    for (const t of capped) {
      const stamp = `${Math.round(t.timestampSec * 10)}ds`;
      const outPath = path.join(
        outDir,
        `vid_${baseSlug}_${stamp}_${crypto.randomBytes(3).toString('hex')}.jpg`
      );
      await this.extractFrameWithFfmpeg(videoPath, t.timestampSec, outPath, maxWidth);
      frames.push({
        timestampSec: t.timestampSec,
        ...(t.segmentId ? { segmentId: t.segmentId } : {}),
        path: outPath
      });
    }

    return {
      source: videoPath,
      projectId: projectIdUsed,
      count: frames.length,
      frames
    };
  }

  private async toolCaptureAnicliFrames(args: Record<string, unknown>): Promise<unknown> {
    const query = String(args['query'] || '').trim();
    const episode = String(args['episode'] ?? '').trim();
    const rawTimestamps = Array.isArray(args['timestampsSec'])
      ? (args['timestampsSec'] as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
      : [];
    const selectNth = Math.max(1, Math.round(Number(args['selectNth']) || 1));
    const quality = (typeof args['quality'] === 'string' ? args['quality'].trim() : '') || '720p';
    const dub = Boolean(args['dub']);
    const maxWidth = Number(args['maxWidth']) || 1280;

    if (!query) throw new Error('query (anime adı) zorunludur.');
    if (!episode) throw new Error('episode (bölüm numarası) zorunludur.');
    if (rawTimestamps.length === 0) {
      throw new Error('En az bir timestampsSec değeri vermelisiniz.');
    }

    const bashExe = this.resolveGitBashPath();
    const scriptPath = this.resolveAniCliScriptPath();
    const aniCliCmd = scriptPath ? `'${this.toPosixPath(scriptPath)}'` : 'ani-cli';
    const safeQuery = query.replace(/'/g, `'\\''`);
    const safeEp = episode.replace(/[^0-9.\-]/g, '');
    const safeQuality = quality.replace(/[^a-zA-Z0-9]/g, '') || '720p';
    const dubFlag = dub ? '--dub ' : '';

    // Write a tiny probe script named *mpv* so ani-cli prints --referrer, --sub-file, and stream URL without launching a player
    const probeWin = path.join(os.tmpdir(), 'dubai_mpv_probe.sh');
    fs.writeFileSync(
      probeWin,
      '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n',
      'utf-8'
    );
    const probePosix = this.toPosixPath(probeWin);

    const shellLine = `chmod +x '${probePosix}' && ${aniCliCmd} --no-detach --exit-after-play ${dubFlag}-S ${selectNth} -e '${safeEp}' -q '${safeQuality}' '${safeQuery}'`;
    const res = await this.runProcess(bashExe, ['-lc', shellLine], {
      env: { ...process.env, ANI_CLI_PLAYER: probePosix },
      timeoutMs: 35000
    });

    const lines = `${res.stdout}\n${res.stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const refererLine = lines.find((l) => l.startsWith('--referrer='));
    const referer = refererLine ? refererLine.slice('--referrer='.length).trim() : undefined;
    const subLine = lines.find((l) => l.startsWith('--sub-file='));
    const subtitleUrl = subLine ? subLine.slice('--sub-file='.length).trim() : undefined;
    const titleLine = lines.find((l) => l.startsWith('--force-media-title='));
    const mediaTitle = titleLine ? titleLine.slice('--force-media-title='.length).trim() : undefined;
    const streamUrl = lines.find((l) => /^https?:\/\//i.test(l));

    if (!streamUrl) {
      throw new Error(
        `ani-cli akış linki çözümlenemedi (exit ${res.code}): ${lines.slice(-6).join(' | ').slice(0, 320)}`
      );
    }

    const outDir = this.getCapturesDir();
    const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'anime';
    const capped = rawTimestamps.slice(0, 8);
    const frames: Array<{ timestampSec: number; path: string }> = [];

    for (const sec of capped) {
      const stamp = `${Math.round(sec)}s`;
      const outPath = path.join(
        outDir,
        `anicli_${slug}_ep${safeEp}_${stamp}_${crypto.randomBytes(3).toString('hex')}.jpg`
      );
      await this.extractFrameWithFfmpeg(streamUrl, sec, outPath, maxWidth, referer);
      frames.push({ timestampSec: sec, path: outPath });
    }

    return {
      query,
      episode: safeEp,
      selectNth,
      quality: safeQuality,
      dub,
      ...(mediaTitle ? { mediaTitle } : {}),
      streamResolved: true,
      ...(subtitleUrl ? { subtitleUrl } : {}),
      count: frames.length,
      frames
    };
  }
}
