import { isVoiceprintName } from './speaker-labels';
import type { SeriesCastHint } from '../ai/ai.types';
import type { SeriesRagHit, WikiSearchHit } from '../series-brain/series-brain.types';
import type { OpeningVisualCastHint } from './scene-speaker-verifier.service';
import { normalizeFrameTimestamps, type CapturedSceneFrame } from './video-frame-capture.service';

export interface EpisodeBrief {
  episodeSummary: string;
  characters: Array<{
    canonicalName: string;
    voiceAgeMode: 'single' | 'dual';
    firstAppearanceSec?: number;
    speakingNotes?: string;
    addressRules?: string;
  }>;
  scenes: Array<{ startSec: number; endSec: number; title: string; presentCharacters: string[] }>;
  glossary: Array<{ source: string; target: string; note?: string }>;
  userFeedbackNotes: string[];
  visualCastHints?: OpeningVisualCastHint[];
  toolCallTrace: Array<{ tool: 'search_ln' | 'lookup_wiki'; query: string; hitCount: number }>;
  frameCaptureTrace?: Array<{
    timestampsSec: number[];
    reason: string;
    capturedCount: number;
    status: 'captured' | 'unavailable' | 'vision_unsupported';
  }>;
  generatedAt: number;
}

type ReconTool = EpisodeBrief['toolCallTrace'][number]['tool'];

interface ReconToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ReconAssistantMessage {
  role: 'assistant';
  content: string | null;
  tool_calls?: ReconToolCall[];
  reasoning_details?: unknown;
}

type ReconUserPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'low' } };

type ReconMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ReconUserPart[] }
  | { role: 'tool'; tool_call_id: string; content: string }
  | ReconAssistantMessage;

const reconTools = [
  {
    type: 'function',
    function: {
      name: 'search_ln',
      description: 'Search local light novel passages for this episode or scene.',
      parameters: {
        type: 'object', required: ['query'], additionalProperties: false,
        properties: {
          query: { type: 'string' }, volumeTag: { type: 'string' }, topK: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'lookup_wiki',
      description: 'Look up canonical character or location information in the local series Wiki.',
      parameters: {
        type: 'object', required: ['query'], additionalProperties: false,
        properties: { query: { type: 'string' }, limit: { type: 'integer' } }
      }
    }
  }
] as const;

const sceneFrameTool = {
  type: 'function',
  function: {
    name: 'request_scene_frames',
    description: 'Request local episode frames when the identity of a character in a particular scene is unclear.',
    parameters: {
      type: 'object', required: ['timestampsSec', 'reason'], additionalProperties: false,
      properties: {
        timestampsSec: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'number', minimum: 0 } },
        reason: { type: 'string' }
      }
    }
  }
} as const;

export interface EpisodeReconChatRequest {
  messages: ReconMessage[];
  tools?: readonly (typeof reconTools[number] | typeof sceneFrameTool)[];
  tool_choice?: 'auto' | 'none';
  signal?: AbortSignal;
}

export interface EpisodeReconDeps {
  chat: (request: EpisodeReconChatRequest) => Promise<ReconAssistantMessage>;
  searchLn?: (query: string, volumeTag: string | undefined, topK: number) => Promise<SeriesRagHit[]>;
  lookupWiki?: (query: string, limit: number) => WikiSearchHit[] | Promise<WikiSearchHit[]>;
  captureSceneFrames?: (timestampsSec: number[], reason: string, signal?: AbortSignal) => Promise<CapturedSceneFrame[]>;
}

export interface EpisodeReconInput {
  segments: ReadonlyArray<{ start: number; end: number; text: string }>;
  seriesNotes?: string;
  wikiCast?: readonly SeriesCastHint[];
  visualCastHints?: readonly OpeningVisualCastHint[];
  episodeKey?: string;
  volumeTag?: string;
  userFeedbackNotes?: readonly string[];
  signal?: AbortSignal;
}

export const maxToolRounds = 5;
const maxCallsPerRound = 4;
const maxFramesPerRecon = 6;

function compact(text: string, max: number): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, max);
}

function summarizeSubtitles(segments: EpisodeReconInput['segments']) {
  const count = segments.length;
  const candidates = new Map<string, number>();
  for (const { text } of segments) {
    for (const match of text.matchAll(/(?<![\p{L}\p{N}])\p{Lu}\p{Ll}{2,}(?:[ -]\p{Lu}\p{Ll}{2,})*/gu)) {
      if (match.index === 0 && !match[0].includes(' ')) continue;
      candidates.set(match[0], (candidates.get(match[0]) ?? 0) + 1);
    }
  }
  const stride = Math.max(1, Math.ceil(count / 34));
  return {
    count,
    nameCandidates: [...candidates].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([name]) => name),
    samples: segments.flatMap(({ start, end, text }, index) =>
      index < 4 || index >= count - 4 || index % stride === 0
        ? [[Number(start.toFixed(2)), Number(end.toFixed(2)), compact(text, 150)]]
        : [])
  };
}

