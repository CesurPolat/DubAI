import * as http from 'http';
import * as crypto from 'crypto';
import { ipcMain, type WebContents } from 'electron';
import type { DubbingService } from './dubbing.service';
import type { MangaService } from './manga.service';
import type { SeriesBrainService } from './series-brain.service';
import { handleMcpHttpRequest } from '../modules/mcp/mcp-http';
import type {
  JsonRpcOutcome,
  JsonRpcRequest,
  McpServerStatus,
  McpSyncEvent,
  McpToolArguments,
  McpToolCallResult,
  McpToolHandlerContext,
  McpToolResult,
  WorkspaceProject,
  WorkspaceStateSnapshot
} from '../modules/mcp/mcp.types';
import { dubbingTools, llmTracesTool } from '../modules/mcp/tools/dubbing.tools';
import { pipelineStudioTools } from '../modules/mcp/tools/pipeline-studio.tools';
import { frameCaptureTools } from '../modules/mcp/tools/frame-capture.tools';
import { mangaStateTool, seriesTools } from '../modules/mcp/tools/series-manga.tools';

export type { McpServerStatus, McpSyncEvent } from '../modules/mcp/mcp.types';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4891;
const MAX_PORT_ATTEMPTS = 20;
const MCP_PROTOCOL_VERSION = '2025-03-26';

// MCP clients receive tools in the original listing order.
const TOOLS = [...dubbingTools, ...seriesTools, llmTracesTool, mangaStateTool, ...frameCaptureTools, ...pipelineStudioTools];
const MCP_TOOLS = TOOLS.map(({ handler, ...definition }) => definition);
const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export class McpServerService {
  private server: http.Server | null = null;
  private host = DEFAULT_HOST;
  private port = DEFAULT_PORT;
  private running = false;
  private readonly sessions = new Set<string>();
  private lastToolCall: McpServerStatus['lastToolCall'];
  private readonly toolContext: McpToolHandlerContext;

  constructor(
    private readonly webContents: WebContents,
    private readonly dubbingService: DubbingService,
    seriesBrainService: SeriesBrainService,
    mangaService: MangaService
  ) {
    this.toolContext = {
      dubbingService,
      seriesBrainService,
      mangaService,
      loadWorkspace: () => this.loadWorkspace(),
      saveWorkspace: (workspace, projectId, reason) => this.saveWorkspace(workspace, projectId, reason),
      resolveProject: (workspace, projectId) => this.resolveProject(workspace, projectId),
      emitSync: (event) => this.emitSync(event)
    };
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
        void handleMcpHttpRequest(req, res, {
          getStatus: () => this.getStatus(),
          deleteSession: (id) => this.sessions.delete(id),
          handleMessage: (message, sessionId) => this.handleJsonRpcMessage(message, sessionId)
        });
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

  private async handleJsonRpcMessage(
    msg: JsonRpcRequest,
    incomingSessionId: string
  ): Promise<JsonRpcOutcome> {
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
      const toolArgs = (msg.params?.['arguments'] as McpToolArguments) || {};
      return {
        response: { jsonrpc: '2.0', id, result: await this.callTool(toolName, toolArgs) }
      };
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

  private async callTool(toolName: string, args: McpToolArguments): Promise<McpToolCallResult> {
    try {
      const result = await this.executeTool(toolName, args);
      this.lastToolCall = { toolName, at: Date.now(), ok: true };
      this.emitStatus();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      this.lastToolCall = { toolName, at: Date.now(), ok: false };
      this.emitStatus();
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: (err as Error).message || String(err) }) }]
      };
    }
  }

  private async executeTool(toolName: string, args: McpToolArguments): Promise<McpToolResult> {
    const tool = TOOLS_BY_NAME.get(toolName);
    if (!tool) throw new Error(`Unknown tool: ${toolName}`);
    return tool.handler(this.toolContext, args);
  }

  private loadWorkspace(): WorkspaceStateSnapshot {
    const raw = this.dubbingService.loadWorkspaceState();
    if (!raw) {
      return { projects: [], activeProjectId: '' };
    }
    const parsed = JSON.parse(raw) as Partial<WorkspaceStateSnapshot>;
    const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
    const activeProjectId = parsed.activeProjectId || projects[0]?.id || '';
    return { projects, activeProjectId };
  }

  private saveWorkspace(ws: WorkspaceStateSnapshot, projectId?: string, reason?: string): void {
    this.dubbingService.saveWorkspaceState(JSON.stringify(ws));
    this.emitSync({ scope: 'workspace', projectId: projectId || ws.activeProjectId, reason });
  }

  private resolveProject(ws: WorkspaceStateSnapshot, projectId?: string): WorkspaceProject {
    const targetId = (projectId || '').trim() || ws.activeProjectId;
    const found = ws.projects.find((p) => p.id === targetId) || ws.projects[0];
    if (!found) {
      throw new Error('Workspace içinde proje bulunamadı.');
    }
    return found;
  }
}
