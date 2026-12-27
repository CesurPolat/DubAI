import type { DubbingService } from '../../services/dubbing.service';
import type { MangaService } from '../../services/manga.service';
import type { SeriesBrainService } from '../../services/series-brain.service';
import type { DubFitInfo } from '../dubbing/dubbing.types';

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

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface WorkspaceSubtitleSegment {
  id: string;
  start: number;
  end: number;
  speaker: string;
  originalText: string;
  translatedText: string;
  voice: string;
  speakingStyle?: string;
  speakerReason?: string;
  dubFit?: DubFitInfo;
  prosodyHint?: string;
  audioEmotion?: string;
  volume?: number;
  forceInstructions?: boolean;
  status: 'draft' | 'translated' | 'dubbed';
}

export interface WorkspaceMediaAsset {
  id: string;
  name: string;
  filePath: string;
  localFilePath?: string;
  vocalPath?: string;
  duration?: number;
  dubTrackPath?: string;
  instrumentalPath?: string;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  sourceLang: string;
  targetLang: string;
  seriesId?: string;
  episodeKey?: string;
  volumeTag?: string;
  updatedAt?: string;
  activeMediaId: string | null;
  mediaAssets: WorkspaceMediaAsset[];
  segments: WorkspaceSubtitleSegment[];
}

export interface WorkspaceStateSnapshot {
  projects: WorkspaceProject[];
  activeProjectId: string;
}

export type McpToolArguments = Record<string, unknown>;
export type McpToolResult = unknown;

export interface McpToolHandlerContext {
  readonly dubbingService: DubbingService;
  readonly seriesBrainService: SeriesBrainService;
  readonly mangaService: MangaService;
  loadWorkspace(): WorkspaceStateSnapshot;
  saveWorkspace(workspace: WorkspaceStateSnapshot, projectId?: string, reason?: string): void;
  resolveProject(workspace: WorkspaceStateSnapshot, projectId?: string): WorkspaceProject;
  emitSync(event: McpSyncEvent): void;
}

export interface McpTool extends McpToolDefinition {
  handler(
    context: McpToolHandlerContext,
    args: McpToolArguments
  ): McpToolResult | Promise<McpToolResult>;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
}

export interface JsonRpcOutcome {
  response: JsonRpcResponse | null;
  sessionId?: string;
}