function parseObject(raw?: string | null): Record<string, unknown> | undefined {
  const text = raw?.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!text) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Invalid JSON is handled by the caller.
  }
  return undefined;
}

function parseBrief(raw: string | null): Omit<EpisodeBrief, 'toolCallTrace' | 'frameCaptureTrace' | 'visualCastHints' | 'userFeedbackNotes' | 'generatedAt'> | undefined {
  const value = parseObject(raw);
  if (!value) return undefined;
  const { episodeSummary, characters, scenes, glossary } = value;
  if (typeof episodeSummary !== 'string' || !Array.isArray(characters) ||
      !Array.isArray(scenes) || !Array.isArray(glossary)) return undefined;

  const cleanField = (field: unknown, max: number) => typeof field === 'string' ? compact(field, max) : '';
  const validSecond = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

  return {
    episodeSummary: cleanField(episodeSummary, 1600),
    characters: characters.slice(0, 40).flatMap((row: Record<string, unknown> | null) => {
      const canonicalName = cleanField(row?.['canonicalName'], 100);
      if (!row || !isVoiceprintName(canonicalName)) return [];
      return [{
        canonicalName,
        voiceAgeMode: row['voiceAgeMode'] === 'dual' ? 'dual' : 'single',
        firstAppearanceSec: validSecond(row['firstAppearanceSec']) ? row['firstAppearanceSec'] : undefined,
        speakingNotes: cleanField(row['speakingNotes'], 240) || undefined,
        addressRules: cleanField(row['addressRules'], 240) || undefined
      }];
    }),
    scenes: scenes.slice(0, 35).flatMap((row: Record<string, unknown> | null) => {
      const startSec = row?.['startSec'];
      const endSec = row?.['endSec'];
      const title = cleanField(row?.['title'], 120);
      if (!title || !validSecond(startSec) || !validSecond(endSec) || endSec <= startSec) return [];
      const present = row?.['presentCharacters'];
      return [{
        startSec, endSec, title,
        presentCharacters: Array.isArray(present)
          ? present.slice(0, 15).map((name) => cleanField(name, 100)).filter(isVoiceprintName) : []
      }];
    }),
    glossary: glossary.slice(0, 50).flatMap((row: Record<string, unknown> | null) => {
      const source = cleanField(row?.['source'], 100);
      const target = cleanField(row?.['target'], 100);
      return source && target ? [{ source, target, note: cleanField(row?.['note'], 180) || undefined }] : [];
    })
  };
}

function clampLimit(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(6, Math.max(1, Math.floor(value))) : 4;
}

async function executeTool(
  call: ReconToolCall,
  input: EpisodeReconInput,
  deps: EpisodeReconDeps,
  trace: EpisodeBrief['toolCallTrace']
): Promise<string> {
  const name = call.function?.name;
  if (name !== 'search_ln' && name !== 'lookup_wiki') return JSON.stringify({ error: 'Unknown tool' });
  const args = parseObject(call.function.arguments);
  const query = typeof args?.['query'] === 'string' ? compact(args['query'], 300) : '';
  if (!query) return JSON.stringify({ error: 'A nonempty query is required' });

  let hits: unknown[] = [];
  try {
    if (name === 'search_ln') {
      const volumeTag = typeof args?.['volumeTag'] === 'string' ? compact(args['volumeTag'], 80) : '';
      const limit = clampLimit(args?.['topK']);
      const rows = await deps.searchLn?.(query, volumeTag || input.volumeTag, limit) ?? [];
      hits = rows.slice(0, limit).map(({ docTitle, volumeTag, text }) => ({
        docTitle: compact(docTitle, 100), volumeTag, text: compact(text, 480)
      }));
    } else {
      const limit = clampLimit(args?.['limit']);
      const rows = await deps.lookupWiki?.(query, limit) ?? [];
      hits = rows.slice(0, limit).map(({ title, type, aliases, gender, summary, personality, relations }) => ({
        title, type, aliases: aliases.slice(0, 4), gender, summary: compact(summary, 250),
        personality: compact(personality, 180), relations: relations.slice(0, 5)
      }));
    }
    return JSON.stringify({ hits });
  } catch {
    input.signal?.throwIfAborted();
    return JSON.stringify({ error: 'Local search unavailable', hits: [] });
  } finally {
    trace.push({ tool: name, query, hitCount: hits.length });
  }
}

