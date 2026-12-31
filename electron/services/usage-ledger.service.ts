import { app, ipcMain, WebContents } from 'electron';
import * as fs from 'fs';
import * as path from 'node:path';
import { ConfigService } from './config.service';
import { OpenRouterCreditsSummary } from './manga.service';

export type UsageArea = 'dubbing' | 'manga' | 'series-brain';

export type UsageOperation =
  | 'translate'
  | 'analyze'
  | 'combined'
  | 'audio-judge'
  | 'decision'
  | 'tts'
  | 'stt'
  | 'calibrate'
  | 'manga-colorize'
  | 'manga-vlm'
  | 'embedding';

export type UsageUnitLabel = 'replik' | 'sayfa' | 'ses' | 'chunk' | 'istek';

export interface UsageLedgerEntry {
  id: string;
  ts: number;
  area: UsageArea;
  op: UsageOperation;
  projectId?: string;
  projectName?: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  units: number;
  unitLabel: UsageUnitLabel;
  chars?: number;
  costUsd: number;
  isEstimated: boolean;
}

export interface UsageOperationBreakdown {
  op: UsageOperation;
  area: UsageArea;
  unitLabel: UsageUnitLabel;
  requests: number;
  units: number;
  chars: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  avgCostPerUnit: number;
  hasEstimated: boolean;
}

export interface UsageModelBreakdown {
  model: string;
  provider: string;
  ops: UsageOperation[];
  unitLabel: UsageUnitLabel;
  requests: number;
  units: number;
  chars: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  avgCostPerUnit: number;
  highReasoningRequests: number;
  hasEstimated: boolean;
}

export interface GlobalUsageSummary {
  totalCostUsd: number;
  todayCostUsd: number;
  monthCostUsd: number;
  totalRequests: number;
  totalUnits: number;
  totalChars: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  hasEstimated: boolean;
  highReasoningRequests: number;
  byOperation: UsageOperationBreakdown[];
  byModel: UsageModelBreakdown[];
  recent: UsageLedgerEntry[];
}

export interface UsageQueryFilter {
  projectId?: string;
  area?: UsageArea;
}

export interface RecordUsageInput {
  area: UsageArea;
  op: UsageOperation;
  projectId?: string;
  projectName?: string;
  provider: string;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  units?: number;
  unitLabel?: UsageUnitLabel;
  chars?: number;
  costUsd?: number;
  isEstimated?: boolean;
}

const DEFAULT_UNIT_BY_OP: Record<UsageOperation, UsageUnitLabel> = {
  translate: 'replik',
  analyze: 'replik',
  combined: 'replik',
  'audio-judge': 'ses',
  decision: 'istek',
  tts: 'replik',
  stt: 'istek',
  calibrate: 'ses',
  'manga-colorize': 'sayfa',
  'manga-vlm': 'sayfa',
  embedding: 'chunk'
};

const LLM_PRICING_PER_M: Array<{ match: string; input: number; output: number }> = [
  { match: 'gpt-4o-mini', input: 0.15, output: 0.6 },
  { match: 'gpt-4.1-mini', input: 0.4, output: 1.6 },
  { match: 'gpt-4.1-nano', input: 0.1, output: 0.4 },
  { match: 'gpt-4.1', input: 2.0, output: 8.0 },
  { match: 'gpt-4o', input: 2.5, output: 10.0 },
  { match: 'text-embedding-3-large', input: 0.13, output: 0 },
  { match: 'text-embedding-3-small', input: 0.02, output: 0 },
  { match: 'google/gemini-decision-2', input: 0.1, output: 0 },
  { match: 'google/gemini-decision-1', input: 0.1, output: 0 }
];

export function estimateLlmCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number
): { costUsd: number; isEstimated: boolean } {
  const low = (model || '').toLowerCase();
  if (low.includes(':free')) {
    return { costUsd: 0, isEstimated: false };
  }
  const hit = LLM_PRICING_PER_M.find((p) => low.includes(p.match));
  if (!hit) {
    return { costUsd: 0, isEstimated: true };
  }
  const cost = (promptTokens * hit.input + completionTokens * hit.output) / 1_000_000;
  return { costUsd: cost, isEstimated: true };
}

