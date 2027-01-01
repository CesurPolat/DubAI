import { isKeepOriginalText, type SeriesCastHint } from '../ai/ai.types';
import type { SeriesRagHit, WikiSearchHit } from '../series-brain/series-brain.types';
import { isNonDialogueMetaLine, type NonDialogueMetaFields } from './non-dialogue-meta';
import { isVoiceprintName } from './speaker-labels';
import type { OpeningVisualCastHint } from './scene-speaker-verifier.service';
import { normalizeFrameTimestamps, type CapturedSceneFrame } from './video-frame-capture.service';

export interface EpisodeBlueprintSummary {
  episodeKey?: string;
  episodeTitle?: string;
  adaptationRaw?: string;
  episodeSummary?: string;
  episodeCharacters: string[];
}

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
  segments: ReadonlyArray<{ start: number; end: number; text: string } & NonDialogueMetaFields>;
  seriesNotes?: string;
  wikiCast?: readonly SeriesCastHint[];
  episodeBlueprint?: EpisodeBlueprintSummary;
  visualCastHints?: readonly OpeningVisualCastHint[];
  episodeKey?: string;
  volumeTag?: string;
  userFeedbackNotes?: readonly string[];
  signal?: AbortSignal;
}

export const maxToolRounds = 5;
const maxCallsPerRound = 4;
const maxFramesPerRecon = 6;
const MAX_RECON_SUBTITLE_LINES = 450;
const DIALOGUE_SNAP_WINDOW_SEC = 15;

function compact(text: string, max: number): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, max);
}

export function summarizeSubtitles(segments: EpisodeReconInput['segments']) {
  const count = segments.length;
  const candidates = new Map<string, number>();
  for (const { text } of segments) {
    for (const match of text.matchAll(/(?<![\p{L}\p{N}])\p{Lu}\p{Ll}{2,}(?:[ -]\p{Lu}\p{Ll}{2,})*/gu)) {
      if (match.index === 0 && !match[0].includes(' ')) continue;
      candidates.set(match[0], (candidates.get(match[0]) ?? 0) + 1);
    }
  }
  const indices = count <= MAX_RECON_SUBTITLE_LINES
    ? Array.from({ length: count }, (_, index) => index)
    : Array.from({ length: MAX_RECON_SUBTITLE_LINES }, (_, i) =>
      Math.round((i * (count - 1)) / (MAX_RECON_SUBTITLE_LINES - 1)));
  return {
    count,
    nameCandidates: [...candidates].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([name]) => name),
    samples: indices.map((index) => {
      const { start, text } = segments[index];
      return [index + 1, Number(start.toFixed(1)), compact(text, 120)];
    })
  };
}

interface DialogueLineRef {
  lineNumber: number;
  start: number;
  end: number;
  text: string;
}

function getDialogueRefs(segments: EpisodeReconInput['segments']): DialogueLineRef[] {
  const refs: DialogueLineRef[] = [];
  for (let index = 0; index < segments.length; index++) {
    const seg = segments[index];
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= seg.start) continue;
    const text = seg.text.trim();
    if (!text || isNonDialogueMetaLine(seg) || isKeepOriginalText(text)) continue;
    refs.push({ lineNumber: index + 1, start: seg.start, end: seg.end, text });
  }
  return refs;
}

export function snapTimestampToDialogue(
  rawTimestampSec: number,
  segments: EpisodeReconInput['segments'],
  snapWindowSec = DIALOGUE_SNAP_WINDOW_SEC
): { timestampSec: number; line?: DialogueLineRef; snapped: boolean } {
  const ts = Math.max(0, rawTimestampSec);
  const refs = getDialogueRefs(segments);
  if (!refs.length) return { timestampSec: Number(ts.toFixed(3)), snapped: false };

  const covering = refs.find(({ start, end }) => start <= ts && ts <= end);
  if (covering) {
    return { timestampSec: Number(ts.toFixed(3)), line: covering, snapped: false };
  }

  let nearest: DialogueLineRef | undefined;
  let nearestDist = Infinity;
  for (const ref of refs) {
    const dist = ts < ref.start ? ref.start - ts : ts - ref.end;
    if (dist <= snapWindowSec && dist < nearestDist) {
      nearest = ref;
      nearestDist = dist;
    }
  }
  if (!nearest) return { timestampSec: Number(ts.toFixed(3)), snapped: false };
  const midpoint = (Math.max(0, nearest.start) + nearest.end) / 2;
  return { timestampSec: Number(midpoint.toFixed(3)), line: nearest, snapped: true };
}