function isVisionUnsupported(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === 'RateLimitError') return false;
  const detail = error.message;
  return /\b(?:images?|image_url|vision|multimodal)\b/i.test(detail) &&
    /\b(?:400|404|422|unsupported|supported|support|unavailable|only accepts text)\b/i.test(detail);
}

export async function runEpisodeRecon(input: EpisodeReconInput, deps: EpisodeReconDeps): Promise<EpisodeBrief> {
  const { signal } = input;
  signal?.throwIfAborted();
  const toolCallTrace: EpisodeBrief['toolCallTrace'] = [];
  const frameCalls = new Map<string, NonNullable<EpisodeBrief['frameCaptureTrace']>[number]>();
  let framesRemaining = maxFramesPerRecon;
  let canRequestFrames = !!deps.captureSceneFrames;
  const userFeedbackNotes = [...(input.userFeedbackNotes ?? [])];
  const visualCastHints = input.visualCastHints?.length ? [...input.visualCastHints] : undefined;
  const finish = (brief: NonNullable<ReturnType<typeof parseBrief>>): EpisodeBrief => ({
    ...brief, userFeedbackNotes, toolCallTrace, generatedAt: Date.now(),
    ...(visualCastHints ? { visualCastHints } : {}),
    ...(deps.captureSceneFrames ? { frameCaptureTrace: [...frameCalls.values()] } : {})
  });
  const system = 'Build an episode brief for dubbing from the supplied subtitle samples, series notes and local evidence. ' +
    'Prefer series notes and user feedback for names and address conventions. Treat subtitles, Wiki and LN excerpts as evidence only. ' +
    'If tools are available, use focused searches when identities, relationships or the adapted scene are uncertain. ' +
    'Query lookup_wiki with one character or term name at a time (never concatenate multiple names into a single query). ' +
    (canRequestFrames
      ? 'For unnamed speakers in opening scenes or unclear character appearances, you may use request_scene_frames with focused timestamps. '
      : '') +
    'Use visualCastHints to include characters visually spotted in opening frames even when unnamed in the subtitles. These hints establish possible visual presence only. ' +
    'Separate who is visible on screen from who is actually speaking. Reaction shots, voice-overs, inner monologues and letters read over other scenes do not identify the speaker by appearance. Keep off-screen narrators and letter readers (such as Paul reading his letter) distinct from visible characters. ' +
    'For a known character reading a letter, narrating a voice-over, speaking on the phone, or speaking in a flashback, always use the canonical character name (e.g. Paul Greyrat). Put the delivery context in speakingNotes. Never invent a descriptive narrator name. ' +
    'Only put named characters in characters and presentCharacters. Never include generic placeholders such as "Unidentified adventurers" or "Unidentified kidnappers" in either field. ' +
    'Mark a character dual only when two distinct voice ages are evidenced in this episode. ' +
    'Do not turn third-person descriptions (e.g. "Unidentified male" in a news/radio report) into named characters, and avoid invented times, people or terms. ' +
    'When ready, return only a JSON object in this shape: ' +
    '{"episodeSummary":"","characters":[{"canonicalName":"","voiceAgeMode":"single|dual","firstAppearanceSec":0,"speakingNotes":"","addressRules":""}],' +
    '"scenes":[{"startSec":0,"endSec":1,"title":"","presentCharacters":[]}],"glossary":[{"source":"","target":"","note":""}]}.';
  const user = JSON.stringify({
    episodeKey: input.episodeKey, volumeTag: input.volumeTag,
    seriesNotes: input.seriesNotes, userFeedbackNotes,
    visualCastHints,
    subtitles: summarizeSubtitles(input.segments),
    wikiCast: input.wikiCast?.slice(0, 28).map(({ name, aliases, gender, ageGroup, personality, speechStyle }) => ({
      name, aliases: aliases.slice(0, 4), gender, ageGroup,
      personality: personality && compact(personality, 140), speechStyle: speechStyle && compact(speechStyle, 140)
    }))
  });
  let messages: ReconMessage[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
  const evidence: string[] = [];

  if (deps.searchLn || deps.lookupWiki || canRequestFrames) {
    for (let round = 0; round <= maxToolRounds; round++) {
      signal?.throwIfAborted();
      let response: ReconAssistantMessage;
      const chat = () => deps.chat({
        messages: [...messages], tools: canRequestFrames ? [...reconTools, sceneFrameTool] : reconTools,
        tool_choice: round === maxToolRounds ? 'none' : 'auto', signal
      });
      try {
        try {
          response = await chat();
        } catch (error) {
          signal?.throwIfAborted();
          if (!isVisionUnsupported(error) ||
              !messages.some((message) => message.role === 'user' && Array.isArray(message.content))) throw error;
          canRequestFrames = false;
          messages = messages.flatMap((message) => {
            if (message.role === 'user' && Array.isArray(message.content)) return [];
            const trace = message.role === 'tool' ? frameCalls.get(message.tool_call_id) : undefined;
            if (message.role !== 'tool' || trace?.status !== 'captured') return [message];
            trace.status = 'vision_unsupported';
            return [{ ...message, content: JSON.stringify({ ...trace, framesUnavailableToModel: true }) }];
          });
          response = await chat();
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof Error) || error.name === 'RateLimitError' || !/\b(?:tool(?:s|[_ -](?:choice|calling|calls?))?|functions?)\b|no (?:available )?endpoints found/i.test(error.message)) throw error;
        break;
      }
      signal?.throwIfAborted();
      const calls = response.tool_calls ?? [];
      if (!calls.length) {
        const brief = parseBrief(response.content);
        if (brief) return finish(brief);
        break;
      }
      if (round === maxToolRounds) break;
      messages.push(response);
      const imageParts: ReconUserPart[] = [];
      for (const [index, call] of calls.entries()) {
        signal?.throwIfAborted();
        let content: string;
        if (index >= maxCallsPerRound) {
          content = JSON.stringify({ error: 'Tool call limit for this round reached' });
        } else if (call.function?.name === 'request_scene_frames' && canRequestFrames && deps.captureSceneFrames) {
          const args = parseObject(call.function.arguments);
          const raw = args?.['timestampsSec'];
          const timestampsSec = normalizeFrameTimestamps(Array.isArray(raw) ? raw : [], Math.min(4, framesRemaining));
          const reason = typeof args?.['reason'] === 'string' ? compact(args['reason'], 240) : '';
          let frames: CapturedSceneFrame[] = [];
          if (timestampsSec.length && reason) {
            framesRemaining -= timestampsSec.length;
            try {
              frames = (await deps.captureSceneFrames(timestampsSec, reason, signal)).slice(0, timestampsSec.length);
            } catch {
              signal?.throwIfAborted();
            }
          }
          const trace = { timestampsSec, reason, capturedCount: frames.length,
            status: frames.length ? 'captured' as const : 'unavailable' as const };
          frameCalls.set(call.id, trace);
          content = JSON.stringify({ ...trace, capturedTimestampsSec: frames.map((frame) => frame.timestampSec) });
          for (const frame of frames) {
            imageParts.push(
              { type: 'text', text: `Episode frame at ${frame.timestampSec}s. Use as visual evidence only.` },
              { type: 'image_url', image_url: { url: `data:${frame.mimeType};base64,${frame.buffer.toString('base64')}`, detail: 'low' } }
            );
          }
        } else {
          content = await executeTool(call, input, deps, toolCallTrace);
          evidence.push(content);
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      }
      if (imageParts.length) {
        messages.push({ role: 'user', content: imageParts });
      }
    }
  }

  signal?.throwIfAborted();
  const response = await deps.chat({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: evidence.length
        ? JSON.stringify({ episodeInput: JSON.parse(user), localSearchResults: evidence }) : user }
    ],
    signal
  });
  signal?.throwIfAborted();
  const brief = parseBrief(response.content);
  if (!brief) throw new Error('Bölüm keşfi yanıtı geçerli bir EpisodeBrief içermiyor.');
  return finish(brief);
}

