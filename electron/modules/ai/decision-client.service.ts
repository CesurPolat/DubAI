import { DEFAULT_OPENROUTER_DECISION_MODEL } from '../../../shared/studio-presets';
import { ConfigService } from '../../services/config.service';
import { llmTraceService } from '../../services/llm-trace.service';
import { estimateLlmCostUsd, usageLedger, type UsageOperation, type UsageUnitLabel } from '../../services/usage-ledger.service';
import { RateLimitError } from './ai.types';
import { parseRetryAfterMs, validateAsciiKey } from './llm-client.service';

export { DEFAULT_OPENROUTER_DECISION_MODEL } from '../../../shared/studio-presets';

const OPENROUTER_API = 'https://openrouter.ai/api/v1';
const DEFAULT_TIMEOUT_MS = 25_000;

type ImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp';
type ImageDetail = 'low' | 'high';
type AudioFormat = 'wav' | 'mp3' | 'ogg' | 'webm' | 'm4a' | 'flac';

interface DecisionImagePart {
  type: 'image_url';
  image_url: { url: string; detail?: ImageDetail };
}

interface DecisionAudioPart {
  type: 'input_audio';
  input_audio: { data: string; format: AudioFormat };
}

export type DecisionStatePart = string | DecisionImagePart | DecisionAudioPart;

export interface DecisionNoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}

export interface DecisionChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string | null>;
}

export interface DecisionScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: readonly string[];
}

export type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export type DecisionAnswer =
  | { type: 'noul'; noul: number; confidence?: number }
  | { type: 'choice'; choice: string; probabilities?: Record<string, number>; confidence?: number }
  | { type: 'score'; score: number; probabilities?: Record<string, number>; legend?: Record<string, string>; confidence?: number }
  | { type: 'refusal' };

export interface DecisionUsage {
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
  input_tokens_details?: { cached_tokens?: number };
}

export interface DecisionRequest {
  model: string;
  state: string | readonly DecisionStatePart[];
  questions: Record<string, DecisionQuestion>;
}

export interface DecisionResponse {
  id?: string;
  model: string;
  provider?: string;
  truncated?: boolean;
  answers: Record<string, DecisionAnswer>;
  usage?: DecisionUsage;
}

export interface DecisionCallOptions extends Omit<DecisionRequest, 'model'> {
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  usageOp?: UsageOperation;
  units?: number;
  unitLabel?: UsageUnitLabel;
  projectId?: string;
  projectName?: string;
  segmentIds?: readonly string[];
}

export function buildImageStatePart(
  data: Buffer,
  mimeType: ImageMimeType = 'image/jpeg',
  detail?: ImageDetail
): DecisionImagePart {
  return {
    type: 'image_url',
    image_url: { url: `data:${mimeType};base64,${data.toString('base64')}`, ...(detail && { detail }) }
  };
}