const DUAL_VOICE_CLAUSE =
  /(?:dual[\s-]?voice\w*|two\s+voices|child\s*\/?\s*adult|adult\s*\/?\s*child|child\s+(?:body|outer)\b[^.\n]{0,40}\badult\s+(?:inner|monologue|voice)|çift\s*ses\p{L}*|cift\s*ses\p{L}*|iki\s+farklı\s+ses|çocuk\s*(?:\/|\+|ve)\s*yetişkin\s*ses|çocuk\s+beden\w*[^.\n]{0,40}yetişkin\s+(?:iç\s*ses|monolog|ses)|yetişkin\s+(?:iç\s*ses|monolog)[^.\n]{0,40}çocuk\s+beden)/iu;
const DUAL_VOICE_NEGATED =
  /\b(?:not|never|no)\s+(?:a\s+)?dual[\s-]?voice\b|\bsingle[\s-]?voice\s+only\b|\btek\s*ses\p{L}*\b|\bçift\s*ses\s+(?:yok|değil)/iu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractDualVoiceCharacterNames(
  seriesNotes?: string,
  candidateNames: readonly string[] = []
): Set<string> {
  const result = new Set<string>();
  const notes = seriesNotes?.trim();
  if (!notes) return result;

  const uniqueCandidates = [...new Set(candidateNames.map((n) => n.trim()).filter(Boolean))];
  const firstNameCounts = new Map<string, number>();
  for (const name of uniqueCandidates) {
    const first = name.split(/\s+/)[0]?.toLowerCase();
    if (first && first.length >= 4) {
      firstNameCounts.set(first, (firstNameCounts.get(first) ?? 0) + 1);
    }
  }

  const containsName = (text: string, name: string): boolean => {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'iu');
    return pattern.test(text);
  };

  for (const rawLine of notes.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || DUAL_VOICE_NEGATED.test(line) || !DUAL_VOICE_CLAUSE.test(line)) continue;
    for (const candidate of uniqueCandidates) {
      const first = candidate.split(/\s+/)[0];
      const firstUnique = Boolean(first && first.length >= 4 && firstNameCounts.get(first.toLowerCase()) === 1);
      if (containsName(line, candidate) || (firstUnique && containsName(line, first!))) {
        result.add(candidate.toLowerCase());
      }
    }
  }

  // Also detect explicit "Child <Name>" + "Adult <Name>" pairs documented in seriesNotes.
  const childNames = new Set<string>();
  const adultNames = new Set<string>();
  for (const match of notes.matchAll(/\b([Cc]hild|[Aa]dult)\s+([\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+)?)/gu)) {
    const target = match[1].toLowerCase() === 'child' ? childNames : adultNames;
    target.add(match[2].trim().toLowerCase());
  }
  for (const name of childNames) {
    if (!adultNames.has(name)) continue;
    result.add(name);
    for (const candidate of uniqueCandidates) {
      const lower = candidate.toLowerCase();
      if (lower === name || lower.split(/\s+/)[0] === name) result.add(lower);
    }
  }
  return result;
}

