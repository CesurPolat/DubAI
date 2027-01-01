import { open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { SceneFrameVerificationMode } from '../../../shared/studio-presets';
import { FEMALE_VOICE_SET, MALE_VOICE_SET } from '../../services/voice-catalog';
import { isKeepOriginalText, type CombinedBatchItem, type CombinedLineResult, type SeriesCastHint } from '../ai/ai.types';
import {
  buildAudioStatePart, buildImageStatePart, DEFAULT_OPENROUTER_DECISION_MODEL,
  readChoiceAnswer, readNoulAnswer, requestOpenRouterDecision, type DecisionCallOptions, type DecisionResponse, type DecisionStatePart
} from '../ai/decision-client.service';
import type { EpisodeBrief } from './episode-recon.service';
import { UNKNOWN_SPEAKER } from './speaker-labels';
import { isNonDialogueMetaLine, type NonDialogueMetaFields } from './non-dialogue-meta';
import { extractSegmentPcmMap, pcm16leToWavBuffer } from './prosody-emotion.service';
import { captureSceneFramesForAnalysis, normalizeFrameTimestamps } from './video-frame-capture.service';

export interface FrameVerificationRecord {
  segmentId: string;
  timestampsSec: number[];
  previousSpeaker: string;
  verifiedSpeaker: string;
  changed: boolean;
  isOffscreenOrNarration?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
  reason: string;
  status: 'verified' | 'uncertain';
}

export type SceneVerificationCast = SeriesCastHint & { refImagePath?: string };
export interface OpeningVisualCastHint {
  timestampSec: number;
  characterName: string;
  confidence: number;
}

type SceneSegment = CombinedBatchItem & { speaker?: string };
type Identity = (name: string) => string;

const MAX_LINES = 12;
const MAX_GROUP_CANDIDATE_LINES = 48;
const MAX_GROUPS = 12;
const MAX_LINES_PER_GROUP = 5;
const MAX_GROUP_GAP_SEC = 3.5;
const MAX_INTERVENING_GAP_SEC = 0.5;
const HEDGED_REASON = /\b(?:maybe|possibly|probably|likely|uncertain|unclear|guess|ambiguous|muhtemelen|belki|olabilir|belirsiz|sanırım|tahmin\w*)\b/iu;
const NARRATION_REASON = /\b(?:letter|narrat\w*|off[- ]?screen|voice[- ]?over|inner (?:voice|monologue)|internal monologue|mektup\w*|mektub\w*|anlatıcı\p{L}*|dış ses|dışarıdan ses|iç ses|iç monolog)(?!\p{L})/iu;
const APOLOGY = /\b(?:sorry|apologi[sz]\w*|forgive|gomen\w*|özür|kusura bakma|affet\w*)\b/iu;
const MAX_REFERENCE_BYTES = 350_000;
const MAX_OPENING_FRAMES = 5;
const OPENING_WINDOW_SEC = 120;
const MAX_OPENING_REFERENCE_IMAGES = 8;
const MAX_FALLBACK_LINES = 3;

export function sceneSpeakerIdentity(name: string, canonicalName: Identity): { name: string; base: string; age?: 'Child' | 'Adult' } {
  const clean = name.trim().replace(/\s+/g, ' ');
  const prefix = /^(child|adult)\s+(.+)$/i.exec(clean);
  const suffix = prefix ? null : /^(.+?)\s*\(\s*(child|adult|çocuk|cocuk|yetişkin|yetiskin)\s*\)$/i.exec(clean);
  const ageHint = prefix?.[1] ?? suffix?.[2];
  const age = ageHint ? (/^(?:child|[çc]ocuk)$/i.test(ageHint) ? 'Child' : 'Adult') : undefined;
  const base = canonicalName((prefix?.[2] ?? suffix?.[1] ?? clean).trim()).trim();
  return { base, age, name: age ? `${age} ${base}` : base };
}

function identitiesConflict(a: string, b: string, canonicalName: Identity): boolean {
  const left = sceneSpeakerIdentity(a, canonicalName);
  const right = sceneSpeakerIdentity(b, canonicalName);
  return left.base.toLowerCase() !== right.base.toLowerCase() || Boolean(left.age && right.age && left.age !== right.age);
}

function voiceGender(voice: string): 'female' | 'male' | undefined {
  const id = voice.trim().toLowerCase();
  return FEMALE_VOICE_SET.has(id) ? 'female' : MALE_VOICE_SET.has(id) ? 'male' : undefined;
}

export function acousticConflict(
  line: Pick<CombinedLineResult, 'speaker' | 'voice'>, segment: Pick<SceneSegment, 'pitchHz' | 'audioGenderHint'>
): boolean {
  const pitch = segment.pitchHz ?? 0;
  const gender = voiceGender(line.voice);
  const child = /^child\b/i.test(line.speaker);
  return (gender === 'female' && (segment.audioGenderHint === 'male' || (pitch > 0 && pitch <= 140))) ||
    (gender === 'male' && !child && (segment.audioGenderHint === 'female' || pitch >= 210));
}

function acousticAgreement(line: CombinedLineResult, segment: SceneSegment): boolean {
  const gender = voiceGender(line.voice);
  const pitch = segment.pitchHz ?? 0;
  return !!gender && !acousticConflict(line, segment) &&
    (segment.audioGenderHint === gender || (gender === 'male' ? pitch > 0 && pitch <= 150 : pitch >= 200));
}

function activeScene(brief: EpisodeBrief, at: number) {
  return brief.scenes.find(({ startSec, endSec }) => startSec <= at && at <= endSec);
}

interface SelectionOptions {
  mode: SceneFrameVerificationMode;
  lines: readonly CombinedLineResult[];
  segments: readonly SceneSegment[];
  episodeBrief: EpisodeBrief;
  canonicalName: Identity;
  sourceFilePath?: string;
  feedbackNotes?: readonly string[];
  subtitleIds?: readonly string[];
  clusterSpeakers?: ReadonlyMap<string, string>;
  maxLines?: number;
}

function rankUncertainLines(options: SelectionOptions) {
  const { mode, sourceFilePath, lines, segments, episodeBrief, canonicalName, clusterSpeakers } = options;
  if (!sourceFilePath || (mode !== 'decision-hybrid' && mode !== 'on-demand')) return [];
  const subtitleIds = options.subtitleIds ?? segments.map(({ id }) => id);
  const feedbackIds = new Set<string>();
  for (const note of options.feedbackNotes ?? []) {
    for (const match of note.matchAll(/\[subtitle ID:\s*([^\]]+)\]/gi)) feedbackIds.add(match[1].trim());
    for (const match of note.matchAll(/#\s*(\d+)(?:\s*[-–—]\s*#?\s*(\d+))?|\b(?:satır|satir|replik|line|segment)\s+(\d+)|(\d+)\.?\s+(?=satır|satir|replik)/giu)) {
      const start = Number(match[1] ?? match[3] ?? match[4]);
      const end = Math.min(subtitleIds.length, Number(match[2] ?? start));
      for (let ordinal = Math.max(1, start); ordinal <= end; ordinal++) feedbackIds.add(subtitleIds[ordinal - 1]);
    }
  }
  const linesById = new Map(lines.map((line) => [line.id, line]));
  const firstStart = segments.find((segment) => !isNonDialogueMetaLine(segment))?.start ?? 0;
  const entries = segments.map((segment) => {
    const line = linesById.get(segment.id);
    if (!line || isNonDialogueMetaLine(segment) || isNonDialogueMetaLine(line)) return undefined;
    const unknown = !line.speaker.trim() || UNKNOWN_SPEAKER.test(line.speaker.trim());
    const weak = !line.speakerReason.trim() || HEDGED_REASON.test(line.speakerReason);
    const pitchConflict = acousticConflict(line, segment);
    const voiceprintConflict = !!segment.matchedSpeaker && identitiesConflict(line.speaker, segment.matchedSpeaker, canonicalName);
    const clusterSpeaker = segment.clusterId ? clusterSpeakers?.get(segment.clusterId) : undefined;
    const clusterConflict = !!clusterSpeaker && identitiesConflict(line.speaker, clusterSpeaker, canonicalName);
    const scene = activeScene(episodeBrief, segment.start);
    const sceneConflict = !!scene?.presentCharacters.length && !scene.presentCharacters.some((speaker) =>
      !identitiesConflict(line.speaker, speaker, canonicalName));
    const openingOrTransition = segment.start <= firstStart + 65 ||
      episodeBrief.scenes.some(({ startSec }) => Math.abs(segment.start - startSec) <= 5);
    const narration = NARRATION_REASON.test(line.speakerReason);
    const supportedNarrator = narration && !pitchConflict && !voiceprintConflict &&
      (acousticAgreement(line, segment) || !!segment.matchedSpeaker);
    return { line, segment, unknown, weak, pitchConflict, voiceprintConflict, clusterConflict, sceneConflict,
      openingOrTransition, narration, supportedNarrator };
  });

  const ranked = entries.flatMap((entry, index) => {
    if (!entry) return [];
    const { line, segment, unknown, weak, pitchConflict, voiceprintConflict, clusterConflict, sceneConflict,
      openingOrTransition, narration, supportedNarrator } = entry;
    if (feedbackIds.has(segment.id)) return [{ segment, score: 100, index }];
    const neighbors = [entries[index - 1], entries[index + 1]].filter((neighbor) => neighbor &&
      Math.max(neighbor.segment.start, segment.start) - Math.min(neighbor.segment.end, segment.end) <= 1.5);
    if (supportedNarrator && neighbors.some((neighbor) => neighbor?.supportedNarrator &&
        !identitiesConflict(line.speaker, neighbor.line.speaker, canonicalName))) return [];

    const shortExchange = segment.end - segment.start <= 4 && neighbors.some((neighbor) =>
      neighbor && neighbor.segment.end - neighbor.segment.start <= 4 &&
      (APOLOGY.test(segment.text) || (segment.clusterId && segment.clusterId === neighbor.segment.clusterId)) &&
      (pitchConflict || voiceprintConflict || clusterConflict ||
        (!identitiesConflict(line.speaker, neighbor.line.speaker, canonicalName) &&
          (neighbor.pitchConflict || neighbor.voiceprintConflict || neighbor.clusterConflict))));
    const sceneUncertainty = openingOrTransition && (unknown || weak || (sceneConflict && !narration));
    const highUncertainty = voiceprintConflict || pitchConflict ||
      (unknown && openingOrTransition) || (clusterConflict && (weak || shortExchange || sceneUncertainty));
    if (mode === 'on-demand' && !highUncertainty) return [];
    const score = (voiceprintConflict ? 9 : 0) + (pitchConflict ? 8 : 0) + (clusterConflict ? 6 : 0) +
      (sceneUncertainty ? 4 : 0) + (shortExchange ? 4 : 0) + (unknown && sceneUncertainty ? 2 : 0);
    return score ? [{ segment, score, index }] : [];
  });
  return ranked.sort((a, b) => b.score - a.score || a.index - b.index);
}

export function selectUncertainLinesForFrameVerification(options: SelectionOptions): SceneSegment[] {
  const limit = Math.max(0, Math.min(MAX_LINES, options.maxLines ?? MAX_LINES));
  return rankUncertainLines(options).slice(0, limit).map(({ segment }) => segment);
}

interface VerificationTarget {
  line: CombinedLineResult;
  segment: SceneSegment;
}

function compatibleTargets(a: VerificationTarget, b: VerificationTarget, canonicalName: Identity): boolean {
  if (NARRATION_REASON.test(a.line.speakerReason) !== NARRATION_REASON.test(b.line.speakerReason)) return false;
  const left = a.segment;
  const right = b.segment;
  if (left.clusterId && right.clusterId) return left.clusterId === right.clusterId;
  if ([a.line.speaker, b.line.speaker].some((name) => !name.trim() || UNKNOWN_SPEAKER.test(name.trim()))) return false;
  const leftGender = left.audioGenderHint;
  const rightGender = right.audioGenderHint;
  const genderConflict = leftGender && rightGender && leftGender !== 'uncertain' && rightGender !== 'uncertain' && leftGender !== rightGender;
  return !genderConflict && !identitiesConflict(a.line.speaker, b.line.speaker, canonicalName);
}

function groupLinesForFrameVerification(options: SelectionOptions, scores: ReadonlyMap<string, number>) {
  const { lines, segments, episodeBrief, canonicalName } = options;
  const linesById = new Map(lines.map((line) => [line.id, line]));
  const timeline = segments.map((segment) => ({
    segment, line: linesById.get(segment.id), scene: activeScene(episodeBrief, segment.start)
  }));
  const groups: { targets: VerificationTarget[]; score: number; index: number }[] = [];
  let previousIndex = -1;
  for (const [index, { segment, line, scene }] of timeline.entries()) {
    const score = scores.get(segment.id);
    if (score === undefined || !line) continue;
    const target = { line, segment };
    const group = groups.at(-1);
    const previous = timeline[previousIndex];
    const gap = segment.start - (previous?.segment.end ?? -Infinity);
    if (group && group.targets.length < MAX_LINES_PER_GROUP && gap <= MAX_GROUP_GAP_SEC && previous.scene === scene &&
        group.targets.every((member) => compatibleTargets(member, target, canonicalName)) &&
        timeline.slice(previousIndex + 1, index).every((entry) => {
          if (!entry.line || entry.scene !== scene || isNonDialogueMetaLine(entry.segment) || isNonDialogueMetaLine(entry.line)) return false;
          if (!compatibleTargets({ segment: entry.segment, line: entry.line }, target, canonicalName)) return false;
          const sameSpeaker = !identitiesConflict(entry.line.speaker, line.speaker, canonicalName) &&
            !identitiesConflict(entry.line.speaker, group.targets.at(-1)!.line.speaker, canonicalName);
          return sameSpeaker || (Math.abs(gap) <= MAX_INTERVENING_GAP_SEC && !!segment.clusterId &&
            segment.clusterId === previous.segment.clusterId && segment.clusterId === entry.segment.clusterId);
        })) {
      group.targets.push(target);
      group.score = Math.max(group.score, score);
    } else {
      groups.push({ targets: [target], score, index });
    }
    previousIndex = index;
  }
  return groups;
}

export function selectUncertainGroupsForFrameVerification(options: Omit<SelectionOptions, 'maxLines'>) {
  const timelineOptions = { ...options, segments: [...options.segments].sort((a, b) => a.start - b.start),
    subtitleIds: options.subtitleIds ?? options.segments.map(({ id }) => id) };
  const scores = new Map(rankUncertainLines(timelineOptions).slice(0, MAX_GROUP_CANDIDATE_LINES)
    .map(({ segment, score }) => [segment.id, score]));
  if (!scores.size) return [];
  const groups = groupLinesForFrameVerification(timelineOptions, scores);
  return groups.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, MAX_GROUPS).map(({ targets }) => {
    let audioSegment = targets[0].segment;
    for (const { segment } of targets) {
      if (segment.end - segment.start > audioSegment.end - audioSegment.start) audioSegment = segment;
    }
    return {
      segments: targets.map(({ segment }) => segment), audioSegment,
      fallbackSegmentIds: targets.map(({ segment }) => segment.id)
        .sort((a, b) => scores.get(b)! - scores.get(a)! || Number(b === audioSegment.id) - Number(a === audioSegment.id))
        .slice(0, MAX_FALLBACK_LINES)
    };
  });
}