export const TTS_PRICING_PER_M_CHARS: Array<{ match: string; perMillionChars: number }> = [
  { match: 'tts-1-hd', perMillionChars: 30 },
  { match: 'gpt-4o-mini-tts', perMillionChars: 12 },
  { match: 'tts-1', perMillionChars: 15 },
  { match: 'elevenlabs', perMillionChars: 180 },
  { match: 'cartesia', perMillionChars: 38 },
  { match: 'minimax', perMillionChars: 30 },
  { match: 'fish-audio', perMillionChars: 15 },
  { match: 'qwen-audio-3.1-tts-flash', perMillionChars: 8 },
  { match: 'qwen-audio-3.0-tts-flash', perMillionChars: 8 },
  { match: 'qwen', perMillionChars: 12 },
  { match: 'seed-audio', perMillionChars: 15 },
  { match: 'stepaudio', perMillionChars: 12 },
  { match: 'gemini', perMillionChars: 12 }
];

export type PricingSource = 'free' | 'catalog' | 'ledger' | 'table';

export function resolveTtsPricePerMChars(
  model: string,
  catalogPricePerM?: number | null
): { pricePerM: number; source: PricingSource } {
  const low = (model || '').toLowerCase();
  if (low.includes(':free')) {
    return { pricePerM: 0, source: 'free' };
  }
  if (typeof catalogPricePerM === 'number' && Number.isFinite(catalogPricePerM) && catalogPricePerM >= 0) {
    return { pricePerM: catalogPricePerM, source: catalogPricePerM === 0 ? 'free' : 'catalog' };
  }
  const observed = usageLedger.getObservedTtsPricePerMChars(model);
  if (observed !== null) {
    return { pricePerM: observed, source: 'ledger' };
  }
  const hit = TTS_PRICING_PER_M_CHARS.find((p) => low.includes(p.match));
  return { pricePerM: hit ? hit.perMillionChars : 15, source: 'table' };
}

export function estimateTtsCostUsd(
  model: string,
  chars: number,
  catalogPricePerM?: number | null
): { costUsd: number; isEstimated: boolean; pricePerM: number; source: PricingSource } {
  const safeChars = Math.max(0, chars);
  const { pricePerM, source } = resolveTtsPricePerMChars(model, catalogPricePerM);
  if (source === 'free') {
    return { costUsd: 0, isEstimated: false, pricePerM: 0, source };
  }
  if (safeChars === 0) {
    return { costUsd: 0, isEstimated: source === 'table', pricePerM, source };
  }
  return {
    costUsd: (safeChars * pricePerM) / 1_000_000,
    isEstimated: source !== 'catalog' && source !== 'ledger',
    pricePerM,
    source
  };
}

class UsageLedgerManager {
  private webContents: WebContents | null = null;
  private cache: UsageLedgerEntry[] | null = null;
  private cachedPath: string | null = null;
  private ipcRegistered = false;

  attachWebContents(webContents: WebContents): void {
    this.webContents = webContents;
    if (!this.ipcRegistered) {
      this.registerIpcHandlers();
      this.ipcRegistered = true;
    }
  }

  private getLedgerPath(): string {
    const videosDir = (ConfigService.getVideosDirectory() || '').trim();
    const baseDir = videosDir ? path.join(videosDir, '.dubai-work') : app.getPath('userData');
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    return path.join(baseDir, 'usage-ledger.jsonl');
  }

