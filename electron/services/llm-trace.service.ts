import { app, ipcMain, WebContents } from 'electron';
import * as fs from 'fs';
import * as path from 'node:path';
import { ConfigService } from './config.service';

export const LLM_TRACE_STAGES = ['translate', 'analyze', 'shorten', 'combined', 'decision'] as const;
export type LlmTraceStage = typeof LLM_TRACE_STAGES[number];

export type LlmRagMode =
  | 'hybrid'
  | 'bm25'
  | 'wiki-chapter'
  | 'episode-span'
  | 'cache-hit'
  | 'no-hit'
  | 'disabled';

export interface LlmTraceRagHit {
  chunkId: string;
  docTitle: string;
  volumeTag?: string;
  score: number;
  mode?: 'hybrid' | 'bm25';
  snippet: string;
}

export interface LlmTraceRagInfo {
  seriesId?: string;
  seriesName?: string;
  volumeTag?: string;
  query: string;
  mode: LlmRagMode;
  hitCount: number;
  hits: LlmTraceRagHit[];
  sentPassages: Array<{ docTitle: string; volumeTag?: string; text: string }>;
  wikiCharacters: string[];
  latencyMs?: number;
}

export interface LlmTraceEntry {
  id: string;
  ts: number;
  projectId: string;
  projectName?: string;
  stage: LlmTraceStage;
  provider: string;
  model: string;
  segmentIds: string[];
  batchSize: number;
  activeRules?: Array<{ id: string; title: string }>;
  rag?: LlmTraceRagInfo;
  contextCounts?: {
    previous?: number;
    next?: number;
    knownCharacters?: number;
    seriesCast?: number;
  };
  systemPrompt?: string;
  userPayload?: string;
  rawResponse?: string;
  savedOutputs?: Record<string, unknown>;
  fallbackUsed?: boolean;
  error?: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  latencyMs?: number;
}

export interface LlmTraceQuery {
  projectId: string;
  segmentId?: string;
  stage?: LlmTraceStage;
  limit?: number;
}

export interface LlmTraceRecordInput extends Omit<LlmTraceEntry, 'id' | 'ts'> {
  id?: string;
  ts?: number;
}

const MAX_TEXT_FIELD_LEN = 48_000;
const MAX_ENTRIES_PER_PROJECT = 600;

function safeProjectKey(projectId?: string): string {
  const clean = (projectId || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  return clean || '_global';
}

function clampText(value: string | undefined, maxLen = MAX_TEXT_FIELD_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}\n…[truncated ${value.length - maxLen} chars]`;
}

class LlmTraceManager {
  private webContents: WebContents | null = null;
  private ipcRegistered = false;

  attachWebContents(webContents: WebContents): void {
    this.webContents = webContents;
    if (!this.ipcRegistered) {
      this.registerIpcHandlers();
      this.ipcRegistered = true;
    }
  }

  private getTracesDir(): string {
    const videosDir = (ConfigService.getVideosDirectory() || '').trim();
    const baseDir = videosDir
      ? path.join(videosDir, '.dubai-work', 'traces')
      : path.join(app.getPath('userData'), 'traces');
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    return baseDir;
  }

  getTraceFilePath(projectId?: string): string {
    return path.join(this.getTracesDir(), `${safeProjectKey(projectId)}.jsonl`);
  }

  record(input: LlmTraceRecordInput): LlmTraceEntry {
    const projectId = (input.projectId || '').trim() || '_global';
    const traceMode = ConfigService.getStudioSettings().dubbing.llmTraceMode;
    const baseId = input.id || `trc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const baseTs = typeof input.ts === 'number' ? input.ts : Date.now();

    if (traceMode === 'off') {
      return {
        ...input,
        id: baseId,
        ts: baseTs,
        projectId
      };
    }

    const entry: LlmTraceEntry =
      traceMode === 'summary'
        ? {
            ...input,
            id: baseId,
            ts: baseTs,
            projectId,
            systemPrompt: undefined,
            userPayload: undefined,
            rawResponse: undefined,
            savedOutputs: undefined
          }
        : {
            ...input,
            id: baseId,
            ts: baseTs,
            projectId,
            systemPrompt: clampText(input.systemPrompt, 24_000),
            userPayload: clampText(input.userPayload, MAX_TEXT_FIELD_LEN),
            rawResponse: clampText(input.rawResponse, MAX_TEXT_FIELD_LEN)
          };

    try {
      const filePath = this.getTraceFilePath(projectId);
      fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      this.trimIfNeeded(filePath);
    } catch (err) {
      console.warn('[LlmTrace] Failed to append trace:', err);
    }

    return entry;
  }

  private trimIfNeeded(filePath: string): void {
    try {
      const stat = fs.statSync(filePath);
      // Only check line count when file grows over ~4MB
      if (stat.size < 4 * 1024 * 1024) return;
      const lines = fs
        .readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      if (lines.length > MAX_ENTRIES_PER_PROJECT) {
        const kept = lines.slice(-MAX_ENTRIES_PER_PROJECT);
        fs.writeFileSync(filePath, `${kept.join('\n')}\n`, 'utf8');
      }
    } catch {
      // ignore trim failure
    }
  }

  query(filter: LlmTraceQuery): LlmTraceEntry[] {
    const filePath = this.getTraceFilePath(filter.projectId);
    if (!fs.existsSync(filePath)) return [];

    const results: LlmTraceEntry[] = [];
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const lines = raw.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed) as LlmTraceEntry;
          if (!entry || typeof entry.ts !== 'number') continue;
          if (filter.stage && entry.stage !== filter.stage) continue;
          if (filter.segmentId && !(entry.segmentIds || []).includes(filter.segmentId)) continue;
          results.push(entry);
          if (filter.limit && filter.limit > 0 && results.length >= filter.limit) {
            break;
          }
        } catch {
          // skip malformed line
        }
      }
    } catch (err) {
      console.warn('[LlmTrace] Failed to read traces:', err);
    }
    return results;
  }

  clear(projectId: string): boolean {
    try {
      const filePath = this.getTraceFilePath(projectId);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      return true;
    } catch (err) {
      console.warn('[LlmTrace] Failed to clear traces:', err);
      return false;
    }
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('llmTrace:query', (_e, filter: LlmTraceQuery) => this.query(filter));
    ipcMain.handle('llmTrace:clear', (_e, projectId: string) => this.clear(projectId));
  }
}

export const llmTraceService = new LlmTraceManager();