export async function extractSceneVerificationAudio(
  segments: readonly SceneSegment[], sourceFilePath: string, vocalPath?: string, signal?: AbortSignal
): Promise<Map<string, Buffer>> {
  const clipped = segments.map(({ id, start, end }) => ({ id, start, end: Math.min(end, start + 12) }));
  const clips = new Map<string, Buffer>();
  for (const audioPath of new Set([vocalPath, sourceFilePath])) {
    signal?.throwIfAborted();
    if (!audioPath || !(await stat(audioPath).catch(() => undefined))?.isFile()) continue;
    const remaining = clipped.filter(({ id }) => !clips.has(id));
    if (!remaining.length) break;
    try {
      for (const [id, pcm] of await extractSegmentPcmMap(audioPath, remaining, signal)) {
        if (pcm.length > 1) clips.set(id, pcm16leToWavBuffer(pcm));
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  signal?.throwIfAborted();
  return clips;
}

export interface SceneSpeakerVerifierDeps {
  captureFrames?: typeof captureSceneFramesForAnalysis;
  requestDecision?: typeof requestOpenRouterDecision;
  extractAudio?: typeof extractSceneVerificationAudio;
}

interface OpeningVisualCastOptions {
  mode: SceneFrameVerificationMode;
  sourceFilePath?: string;
  segments: ReadonlyArray<{ start: number; end: number; text: string } & NonDialogueMetaFields>;
  wikiCast: readonly SceneVerificationCast[];
  lookupCharacter?: (name: string) => { appearance?: string; refImagePath?: string } | undefined;
  decisionModel?: string;
  projectId?: string;
  projectName?: string;
  signal?: AbortSignal;
}

export function openingTimestamps(segments: OpeningVisualCastOptions['segments']): number[] {
  const dialogue = segments.filter((segment) =>
    Number.isFinite(segment.start) && Number.isFinite(segment.end) &&
    segment.start >= 0 && segment.end > segment.start &&
    segment.text.trim() && !isNonDialogueMetaLine(segment) && !isKeepOriginalText(segment.text)
  );
  const openingDialogue = dialogue.filter((segment) => segment.start < OPENING_WINDOW_SEC);
  const useOpening = openingDialogue.length >= 3;
  const pool = useOpening ? openingDialogue : dialogue;
  const windowCap = useOpening ? OPENING_WINDOW_SEC : Infinity;
  const midpoints = normalizeFrameTimestamps(
    pool.map(({ start, end }) => (start + Math.min(end, windowCap)) / 2).sort((a, b) => a - b),
    segments.length
  );
  if (midpoints.length <= MAX_OPENING_FRAMES) return midpoints;

  const first = midpoints[0];
  const span = midpoints.at(-1)! - first;
  // Reserve a second sample near the start, where unnamed characters may appear in quick succession.
  return normalizeFrameTimestamps([0, 0.07, 0.35, 0.65, 1].map((fraction) => {
    const desired = first + span * fraction;
    return midpoints.reduce((closest, time) => Math.abs(time - desired) < Math.abs(closest - desired) ? time : closest);
  }), MAX_OPENING_FRAMES);
}

export async function detectOpeningVisualCast(
  options: OpeningVisualCastOptions, deps: SceneSpeakerVerifierDeps = {}
): Promise<OpeningVisualCastHint[]> {
  const { mode, sourceFilePath, segments, wikiCast, signal } = options;
  signal?.throwIfAborted();
  if (mode === 'off' || !sourceFilePath || !wikiCast.length) return [];
  try {
    if (!(await stat(sourceFilePath)).isFile()) return [];
    const timestampsSec = openingTimestamps(segments);
    if (!timestampsSec.length) return [];
    signal?.throwIfAborted();
    const frames = (await (deps.captureFrames ?? captureSceneFramesForAnalysis)({
      videoPath: sourceFilePath, timestampsSec, maxWidth: 640, signal
    })).slice(0, MAX_OPENING_FRAMES);
    signal?.throwIfAborted();
    if (!frames.length) return [];

    const cast = wikiCast.filter(({ name }) => name.trim() && !UNKNOWN_SPEAKER.test(name.trim()));
    if (!cast.length) return [];
    const references: DecisionStatePart[] = [];
    const referencePaths = new Set<string>();
    const criteria = new Map<string, string>();
    for (const character of cast) {
      signal?.throwIfAborted();
      let appearance: string | undefined;
      try {
        const details = options.lookupCharacter?.(character.name);
        appearance = details?.appearance;
        const path = character.refImagePath ?? details?.refImagePath;
        if (path && referencePaths.size < MAX_OPENING_REFERENCE_IMAGES && !referencePaths.has(path)) {
          const image = await readReferenceImage(path);
          if (image) {
            references.push(`Character reference image for ${character.name}:`, image);
            referencePaths.add(path);
          }
        }
      } catch {
        // A missing reference still leaves the cast metadata and episode frames.
      }
      criteria.set(character.name, [
        character.gender, character.ageGroup, `Aliases: ${character.aliases.slice(0, 5).join(', ')}`,
        appearance?.slice(0, 180), character.personality?.slice(0, 140)
      ].filter(Boolean).join(' | '));
    }
    const framesByQuestion = frames.map((frame, index) => ({ ...frame, key: `frame_${index}_character` }));
    const state: DecisionStatePart[] = [JSON.stringify({
      task: 'Identify the prominent visible character in each opening frame using the Wiki cast and reference images.',
      frames: framesByQuestion.map(({ key, timestampSec }) => ({ key, timestampSec }))
    })];
    const choices = Object.fromEntries([...criteria, ['unknown', 'There is no reliably identifiable character in this frame.']]);
    const questions = Object.fromEntries(framesByQuestion.map(({ key, timestampSec, buffer, mimeType }) => {
      state.push(`${key}: episode frame at ${timestampSec}s`, buildImageStatePart(buffer, mimeType, 'low'));
      return [key, { type: 'choice' as const, criteria: choices,
        instructions: `Identify the most prominent recognizable character visible in the episode frame labeled ${key}. Choose unknown if uncertain. Ignore who may be speaking.` }];
    }));
    signal?.throwIfAborted();
    const response = await (deps.requestDecision ?? requestOpenRouterDecision)({
      model: options.decisionModel, state: [...state, ...references], questions, signal,
      projectId: options.projectId, projectName: options.projectName
    });
    signal?.throwIfAborted();
    if (response.truncated) return [];

    const hints = new Map<string, OpeningVisualCastHint>();
    for (const { key, timestampSec } of framesByQuestion) {
      const answer = readChoiceAnswer(response.answers, key, Object.keys(choices));
      if (!answer || answer.choice === 'unknown' || answer.confidence === undefined || answer.confidence < 0.55) continue;
      const { choice: characterName, confidence } = answer;
      const prior = hints.get(characterName);
      hints.set(characterName, { characterName, timestampSec: Math.min(timestampSec, prior?.timestampSec ?? timestampSec),
        confidence: Math.max(confidence, prior?.confidence ?? 0) });
    }
    return [...hints.values()].sort((a, b) => a.timestampSec - b.timestampSec);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

interface VerificationContext {
  episodeBrief: EpisodeBrief;
  wikiCast: readonly SceneVerificationCast[];
  canonicalName: Identity;
  sourceFilePath: string;
  knownLines: readonly CombinedLineResult[];
  neighbors: readonly SceneSegment[];
  getAudio?: (segment: SceneSegment) => Promise<Buffer | undefined>;
  getReferenceImagePath?: (name: string) => string | undefined;
  signal?: AbortSignal;
  decisionModel?: string;
  projectId?: string;
  projectName?: string;
}

interface VerificationOptions extends VerificationTarget, VerificationContext {}

function buildCandidates(options: VerificationOptions, targets: readonly VerificationTarget[]) {
  const { segment, episodeBrief, wikiCast, canonicalName, knownLines, neighbors } = options;
  const identity = (name: string) => sceneSpeakerIdentity(name, canonicalName);
  const key = (name: string) => identity(name).base.toLowerCase();
  const cast = new Map(wikiCast.map((character) => [key(character.name), character]));
  const scene = activeScene(episodeBrief, segment.start);
  const visible = new Set(scene?.presentCharacters.map(key));
  const characterNotes = new Map(episodeBrief.characters.map((character) => [key(character.canonicalName), character]));
  const context = [...targets.map(({ segment }) => segment.text), ...neighbors.map(({ text }) => text)].join(' ').toLowerCase();
  const rankedWiki = wikiCast.map((character) => ({ character, score:
    (visible.has(key(character.name)) ? 8 : 0) +
    (characterNotes.has(key(character.name)) ? 3 : 0) +
    (segment.audioGenderHint === character.gender ? 2 : 0) +
    ([character.name, ...character.aliases].some((name) => name.length > 2 && context.includes(name.toLowerCase())) ? 6 : 0)
  })).sort((a, b) => b.score - a.score).map(({ character }) => character.name);
  const candidates = new Map<string, { name: string; base: string; age?: 'Child' | 'Adult'; cast?: SceneVerificationCast; criteria: string }>();
  const add = (label: string) => {
    const { name, base, age } = identity(label);
    if (!name || UNKNOWN_SPEAKER.test(name) || isNonDialogueMetaLine({ speaker: name })) return;
    const entry = cast.get(key(name));
    const notes = characterNotes.get(key(name));
    const criteria = [
      age ?? entry?.ageGroup, entry?.gender, entry?.aliases.length ? `Aliases: ${entry.aliases.slice(0, 5).join(', ')}` : '',
      entry?.personality, entry?.speechStyle, notes?.speakingNotes
    ].filter(Boolean).join(' | ').slice(0, 420);
    if (!candidates.has(name.toLowerCase())) candidates.set(name.toLowerCase(), { name, base, age, cast: entry, criteria: criteria || name });
  };
  for (const target of targets) {
    add(target.line.speaker);
    if (target.segment.matchedSpeaker) add(target.segment.matchedSpeaker);
  }
  for (const name of scene?.presentCharacters ?? []) add(name);
  for (const { canonicalName: name, voiceAgeMode } of episodeBrief.characters) {
    add(name);
    if (voiceAgeMode === 'dual' && !identity(name).age) {
      add(`Child ${name}`);
      add(`Adult ${name}`);
    }
  }
  for (const name of rankedWiki) add(name);
  for (const { speaker } of knownLines) {
    if (identity(speaker).age && candidates.has(key(speaker))) add(speaker);
  }
  const referenceNames = [...new Set([...targets.map(({ line }) => line.speaker), ...(scene?.presentCharacters ?? []), ...rankedWiki]
    .map((name) => identity(name).base).filter((name) => name && !UNKNOWN_SPEAKER.test(name)))];
  return { candidates: [...candidates.values()].slice(0, 240), scene,
    referenceCandidates: referenceNames.map((name) => ({ name, path: cast.get(key(name))?.refImagePath })) };
}

async function readReferenceImage(path: string): Promise<ReturnType<typeof buildImageStatePart> | undefined> {
  const ext = extname(path).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp'
    : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : undefined;
  if (!mime) return undefined;
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size || info.size > MAX_REFERENCE_BYTES) return undefined;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === info.size ? buildImageStatePart(buffer.subarray(0, bytesRead), mime, 'low') : undefined;
  } finally {
    await handle.close();
  }
}

function canonicalVoice(
  options: VerificationOptions, selected: ReturnType<typeof buildCandidates>['candidates'][number]
): string {
  const { line, knownLines, canonicalName } = options;
  const preferred = selected.cast?.preferredVoice?.trim();
  if (preferred) return preferred;
  const expectedGender = selected.cast?.gender;
  const votes = new Map<string, number>();
  for (const known of knownLines) {
    const identity = sceneSpeakerIdentity(known.speaker, canonicalName);
    const voice = known.voice.trim();
    if (!voice || identity.base.toLowerCase() !== selected.base.toLowerCase() ||
        (identity.age && selected.age && identity.age !== selected.age)) continue;
    const gender = voiceGender(voice);
    if (selected.age !== 'Child' && gender && expectedGender && expectedGender !== 'unknown' && gender !== expectedGender) continue;
    votes.set(voice, (votes.get(voice) ?? 0) + (identity.age === selected.age ? 2 : 1));
  }
  const existing = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
  return existing ?? (expectedGender === 'female' ? 'nova' : expectedGender === 'male' ? 'echo' : line.voice);
}

function lineTimestamps({ start, end }: SceneSegment): number[] {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= Math.max(0, start)) return [];
  const safeStart = Math.max(0, start);
  const mid = safeStart + (end - safeStart) / 2;
  return normalizeFrameTimestamps(end - safeStart < 0.8 ? [mid] : [safeStart + 0.1, mid, end - 0.1], 3);
}

function groupTimestamps(targets: readonly VerificationTarget[]): number[] {
  if (targets.some(({ segment }) => !lineTimestamps(segment).length)) return [];
  const first = targets[0].segment;
  const middle = targets[Math.floor(targets.length / 2)].segment;
  const last = targets[targets.length - 1].segment;
  const midpoint = ({ start, end }: SceneSegment) => (Math.max(0, start) + end) / 2;
  return normalizeFrameTimestamps([
    Math.min(Math.max(0, first.start) + 0.1, midpoint(first)), midpoint(middle),
    Math.max(last.end - 0.1, midpoint(last))
  ], 3).sort((a, b) => a - b);
}

function rejectsAudioInput(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const match = /\bHTTP (400|415)\b:?\s*([\s\S]*)/i.exec(error.message);
  if (!match) return false;
  const [, status, detail] = match;
  return status === '415' || /unsupported media type/i.test(detail) || (
    /\b(?:input[\s_-]+)?audio\b/i.test(detail) &&
    /\b(?:unsupported|no support|not (?:currently )?(?:support\w*|accept\w*|allow\w*|available)|cannot|can't|only\b[^.\n]{0,60}\b(?:support\w*|accept\w*|allow\w*)|capabilit\w*|modalit\w*)\b/i.test(detail)
  );
}

export async function verifyLineSpeakerWithDecision2(
  options: VerificationOptions, deps: SceneSpeakerVerifierDeps = {}
): Promise<{ line: CombinedLineResult; record: FrameVerificationRecord }> {
  const [result] = await verifyTargetsWithDecision2(options, [options], deps);
  return result;
}

interface GroupVerificationOptions extends VerificationContext {
  targets: readonly VerificationTarget[];
  audioSegmentId: string;
  fallbackSegmentIds?: readonly string[];
}

export async function verifyGroupSpeakerWithDecision2(options: GroupVerificationOptions, deps: SceneSpeakerVerifierDeps = {}) {
  const { targets, audioSegmentId, ...context } = options;
  if (!targets.length) return [];
  const anchor = { ...context, ...targets[0] };
  if (targets.length === 1) return [await verifyLineSpeakerWithDecision2(anchor, deps)];
  return verifyTargetsWithDecision2(anchor, targets, deps, { audioSegmentId, fallbackSegmentIds: options.fallbackSegmentIds });
}

function buildTargetState({ line, segment }: VerificationTarget, isGroup = false) {
  return {
    id: line.id, text: segment.text, startSec: segment.start, endSec: segment.end,
    ...(!isGroup && { currentSpeaker: line.speaker, currentReason: line.speakerReason.slice(0, 400) }),
    originalAudioHints: { pitchHz: segment.pitchHz, gender: segment.audioGenderHint, voiceprint: segment.matchedSpeaker }
  };
}

async function verifyTargetsWithDecision2(
  options: VerificationOptions, targets: readonly VerificationTarget[], deps: SceneSpeakerVerifierDeps,
  group?: Pick<GroupVerificationOptions, 'audioSegmentId' | 'fallbackSegmentIds'>
) {
  const { segment, episodeBrief, neighbors, sourceFilePath, canonicalName, signal } = options;
  const isGroup = !!group;
  const audioSegment = targets.find(({ segment }) => segment.id === group?.audioSegmentId)?.segment ?? segment;
  const evidence: Pick<FrameVerificationRecord, 'timestampsSec' | 'isOffscreenOrNarration' | 'confidence' | 'probabilities'> = { timestampsSec: [] };
  const uncertain = (reason: string) => targets.map(({ line }): { line: CombinedLineResult; record: FrameVerificationRecord } => ({
    line, record: { ...evidence, segmentId: line.id, previousSpeaker: line.speaker, verifiedSpeaker: line.speaker,
      changed: false, reason, status: 'uncertain' }
  }));
  signal?.throwIfAborted();
  const timestampsSec = isGroup ? groupTimestamps(targets) : lineTimestamps(segment);
  if (!timestampsSec.length) return uncertain('Geçerli sahne zamanı bulunamadı.');
  try {
    const frames = (await (deps.captureFrames ?? captureSceneFramesForAnalysis)({
      videoPath: sourceFilePath, timestampsSec, maxWidth: 640, signal
    })).slice(0, 3);
    signal?.throwIfAborted();
    if (!frames.length) return uncertain('Sahne karesi alınamadı.');
    evidence.timestampsSec = frames.map(({ timestampSec }) => timestampSec);

    let audio: Buffer | undefined;
    try { audio = await options.getAudio?.(audioSegment); } catch { signal?.throwIfAborted(); }
    const { candidates, scene, referenceCandidates } = buildCandidates(options, targets);
    const { currentSpeaker, currentReason, originalAudioHints, ...targetLine } = buildTargetState(options);
    const state: DecisionStatePart[] = [JSON.stringify({
      ...(isGroup ? { targetLines: targets.map((target) => buildTargetState(target, true)) } : { targetLine, currentSpeaker, currentReason, originalAudioHints }),
      nearbyDialogue: neighbors.map(({ start, text, speaker }) => ({ start, text: text.slice(0, 180), ...(!isGroup && { speaker }) })),
      scene, episodeSummary: episodeBrief.episodeSummary.slice(0, 1000),
      userFeedback: episodeBrief.userFeedbackNotes.slice(0, 8).map((note) => note.slice(0, 260))
    })];
    const audioPart = audio?.length ? buildAudioStatePart(audio, 'wav') : undefined;
    for (const frame of frames) {
      state.push(`Episode frame at ${frame.timestampSec}s:`, buildImageStatePart(frame.buffer, frame.mimeType, 'low'));
    }
    const referencePaths = new Set<string>();
    for (const candidate of referenceCandidates.slice(0, 16)) {
      signal?.throwIfAborted();
      if (referencePaths.size >= 4) break;
      try {
        const path = candidate.path ?? options.getReferenceImagePath?.(candidate.name);
        if (!path || referencePaths.has(path)) continue;
        const image = await readReferenceImage(path);
        if (!image) continue;
        state.push(`Character reference image for ${candidate.name}:`, image);
        referencePaths.add(path);
      } catch {
        // References are supplemental evidence.
      }
    }

    const criteria = Object.fromEntries(candidates.map(({ name, criteria }) => [name, criteria]));
    criteria['unknown'] = 'The actual speaker cannot be identified from the evidence.';
    const requestDecision = deps.requestDecision ?? requestOpenRouterDecision;
    const request: DecisionCallOptions = {
      model: options.decisionModel?.trim() || DEFAULT_OPENROUTER_DECISION_MODEL, state, signal,
      projectId: options.projectId, projectName: options.projectName, segmentIds: targets.map(({ line }) => line.id),
      questions: {
        is_offscreen_or_narration: { type: 'noul',
          instructions: `Is ${isGroup ? 'any target line' : 'the target line'} off-screen, voice-over, inner monologue, letter reading, or a reaction shot where the visible person is not necessarily speaking?` },
        visible_matches_speaker: { type: 'noul',
          instructions: `Is the primary person shown speaking in the episode frames the speaker of ${isGroup ? 'all target lines' : 'the target line'}?` },
        speaker: { type: 'choice', criteria,
          instructions: `Identify who actually speaks ${isGroup ? 'all target lines' : 'the target line'}. Weigh the dialogue context, acoustic hints, episode frames and original audio when provided. ` +
            'A visible person is not necessarily the speaker. Never replace a narrator or letter reader because another character is shown. ' +
            'For a child or adult voice of the same character, choose the corresponding age variant when supported. Choose unknown when the evidence is insufficient.' },
        ...(isGroup && { all_lines_same_speaker: { type: 'noul' as const,
          instructions: 'Are all target lines spoken by the same speaker? Judge continuity strictly from dialogue flow, original audio when available, and episode frames. Ignore prior speaker labels, character guesses and voiceprint labels. A reaction shot alone does not establish a speaker change.' } })
      }
    };
    let usedAudio = Boolean(audioPart);
    let response: DecisionResponse;
    try {
      response = await requestDecision(audioPart
        ? { ...request, state: [state[0], isGroup ? `Original voice from target line ${audioSegment.id}:` : 'Original voice from the target line:',
          audioPart, ...state.slice(1)] }
        : request);
    } catch (error) {
      signal?.throwIfAborted();
      if (!usedAudio || !rejectsAudioInput(error)) throw error;
      usedAudio = false;
      response = await requestDecision(request);
    }
    signal?.throwIfAborted();
    const offscreen = readNoulAnswer(response.answers, 'is_offscreen_or_narration');
    const visible = readNoulAnswer(response.answers, 'visible_matches_speaker');
    const choice = readChoiceAnswer(response.answers, 'speaker', Object.keys(criteria));
    const probabilities = choice?.probabilities;
    const topProbability = choice && probabilities && Object.hasOwn(probabilities, choice.choice)
      ? probabilities[choice.choice] : undefined;
    const confidence = choice?.confidence ?? topProbability;
    evidence.isOffscreenOrNarration = offscreen?.probability;
    evidence.confidence = confidence;
    evidence.probabilities = probabilities;
    const selected = candidates.find(({ name }) => name === choice?.choice);
    const runnerUp = Math.max(0, ...Object.entries(probabilities ?? {}).filter(([name]) => name !== choice?.choice).map(([, value]) => value));
    if (response.truncated || !offscreen || !visible || !selected || topProbability === undefined ||
        confidence === undefined || confidence < 0.62 || Object.keys(probabilities ?? {}).length < 2 ||
        topProbability - runnerUp < 0.20 - Number.EPSILON) {
      return uncertain('Karar konuşmacıyı yeterli güvenle doğrulamadı.');
    }

    const sameSpeaker = (a: string, b: string) => !identitiesConflict(a, b, canonicalName);
    const checkedTargets = targets.map(({ line, segment }) => {
      const current = sceneSpeakerIdentity(line.speaker, canonicalName);
      const changed = current.base.toLowerCase() !== selected.base.toLowerCase() ||
        Boolean((isGroup || selected.age) && current.age !== selected.age);
      return { line, segment, changed };
    });
    const protectNarrator = ({ line, segment, changed }: typeof checkedTargets[number]) => {
      if (!changed || offscreen.probability < 0.65) return false;
      const matchesCurrentVoiceprint = !!segment.matchedSpeaker && sameSpeaker(line.speaker, segment.matchedSpeaker);
      const hasNarratorEvidence = NARRATION_REASON.test(line.speakerReason) || matchesCurrentVoiceprint || acousticAgreement(line, segment);
      if (!hasNarratorEvidence) return false;
      const supportsChosenVoice = usedAudio && audioSegment.id === segment.id &&
        segment.matchedSpeaker && sameSpeaker(selected.name, segment.matchedSpeaker);
      const supportsChosenContext = neighbors.some(({ speaker }) => speaker && sameSpeaker(selected.name, speaker));
      return confidence < 0.85 || !supportsChosenVoice || !supportsChosenContext || matchesCurrentVoiceprint;
    };
    if (checkedTargets.some(protectNarrator)) {
      return uncertain('Dış ses, iç monolog veya mektup olasılığı nedeniyle mevcut konuşmacı korundu.');
    }
    if (group) {
      const continuity = readNoulAnswer(response.answers, 'all_lines_same_speaker');
      if (!continuity || continuity.probability < 0.65) {
        const results = uncertain('Grup içinde konuşmacı değişimi olasılığı nedeniyle toplu güncelleme atlandı.');
        if (!continuity) return results;
        const rankedIds = group.fallbackSegmentIds ?? [audioSegment.id, ...targets.map(({ segment }) => segment.id)];
        for (const id of [...new Set(rankedIds)].slice(0, MAX_FALLBACK_LINES)) {
          signal?.throwIfAborted();
          const index = targets.findIndex(({ segment }) => segment.id === id);
          if (index < 0) continue;
          const neighbors = [...options.neighbors, ...targets.filter((_, i) => i !== index)
            .map(({ segment }) => segment)].sort((a, b) => a.start - b.start);
          results[index] = await verifyLineSpeakerWithDecision2({ ...options, ...targets[index], neighbors }, deps);
        }
        return results;
      }
    }
    const rationale = checkedTargets.some(({ changed }) => changed) ? `Sahne karesi doğrulaması: ${selected.name}.`
      : 'Sahne karesiyle konuşmacı doğrulandı.';
    const voice = isGroup || checkedTargets[0].changed ? canonicalVoice(options, selected) : undefined;
    return checkedTargets.map(({ line, changed }): { line: CombinedLineResult; record: FrameVerificationRecord } => {
      const verifiedSpeaker = isGroup || changed ? selected.name : line.speaker;
      return {
        line: voice === undefined ? line : { ...line, speaker: verifiedSpeaker, voice,
          speakerReason: [line.speakerReason.trim(), rationale].filter(Boolean).join(' ') },
        record: { ...evidence, segmentId: line.id, previousSpeaker: line.speaker, verifiedSpeaker, changed,
          reason: rationale, status: 'verified' }
      };
    });
  } catch {
    signal?.throwIfAborted();
    return uncertain('Sahne doğrulaması tamamlanamadı.');
  }
}