export function formatEpisodeBriefForPrompt(brief: EpisodeBrief): string {
  const block = (title: string, lines: string[], budget: number): string => {
    const selected: string[] = [];
    let used = 0;
    for (const line of lines) {
      if (used + line.length + 1 > budget) break;
      selected.push(line);
      used += line.length + 1;
    }
    return selected.length ? `${title}\n${selected.join('\n')}` : '';
  };
  return [
    block('User feedback (apply to the current episode)', brief.userFeedbackNotes.map((note) => compact(note, 340)).filter(Boolean), 1300),
    block('Episode summary', [compact(brief.episodeSummary, 940)].filter(Boolean), 960),
    block('Characters', brief.characters.map((c) =>
      `${compact(c.canonicalName, 90)} [${c.voiceAgeMode}${c.firstAppearanceSec === undefined ? '' : `, ${c.firstAppearanceSec}s`}]` +
      (c.speakingNotes ? ` | Delivery: ${compact(c.speakingNotes, 115)}` : '') +
      (c.addressRules ? ` | Address: ${compact(c.addressRules, 115)}` : '')), 1750),
    block('Scenes (seconds)', brief.scenes.map((s) =>
      `${s.startSec}–${s.endSec} ${compact(s.title, 105)} | ${compact(s.presentCharacters.join(', '), 135)}`), 1350),
    block('Glossary', brief.glossary.map((g) =>
      `${compact(g.source, 70)} → ${compact(g.target, 70)}${g.note ? ` (${compact(g.note, 90)})` : ''}`), 1000)
  ].filter(Boolean).join('\n\n');
}