export function buildAudioStatePart(data: Buffer, format: 'wav' | 'mp3'): DecisionAudioPart {
  return { type: 'input_audio', input_audio: { data: data.toString('base64'), format } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function answerFor(answers: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(answers) || !Object.hasOwn(answers, key)) return undefined;
  const answer = answers[key];
  return isRecord(answer) ? answer : undefined;
}

function readProbabilityMap(value: unknown): Record<string, number> | undefined {
  return isRecord(value) && Object.values(value).every(isProbability)
    ? value as Record<string, number>
    : undefined;
}

export function readNoulAnswer(answers: unknown, key: string): { probability: number; confidence?: number } | null {
  const answer = answerFor(answers, key);
  if (answer?.['type'] !== 'noul') return null;
  const { noul, confidence } = answer;
  if (!isProbability(noul)) return null;
  return { probability: noul, ...(isProbability(confidence) && { confidence }) };
}

export function readChoiceAnswer(
  answers: unknown, key: string, allowedKeys?: readonly string[] | ReadonlySet<string>
): { choice: string; probabilities?: Record<string, number>; confidence?: number } | null {
  const answer = answerFor(answers, key);
  if (answer?.['type'] !== 'choice') return null;
  const { choice, confidence } = answer;
  if (typeof choice !== 'string' || !choice.trim()) return null;
  if (allowedKeys && !Array.from(allowedKeys).includes(choice)) return null;
  const probabilities = readProbabilityMap(answer['probabilities']);
  return { choice, ...(probabilities && { probabilities }), ...(isProbability(confidence) && { confidence }) };
}

export function readScoreAnswer(
  answers: unknown, key: string, maxLevel = Infinity
): { score: number; probabilities?: Record<string, number>; confidence?: number } | null {
  const answer = answerFor(answers, key);
  if (answer?.['type'] !== 'score') return null;
  const { score, confidence } = answer;
  // OpenRouter returns the expected rubric score, which may be fractional.
  if (typeof score !== 'number' || !Number.isFinite(score) || !(score >= 0 && score <= maxLevel)) return null;
  const probabilities = readProbabilityMap(answer['probabilities']);
  return { score, ...(probabilities && { probabilities }), ...(isProbability(confidence) && { confidence }) };
}

function validateRequest({ state, questions }: DecisionCallOptions): void {
  if (!isRecord(questions) || !Object.keys(questions).length) {
    throw new Error('OpenRouter Decisions requires at least one question.');
  }
  for (const [key, question] of Object.entries(questions)) {
    if (!isRecord(question) || typeof question.instructions !== 'string') {
      throw new Error(`Invalid OpenRouter Decisions question ${key}: instructions must be text.`);
    }
    const { criteria } = question;
    const valid =
      (question.type === 'noul' && (criteria === undefined ||
        (isRecord(criteria) && Object.keys(criteria).length === 2 &&
         typeof criteria.true === 'string' && typeof criteria.false === 'string'))) ||
      (question.type === 'choice' && isRecord(criteria) && Object.keys(criteria).length <= 255 &&
        Object.values(criteria).every((value) => value === null || typeof value === 'string')) ||
      (question.type === 'score' && Array.isArray(criteria) && criteria.every((level) => typeof level === 'string'));
    if (!valid) throw new Error(`Invalid OpenRouter Decisions question ${key}: unsupported type or criteria.`);
  }
  if (typeof state === 'string') return;
  if (!Array.isArray(state)) throw new Error('OpenRouter Decisions state must be text or an array of text and media.');
  for (const part of state as readonly unknown[]) {
    if (typeof part === 'string') continue;
    if (isRecord(part) && part['type'] === 'image_url' && isRecord(part['image_url'])) {
      const { url, detail } = part['image_url'];
      if (typeof url === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]/.test(url) &&
          (detail === undefined || detail === 'low' || detail === 'high')) continue;
    }
    if (isRecord(part) && part['type'] === 'input_audio' && isRecord(part['input_audio'])) {
      const { data, format } = part['input_audio'];
      if (typeof data === 'string' && data && !data.startsWith('data:') && typeof format === 'string' &&
          ['wav', 'mp3', 'ogg', 'webm', 'm4a', 'flac'].includes(format)) continue;
    }
    throw new Error('OpenRouter Decisions requires plain strings for text state items and inline image_url or input_audio for media.');
  }
}

function summarizeState(part: DecisionStatePart): string {
  if (typeof part === 'string') return part;
  if (part.type === 'image_url') {
    const url = part.image_url.url;
    return `[image_url: ${(Buffer.byteLength(url.slice(url.indexOf(',') + 1), 'base64') / 1024).toFixed(1)} KB]`;
  }
  const { data, format } = part.input_audio;
  return `[input_audio: ${format} ${(Buffer.byteLength(data, 'base64') / 1024).toFixed(1)} KB]`;
}