  private loadAll(): UsageLedgerEntry[] {
    const filePath = this.getLedgerPath();
    if (this.cache && this.cachedPath === filePath) {
      return this.cache;
    }
    if (!fs.existsSync(filePath)) {
      this.cache = [];
      this.cachedPath = filePath;
      return this.cache;
    }

    const entries: UsageLedgerEntry[] = [];
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as UsageLedgerEntry;
          if (parsed && typeof parsed.ts === 'number' && parsed.model) {
            entries.push(parsed);
          }
        } catch {
          // skip malformed line
        }
      }
    } catch (err) {
      console.warn('[UsageLedger] Failed to read ledger:', err);
    }

    this.cache = entries;
    this.cachedPath = filePath;
    return entries;
  }

  record(input: RecordUsageInput): UsageLedgerEntry {
    const promptTokens = Math.max(0, Math.round(Number(input.promptTokens || 0)));
    const completionTokens = Math.max(0, Math.round(Number(input.completionTokens || 0)));
    const reasoningTokens = Math.max(0, Math.round(Number(input.reasoningTokens || 0)));
    const totalTokens = Math.max(
      promptTokens + completionTokens,
      Math.round(Number(input.totalTokens || 0))
    );
    const units = Math.max(1, Math.round(Number(input.units || 1)));
    const unitLabel = input.unitLabel || DEFAULT_UNIT_BY_OP[input.op] || 'istek';
    const costUsd = Math.max(0, Number(input.costUsd || 0));

    const entry: UsageLedgerEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      area: input.area,
      op: input.op,
      projectId: input.projectId || undefined,
      projectName: input.projectName || undefined,
      provider: input.provider || 'unknown',
      model: input.model || 'unknown',
      promptTokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      units,
      unitLabel,
      chars: typeof input.chars === 'number' ? Math.max(0, Math.round(input.chars)) : undefined,
      costUsd,
      isEstimated: Boolean(input.isEstimated)
    };

    try {
      const filePath = this.getLedgerPath();
      fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      if (this.cache && this.cachedPath === filePath) {
        this.cache.push(entry);
      } else {
        this.cache = null;
      }
    } catch (err) {
      console.warn('[UsageLedger] Failed to append entry:', err);
    }

    if (this.webContents && !this.webContents.isDestroyed()) {
      try {
        this.webContents.send('usage:updated', entry);
      } catch {
        // ignore if window is closing
      }
    }

    return entry;
  }

  clear(filter?: UsageQueryFilter): void {
    const filePath = this.getLedgerPath();
    if (!filter?.projectId && !filter?.area) {
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch (err) {
        console.warn('[UsageLedger] Failed to clear ledger:', err);
      }
      this.cache = [];
      this.cachedPath = filePath;
    } else {
      const remaining = this.loadAll().filter((e) => {
        if (filter.projectId && e.projectId !== filter.projectId) return true;
        if (filter.area && e.area !== filter.area) return true;
        return false;
      });
      try {
        const content = remaining.map((e) => JSON.stringify(e)).join('\n');
        fs.writeFileSync(filePath, content ? `${content}\n` : '', 'utf8');
      } catch (err) {
        console.warn('[UsageLedger] Failed to rewrite filtered ledger:', err);
      }
      this.cache = remaining;
      this.cachedPath = filePath;
    }

    if (this.webContents && !this.webContents.isDestroyed()) {
      try {
        this.webContents.send('usage:updated', null);
      } catch {
        // ignore
      }
    }
  }

  getSummary(filter?: UsageQueryFilter): GlobalUsageSummary {
    const all = this.loadAll();
    const filtered = all.filter((e) => {
      if (filter?.projectId && e.projectId !== filter.projectId) return false;
      if (filter?.area && e.area !== filter.area) return false;
      return true;
    });

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    let totalCostUsd = 0;
    let todayCostUsd = 0;
    let monthCostUsd = 0;
    let totalUnits = 0;
    let totalChars = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;
    let hasEstimated = false;
    let highReasoningRequests = 0;

    const opMap = new Map<UsageOperation, UsageOperationBreakdown>();
    const modelMap = new Map<string, UsageModelBreakdown>();

    for (const e of filtered) {
      totalCostUsd += e.costUsd;
      if (e.ts >= startOfToday) todayCostUsd += e.costUsd;
      if (e.ts >= startOfMonth) monthCostUsd += e.costUsd;
      totalUnits += e.units;
      totalChars += e.chars || 0;
      promptTokens += e.promptTokens;
      completionTokens += e.completionTokens;
      reasoningTokens += e.reasoningTokens;
      totalTokens += e.totalTokens;
      if (e.isEstimated) hasEstimated = true;

      const isHighReasoning =
        e.reasoningTokens > 200 && e.reasoningTokens > Math.max(1, e.completionTokens) * 1.5;
      if (isHighReasoning) highReasoningRequests += 1;

      const opRow = opMap.get(e.op) ?? {
        op: e.op,
        area: e.area,
        unitLabel: e.unitLabel,
        requests: 0,
        units: 0,
        chars: 0,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        avgCostPerUnit: 0,
        hasEstimated: false
      };
      opRow.requests += 1;
      opRow.units += e.units;
      opRow.chars += e.chars || 0;
      opRow.promptTokens += e.promptTokens;
      opRow.completionTokens += e.completionTokens;
      opRow.reasoningTokens += e.reasoningTokens;
      opRow.totalTokens += e.totalTokens;
      opRow.costUsd += e.costUsd;
      if (e.isEstimated) opRow.hasEstimated = true;
      opMap.set(e.op, opRow);

      const mKey = `${e.provider}::${e.model}`;
      const mRow = modelMap.get(mKey) ?? {
        model: e.model,
        provider: e.provider,
        ops: [],
        unitLabel: e.unitLabel,
        requests: 0,
        units: 0,
        chars: 0,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        avgCostPerUnit: 0,
        highReasoningRequests: 0,
        hasEstimated: false
      };
      if (!mRow.ops.includes(e.op)) mRow.ops.push(e.op);
      mRow.requests += 1;
      mRow.units += e.units;
      mRow.chars += e.chars || 0;
      mRow.promptTokens += e.promptTokens;
      mRow.completionTokens += e.completionTokens;
      mRow.reasoningTokens += e.reasoningTokens;
      mRow.totalTokens += e.totalTokens;
      mRow.costUsd += e.costUsd;
      if (isHighReasoning) mRow.highReasoningRequests += 1;
      if (e.isEstimated) mRow.hasEstimated = true;
      modelMap.set(mKey, mRow);
    }

    const byOperation = Array.from(opMap.values())
      .map((row) => ({
        ...row,
        avgCostPerUnit: row.units > 0 ? row.costUsd / row.units : 0
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);

    const byModel = Array.from(modelMap.values())
      .map((row) => ({
        ...row,
        avgCostPerUnit: row.units > 0 ? row.costUsd / row.units : 0
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);

    const recent = filtered.slice(-20).reverse();

    return {
      totalCostUsd,
      todayCostUsd,
      monthCostUsd,
      totalRequests: filtered.length,
      totalUnits,
      totalChars,
      promptTokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      hasEstimated,
      highReasoningRequests,
      byOperation,
      byModel,
      recent
    };
  }

  async getOpenRouterCredits(): Promise<OpenRouterCreditsSummary> {
    const rawKey = (ConfigService.get('openRouterToken') || '').trim();
    if (!rawKey) {
      return {
        ok: false,
        totalCredits: 0,
        totalUsage: 0,
        remainingCredits: 0,
        keyLimit: null,
        keyLimitRemaining: null,
        keyUsageDaily: 0,
        keyUsageMonthly: 0,
        error: 'OpenRouter API anahtarı tanımlı değil.'
      };
    }

    const headers = {
      Authorization: `Bearer ${rawKey}`,
      'HTTP-Referer': 'https://dubai.local',
      'X-Title': 'DubAI Studio'
    };

    try {
      const [creditsRes, keyRes] = await Promise.all([
        fetch('https://openrouter.ai/api/v1/credits', { headers }).catch(() => null),
        fetch('https://openrouter.ai/api/v1/key', { headers }).catch(() => null)
      ]);

      let totalCredits = 0;
      let totalUsage = 0;
      let hasCreditsData = false;

      if (creditsRes && creditsRes.ok) {
        const cJson = (await creditsRes.json()) as {
          data?: { total_credits?: number; total_usage?: number };
        };
        totalCredits = Number(cJson?.data?.total_credits || 0);
        totalUsage = Number(cJson?.data?.total_usage || 0);
        hasCreditsData = true;
      }

      let keyLimit: number | null = null;
      let keyLimitRemaining: number | null = null;
      let keyUsageDaily = 0;
      let keyUsageMonthly = 0;
      let hasKeyData = false;

      if (keyRes && keyRes.ok) {
        const kJson = (await keyRes.json()) as {
          data?: {
            limit?: number | null;
            limit_remaining?: number | null;
            usage_daily?: number;
            usage_monthly?: number;
          };
        };
        keyLimit = typeof kJson?.data?.limit === 'number' ? kJson.data.limit : null;
        keyLimitRemaining =
          typeof kJson?.data?.limit_remaining === 'number' ? kJson.data.limit_remaining : null;
        keyUsageDaily = Number(kJson?.data?.usage_daily || 0);
        keyUsageMonthly = Number(kJson?.data?.usage_monthly || 0);
        hasKeyData = true;
      }

      if (!hasCreditsData && !hasKeyData) {
        return {
          ok: false,
          totalCredits: 0,
          totalUsage: 0,
          remainingCredits: 0,
          keyLimit: null,
          keyLimitRemaining: null,
          keyUsageDaily: 0,
          keyUsageMonthly: 0,
          error: 'OpenRouter kredi bilgisi alınamadı.'
        };
      }

      return {
        ok: true,
        totalCredits,
        totalUsage,
        remainingCredits: Math.max(0, totalCredits - totalUsage),
        keyLimit,
        keyLimitRemaining,
        keyUsageDaily,
        keyUsageMonthly
      };
    } catch (err) {
      return {
        ok: false,
        totalCredits: 0,
        totalUsage: 0,
        remainingCredits: 0,
        keyLimit: null,
        keyLimitRemaining: null,
        keyUsageDaily: 0,
        keyUsageMonthly: 0,
        error: err instanceof Error ? err.message : 'OpenRouter bakiye sorgusu başarısız.'
      };
    }
  }

  getObservedTtsPricePerMChars(model: string): number | null {
    const low = (model || '').trim().toLowerCase();
    if (!low) return null;
    let totalChars = 0;
    let totalCost = 0;
    for (const e of this.loadAll()) {
      if (e.op !== 'tts' && e.op !== 'calibrate') continue;
      if (e.isEstimated) continue;
      if ((e.model || '').trim().toLowerCase() !== low) continue;
      const c = Number(e.chars || 0);
      if (c > 0 && e.costUsd >= 0) {
        totalChars += c;
        totalCost += e.costUsd;
      }
    }
    if (totalChars < 50) return null;
    return Math.round(((totalCost / totalChars) * 1_000_000) * 100) / 100;
  }

  getObservedOpCostPerUnit(
    model: string,
    op: UsageOperation
  ): { avgCostPerUnit: number; sampleUnits: number } | null {
    const low = (model || '').trim().toLowerCase();
    if (!low) return null;
    let totalUnits = 0;
    let totalCost = 0;
    for (const e of this.loadAll()) {
      if (e.op !== op || e.isEstimated) continue;
      if ((e.model || '').trim().toLowerCase() !== low) continue;
      if (e.units > 0 && e.costUsd >= 0) {
        totalUnits += e.units;
        totalCost += e.costUsd;
      }
    }
    if (totalUnits < 5) return null;
    return { avgCostPerUnit: totalCost / totalUnits, sampleUnits: totalUnits };
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('usage:getSummary', (_e, filter?: UsageQueryFilter) => this.getSummary(filter));
    ipcMain.handle('usage:clear', (_e, filter?: UsageQueryFilter) => {
      this.clear(filter);
      return true;
    });
    ipcMain.handle('usage:getCredits', () => this.getOpenRouterCredits());
  }
}

export const usageLedger = new UsageLedgerManager();
