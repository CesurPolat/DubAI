import * as http from 'http';
import * as crypto from 'crypto';
import { ipcMain, WebContents } from 'electron';
import { DubbingService } from './dubbing.service';
import {
  SeriesBrainService,
  SeriesCharacter,
  SeriesCharacterRelation,
  SeriesGlossaryItem,
  SeriesLocation
} from './series-brain.service';
import { MangaService } from './manga.service';
import {
  GEMINI_VOICE_CATALOG,
  OPENAI_VOICE_CATALOG
} from './voice-catalog';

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
      'List all Series Brain bibles (shared anime/manga lore, character visual profiles, glossary, locations, LN RAG docs).',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_series_bible',
    description:
      'Read the full Series Bible (characters, sen/siz relations, visual specs, glossary, locations, LN documents) for a series.',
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
    description: 'Create a new Series Brain bible and live-sync the UI.',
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
    name: 'upsert_series_characters',
    description:
      'Insert or merge-update characters in a Series Bible (matched by name/aliases). Updates visual traits, speechStyle, sen/siz relations, and preferredVoice.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string', description: 'Target Series ID.' },
        characters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
              gender: { type: 'string', enum: ['female', 'male', 'unknown'] },
              ageGroup: { type: 'string', enum: ['child', 'young', 'adult', 'mature'] },
              personality: { type: 'string' },
              speechStyle: { type: 'string' },
              preferredVoice: { type: 'string' },
              volumeTag: { type: 'string' },
              relations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    targetName: { type: 'string' },
                    formality: { type: 'string', enum: ['sen', 'siz'] },
                    note: { type: 'string' }
                  },
                  required: ['targetName', 'formality']
                }
              },
              visual: {
                type: 'object',
                properties: {
                  hairColor: { type: 'string' },
                  eyeColor: { type: 'string' },
                  outfitColor: { type: 'string' },
                  skinTone: { type: 'string' },
                  auraColor: { type: 'string' },
                  notes: { type: 'string' }
                }
              }
            },
            required: ['name']
          }
        }
      },
      required: ['seriesId', 'characters']
    }
  },
  {
    name: 'add_series_glossary',
    description: 'Add or update terminology entries in a Series Bible glossary.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sourceTerm: { type: 'string' },
              targetTerm: { type: 'string' },
              category: { type: 'string', enum: ['skill', 'place', 'title', 'item', 'other'] },
              note: { type: 'string' }
            },
            required: ['sourceTerm', 'targetTerm']
          }
        }
      },
      required: ['seriesId', 'items']
    }
  },
  {
    name: 'add_series_locations',
    description: 'Add or update locations (visual atmosphere and palette notes) in a Series Bible.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        locations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              visualAtmosphere: { type: 'string' },
              paletteNotes: { type: 'string' }
            },
            required: ['name', 'visualAtmosphere']
          }
        }
      },
      required: ['seriesId', 'locations']
    }
  },
  {
    name: 'download_character_ref_image',
    description:
      'Download a character reference image from an http(s) URL and attach it to a character in a Series Bible.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        characterName: { type: 'string' },
        imageUrl: { type: 'string' }
      },
      required: ['seriesId', 'characterName', 'imageUrl']
    }
  },
  {
    name: 'search_series_rag',
    description:
      'Search indexed Light Novel documents in a Series Bible using hybrid/BM25 RAG.',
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
    name: 'get_manga_state',
    description:
      'Inspect Manga Colorization Studio chapters, page statuses, linked series, and character/style lock metadata.',
    inputSchema: {
      type: 'object',
      properties: {}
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
      case 'get_series_bible':
        return this.toolGetSeriesBible(String(args['seriesId'] || ''));
      case 'create_series':
        return this.toolCreateSeries(
          String(args['name'] || ''),
          typeof args['description'] === 'string' ? args['description'] : ''
        );
      case 'upsert_series_characters':
        return this.toolUpsertSeriesCharacters(args);
      case 'add_series_glossary':
        return this.toolAddSeriesGlossary(args);
      case 'add_series_locations':
        return this.toolAddSeriesLocations(args);
      case 'download_character_ref_image':
        return this.toolDownloadCharacterRefImage(args);
      case 'search_series_rag':
        return this.toolSearchSeriesRag(args);
      case 'get_manga_state':
        return this.toolGetMangaState();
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
        speakingStyle: s.speakingStyle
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
      sourceFilePath: activeMedia?.filePath,
      seriesId: proj.seriesId,
      volumeTag: proj.volumeTag,
      sourceLang: proj.sourceLang || 'en',
      targetLang: proj.targetLang || 'tr',
      segments: targets.map((s) => ({
        id: s.id,
        originalText: s.originalText,
        start: s.start,
        end: s.end,
        speaker: s.speaker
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

  private toolGetSeriesBible(seriesId: string): unknown {
    const bible = this.seriesBrainService.getSeries(seriesId);
    if (!bible) throw new Error(`Seri bulunamadı: ${seriesId}`);
    return bible;
  }

  private toolCreateSeries(name: string, description = ''): unknown {
    const clean = name.trim();
    if (!clean) throw new Error('Seri adı boş olamaz.');
    const created = this.seriesBrainService.createSeries(clean, description);
    this.emitSync({ scope: 'series', seriesId: created.id, reason: `MCP created series ${clean}` });
    return created;
  }

  private toolUpsertSeriesCharacters(args: Record<string, unknown>): unknown {
    const seriesId = String(args['seriesId'] || '').trim();
    const bible = this.seriesBrainService.getSeries(seriesId);
    if (!bible) throw new Error(`Seri bulunamadı: ${seriesId}`);

    const incomingList = Array.isArray(args['characters'])
      ? (args['characters'] as Array<Record<string, unknown>>)
      : [];
    if (incomingList.length === 0) throw new Error('characters dizisi boş olamaz.');

    let added = 0;
    let updated = 0;

    for (const raw of incomingList) {
      const name = String(raw['name'] || '').trim();
      if (!name) continue;
      const nameLower = name.toLowerCase();
      const incomingAliases = Array.isArray(raw['aliases'])
        ? raw['aliases'].map((a) => String(a).trim()).filter(Boolean)
        : [];

      const existing = bible.characters.find(
        (c) =>
          c.name.toLowerCase() === nameLower ||
          c.aliases.some((a) => a.toLowerCase() === nameLower) ||
          incomingAliases.some((a) => a.toLowerCase() === c.name.toLowerCase())
      );

      const visualRaw = (raw['visual'] as Record<string, unknown>) || {};
      const relationsRaw = Array.isArray(raw['relations'])
        ? (raw['relations'] as SeriesCharacterRelation[])
        : [];

      if (existing) {
        const aliasSet = new Set([...existing.aliases, ...incomingAliases]);
        aliasSet.delete(existing.name);
        existing.aliases = Array.from(aliasSet);
        if (raw['gender'] === 'female' || raw['gender'] === 'male' || raw['gender'] === 'unknown') {
          existing.gender = raw['gender'];
        }
        if (
          raw['ageGroup'] === 'child' ||
          raw['ageGroup'] === 'young' ||
          raw['ageGroup'] === 'adult' ||
          raw['ageGroup'] === 'mature'
        ) {
          existing.ageGroup = raw['ageGroup'];
        }
        if (typeof raw['personality'] === 'string' && raw['personality'].trim()) {
          existing.personality = raw['personality'].trim();
        }
        if (typeof raw['speechStyle'] === 'string' && raw['speechStyle'].trim()) {
          existing.speechStyle = raw['speechStyle'].trim();
        }
        if (typeof raw['preferredVoice'] === 'string' && raw['preferredVoice'].trim()) {
          existing.preferredVoice = raw['preferredVoice'].trim();
        }
        if (typeof raw['volumeTag'] === 'string' && raw['volumeTag'].trim()) {
          existing.volumeTag = raw['volumeTag'].trim();
        }
        existing.visual = {
          ...existing.visual,
          ...(typeof visualRaw['hairColor'] === 'string' ? { hairColor: visualRaw['hairColor'] } : {}),
          ...(typeof visualRaw['eyeColor'] === 'string' ? { eyeColor: visualRaw['eyeColor'] } : {}),
          ...(typeof visualRaw['outfitColor'] === 'string' ? { outfitColor: visualRaw['outfitColor'] } : {}),
          ...(typeof visualRaw['skinTone'] === 'string' ? { skinTone: visualRaw['skinTone'] } : {}),
          ...(typeof visualRaw['auraColor'] === 'string' ? { auraColor: visualRaw['auraColor'] } : {}),
          ...(typeof visualRaw['notes'] === 'string' ? { notes: visualRaw['notes'] } : {})
        };
        for (const rel of relationsRaw) {
          if (!rel?.targetName) continue;
          const idx = existing.relations.findIndex(
            (r) => r.targetName.toLowerCase() === rel.targetName.toLowerCase()
          );
          if (idx >= 0) existing.relations[idx] = rel;
          else existing.relations.push(rel);
        }
        updated++;
      } else {
        const created: SeriesCharacter = {
          id: makeId('char'),
          name,
          aliases: incomingAliases,
          gender:
            raw['gender'] === 'female' || raw['gender'] === 'male' ? raw['gender'] : 'unknown',
          ageGroup:
            raw['ageGroup'] === 'child' ||
            raw['ageGroup'] === 'young' ||
            raw['ageGroup'] === 'adult' ||
            raw['ageGroup'] === 'mature'
              ? raw['ageGroup']
              : 'young',
          personality: typeof raw['personality'] === 'string' ? raw['personality'] : undefined,
          speechStyle: typeof raw['speechStyle'] === 'string' ? raw['speechStyle'] : undefined,
          preferredVoice:
            typeof raw['preferredVoice'] === 'string' ? raw['preferredVoice'] : undefined,
          volumeTag: typeof raw['volumeTag'] === 'string' ? raw['volumeTag'] : undefined,
          relations: relationsRaw,
          visual: {
            hairColor: typeof visualRaw['hairColor'] === 'string' ? visualRaw['hairColor'] : undefined,
            eyeColor: typeof visualRaw['eyeColor'] === 'string' ? visualRaw['eyeColor'] : undefined,
            outfitColor:
              typeof visualRaw['outfitColor'] === 'string' ? visualRaw['outfitColor'] : undefined,
            skinTone: typeof visualRaw['skinTone'] === 'string' ? visualRaw['skinTone'] : undefined,
            auraColor: typeof visualRaw['auraColor'] === 'string' ? visualRaw['auraColor'] : undefined,
            notes: typeof visualRaw['notes'] === 'string' ? visualRaw['notes'] : undefined
          },
          refImagePaths: []
        };
        bible.characters.push(created);
        added++;
      }
    }

    this.seriesBrainService.saveSeries(bible);
    this.emitSync({
      scope: 'series',
      seriesId: bible.id,
      reason: `MCP upserted characters (+${added}, ~${updated})`
    });

    return { seriesId: bible.id, added, updated, totalCharacters: bible.characters.length };
  }

  private toolAddSeriesGlossary(args: Record<string, unknown>): unknown {
    const seriesId = String(args['seriesId'] || '').trim();
    const bible = this.seriesBrainService.getSeries(seriesId);
    if (!bible) throw new Error(`Seri bulunamadı: ${seriesId}`);

    const items = Array.isArray(args['items'])
      ? (args['items'] as Array<Record<string, unknown>>)
      : [];
    let added = 0;
    let updated = 0;

    for (const raw of items) {
      const sourceTerm = String(raw['sourceTerm'] || '').trim();
      const targetTerm = String(raw['targetTerm'] || '').trim();
      if (!sourceTerm || !targetTerm) continue;
      const category =
        raw['category'] === 'skill' ||
        raw['category'] === 'place' ||
        raw['category'] === 'title' ||
        raw['category'] === 'item'
          ? raw['category']
          : 'other';
      const note = typeof raw['note'] === 'string' ? raw['note'] : undefined;

      const existing = bible.glossary.find(
        (g) => g.sourceTerm.toLowerCase() === sourceTerm.toLowerCase()
      );
      if (existing) {
        existing.targetTerm = targetTerm;
        existing.category = category;
        if (note !== undefined) existing.note = note;
        updated++;
      } else {
        const entry: SeriesGlossaryItem = {
          id: makeId('gloss'),
          sourceTerm,
          targetTerm,
          category,
          note
        };
        bible.glossary.push(entry);
        added++;
      }
    }

    this.seriesBrainService.saveSeries(bible);
    this.emitSync({ scope: 'series', seriesId: bible.id, reason: 'MCP updated glossary' });
    return { seriesId: bible.id, added, updated, totalGlossary: bible.glossary.length };
  }

  private toolAddSeriesLocations(args: Record<string, unknown>): unknown {
    const seriesId = String(args['seriesId'] || '').trim();
    const bible = this.seriesBrainService.getSeries(seriesId);
    if (!bible) throw new Error(`Seri bulunamadı: ${seriesId}`);

    const locations = Array.isArray(args['locations'])
      ? (args['locations'] as Array<Record<string, unknown>>)
      : [];
    let added = 0;
    let updated = 0;

    for (const raw of locations) {
      const name = String(raw['name'] || '').trim();
      const visualAtmosphere = String(raw['visualAtmosphere'] || '').trim();
      if (!name || !visualAtmosphere) continue;
      const paletteNotes = typeof raw['paletteNotes'] === 'string' ? raw['paletteNotes'] : undefined;

      const existing = bible.locations.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        existing.visualAtmosphere = visualAtmosphere;
        if (paletteNotes !== undefined) existing.paletteNotes = paletteNotes;
        updated++;
      } else {
        const loc: SeriesLocation = {
          id: makeId('loc'),
          name,
          visualAtmosphere,
          paletteNotes
        };
        bible.locations.push(loc);
        added++;
      }
    }

    this.seriesBrainService.saveSeries(bible);
    this.emitSync({ scope: 'series', seriesId: bible.id, reason: 'MCP updated locations' });
    return { seriesId: bible.id, added, updated, totalLocations: bible.locations.length };
  }

  private async toolDownloadCharacterRefImage(args: Record<string, unknown>): Promise<unknown> {
    const seriesId = String(args['seriesId'] || '').trim();
    const characterName = String(args['characterName'] || '').trim();
    const imageUrl = String(args['imageUrl'] || '').trim();

    if (!seriesId || !characterName || !imageUrl) {
      throw new Error('seriesId, characterName ve imageUrl zorunludur.');
    }

    const bible = this.seriesBrainService.getSeries(seriesId);
    if (!bible) throw new Error(`Seri bulunamadı: ${seriesId}`);

    const charLower = characterName.toLowerCase();
    const char = bible.characters.find(
      (c) =>
        c.name.toLowerCase() === charLower ||
        c.aliases.some((a) => a.toLowerCase() === charLower)
    );
    if (!char) throw new Error(`Karakter bulunamadı: ${characterName}`);

    const resp = await fetch(imageUrl);
    if (!resp.ok) {
      throw new Error(`Görsel indirilemedi (HTTP ${resp.status})`);
    }
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    let ext = '.jpg';
    if (contentType.includes('png') || imageUrl.toLowerCase().endsWith('.png')) ext = '.png';
    else if (contentType.includes('webp') || imageUrl.toLowerCase().endsWith('.webp')) ext = '.webp';

    const buffer = Buffer.from(await resp.arrayBuffer());
    const savedPath = this.seriesBrainService.saveRefImageBuffer(
      bible.id,
      char.name.replace(/[^a-zA-Z0-9_-]/g, '_'),
      ext,
      buffer
    );

    if (!char.refImagePaths.includes(savedPath)) {
      char.refImagePaths.push(savedPath);
      this.seriesBrainService.saveSeries(bible);
      this.emitSync({
        scope: 'series',
        seriesId: bible.id,
        reason: `MCP downloaded ref image for ${char.name}`
      });
    }

    return { seriesId: bible.id, characterName: char.name, savedPath };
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
}