function apiErrorMessage(body: string): string {
  try {
    const payload: unknown = JSON.parse(body);
    const error = isRecord(payload) ? payload['error'] : undefined;
    const message = isRecord(error) ? error['message'] : undefined;
    if (typeof message === 'string' && message.trim()) return message.slice(0, 2000);
  } catch {
    // Non-JSON error responses may still contain a useful message.
  }
  return body.trim().slice(0, 2000);
}

export async function requestOpenRouterDecision(options: DecisionCallOptions): Promise<DecisionResponse> {
  validateRequest(options);
  const apiKey = validateAsciiKey(ConfigService.get('openRouterToken'), 'OpenRouter API anahtarı', 'sk-or-...');
  const model = options.model?.trim() || ConfigService.getStudioSettings().dubbing.openRouterDecisionModel
    || DEFAULT_OPENROUTER_DECISION_MODEL;
  const { state, questions } = options;
  const request: DecisionRequest = { model, state, questions };
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const startedAt = Date.now();
  const response = await fetch(`${OPENROUTER_API}/decisions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://dubai.local',
      'X-Title': 'DubAI Studio'
    },
    body: JSON.stringify(request),
    signal
  });
  if (!response.ok) {
    const body = await response.text();
    const detail = apiErrorMessage(body) || response.statusText;
    const error = `OpenRouter Decisions (${model}) HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
    if (response.status === 429) throw new RateLimitError(error, parseRetryAfterMs(response, body));
    throw new Error(error);
  }

  const result = await response.json() as DecisionResponse;
  const latencyMs = Date.now() - startedAt;
  const promptTokens = result.usage?.input_tokens ?? 0;
  const completionTokens = result.usage?.output_tokens ?? 0;
  const reportedCost = result.usage?.cost;
  const { costUsd, isEstimated } = typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost >= 0
    ? { costUsd: reportedCost, isEstimated: false }
    : estimateLlmCostUsd(model, promptTokens, completionTokens);
  try {
    usageLedger.record({
      area: 'dubbing', op: options.usageOp ?? 'decision', provider: 'openrouter', model,
      projectId: options.projectId, projectName: options.projectName,
      promptTokens, completionTokens, costUsd, isEstimated,
      units: options.units ?? 1, unitLabel: options.unitLabel ?? 'istek'
    });
  } catch (error) {
    console.warn('[Decisions] Failed to record usage:', error);
  }

  try {
    llmTraceService.record({
      stage: 'decision', provider: 'openrouter', model,
      projectId: options.projectId ?? '_global', projectName: options.projectName,
      segmentIds: [...(options.segmentIds ?? [])], batchSize: options.units ?? 1,
      userPayload: JSON.stringify({ state: typeof state === 'string' ? state : state.map(summarizeState), questions }),
      rawResponse: JSON.stringify(result),
      promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costUsd, latencyMs
    });
  } catch (error) {
    console.warn('[Decisions] Failed to record trace:', error);
  }
  return result;
}

interface OpenRouterDecisionCatalogEntry {
  id: string;
  name?: unknown;
  architecture?: { input_modalities?: unknown };
  pricing?: { prompt?: unknown };
}

export async function fetchOpenRouterDecisionCatalog(
  apiKey?: string, signal?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<OpenRouterDecisionCatalogEntry[]> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(`${OPENROUTER_API}/models?output_modalities=decisions`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (response.ok) {
      const payload: unknown = await response.json();
      if (isRecord(payload) && Array.isArray(payload['data'])) {
        return payload['data'].flatMap((model: unknown) => {
          if (!isRecord(model) || typeof model['id'] !== 'string' || !model['id'].trim()) return [];
          return [{ ...model, id: model['id'] }];
        });
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  return [];
}

export async function fetchOpenRouterDecisionModels(apiKey?: string, signal?: AbortSignal): Promise<string[]> {
  const catalog = await fetchOpenRouterDecisionCatalog(apiKey, signal);
  return catalog.length ? [...new Set(catalog.map(({ id }) => id))] : [DEFAULT_OPENROUTER_DECISION_MODEL];
}