export function applyDualVoiceHints(
  brief: EpisodeBrief,
  seriesNotes?: string,
  extraCandidateNames: readonly string[] = []
): EpisodeBrief {
  if (!seriesNotes?.trim() || !brief.characters.length) return brief;
  const dualNames = extractDualVoiceCharacterNames(seriesNotes, [
    ...brief.characters.map((c) => c.canonicalName),
    ...extraCandidateNames
  ]);
  if (!dualNames.size) return brief;

  let changed = false;
  const characters = brief.characters.map((character) => {
    if (character.voiceAgeMode === 'dual') return character;
    const lower = character.canonicalName.trim().toLowerCase();
    const first = lower.split(/\s+/)[0] ?? '';
    if (dualNames.has(lower) || (first.length >= 4 && dualNames.has(first))) {
      changed = true;
      return { ...character, voiceAgeMode: 'dual' as const };
    }
    return character;
  });
  return changed ? { ...brief, characters } : brief;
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
  const finish = (brief: NonNullable<ReturnType<typeof parseBrief>>): EpisodeBrief => {
    const baseBrief: EpisodeBrief = {
      ...brief, userFeedbackNotes, toolCallTrace, generatedAt: Date.now(),
      ...(visualCastHints ? { visualCastHints } : {}),
      ...(deps.captureSceneFrames ? { frameCaptureTrace: [...frameCalls.values()] } : {})
    };
    return applyDualVoiceHints(baseBrief, input.seriesNotes, [
      ...(input.wikiCast?.map((c) => c.name) ?? []),
      ...(input.episodeBlueprint?.episodeCharacters ?? [])
    ]);
  };
  const system = 'Build an episode brief for dubbing from the supplied subtitles, series notes and local evidence. ' +
    'Prefer series notes and user feedback for names and address conventions. Treat subtitles, Wiki and LN excerpts as evidence only. ' +
    'If tools are available, use focused searches when identities, relationships or the adapted scene are uncertain. ' +
    'Query lookup_wiki with one character or term name at a time (never concatenate multiple names into a single query). ' +
    'When episodeBlueprint is provided (from the Wiki #Characters list and episode summary), treat it as high-trust cast guidance for speaking characters and the adapted LN span, while still verifying scene time ranges against the full subtitles. ' +
    (canRequestFrames
      ? 'For unnamed speakers in opening scenes or unclear character appearances, you may use request_scene_frames with focused timestamps. '
      : '') +
    'Use visualCastHints to include characters visually spotted in opening frames even when unnamed in the subtitles. These hints establish possible visual presence only. ' +
    'Separate who is visible on screen from who is actually speaking. Reaction shots, voice-overs, inner monologues and letters read over other scenes do not identify the speaker by appearance. Keep off-screen narrators and letter readers (such as Paul reading his letter) distinct from visible characters. ' +
    'For a known character reading a letter, narrating a voice-over, speaking on the phone, or speaking in a flashback, always use the canonical character name (e.g. Paul Greyrat). Put the delivery context in speakingNotes. Never invent a descriptive narrator name. ' +
    'EXPLICIT RULE (mentioned vs. present): Characters who are only MENTIONED in letters, missing-person lists, dialogue, or off-hand references (e.g. "Zenith, Lilia, and Aisha are missing", "You wanna see Jalil and Vizquel?") MUST NOT be listed in a scene\'s presentCharacters unless they physically appear or speak in THAT specific scene. ' +
    'Only put named characters in characters and presentCharacters. Never include generic placeholders such as "Unidentified adventurers" or "Unidentified kidnappers" in either field. ' +
    'Mark a character voiceAgeMode: "dual" whenever seriesNotes explicitly documents a dual-voice character (e.g. child body + adult inner voice, such as Rudeus) OR when two distinct voice ages are evidenced in this episode — never flatten a documented dual-voice protagonist to "single" just because subtitle lines alone look ambiguous. ' +
    'Do not turn third-person descriptions (e.g. "Unidentified male" in a news/radio report) into named characters, and avoid invented times, people or terms. ' +
    'When ready, return only a JSON object in this shape: ' +
    '{"episodeSummary":"","characters":[{"canonicalName":"","voiceAgeMode":"single|dual","firstAppearanceSec":0,"speakingNotes":"","addressRules":""}],' +
    '"scenes":[{"startSec":0,"endSec":1,"title":"","presentCharacters":[]}],"glossary":[{"source":"","target":"","note":""}]}.';
  const user = JSON.stringify({
    episodeKey: input.episodeKey, volumeTag: input.volumeTag,
    seriesNotes: input.seriesNotes, userFeedbackNotes,
    episodeBlueprint: input.episodeBlueprint,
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
          const raw = Array.isArray(args?.['timestampsSec']) ? args['timestampsSec'] : [];
          const snappedByTimestamp = new Map<number, DialogueLineRef>();
          const snappedTimestamps: number[] = [];
          for (const value of raw) {
            if (typeof value !== 'number' || !Number.isFinite(value)) continue;
            const snapped = snapTimestampToDialogue(value, input.segments);
            snappedTimestamps.push(snapped.timestampSec);
            if (snapped.line && !snappedByTimestamp.has(snapped.timestampSec)) {
              snappedByTimestamp.set(snapped.timestampSec, snapped.line);
            }
          }
          const timestampsSec = normalizeFrameTimestamps(snappedTimestamps, Math.min(4, framesRemaining));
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
            const matchedLine = snappedByTimestamp.get(Number(Math.max(0, frame.timestampSec).toFixed(3)))
              ?? snapTimestampToDialogue(frame.timestampSec, input.segments, 2).line;
            const snippet = matchedLine
              ? ` (#${matchedLine.lineNumber}: "${compact(matchedLine.text, 90)}")`
              : '';
            imageParts.push(
              { type: 'text', text: `Episode frame at ${frame.timestampSec.toFixed(1)}s${snippet}. Use as visual evidence only.` },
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

