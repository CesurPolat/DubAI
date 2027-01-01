import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { EnergyHint, SeriesCastHint } from '../ai/ai.types';
import { ConfigService, type StudioSettings, type VoiceprintScope } from '../../services/config.service';
import type { AnalyzedLineResult, CharacterProfile } from '../../services/gpt.service';
import type { LlmTraceRagInfo } from '../../services/llm-trace.service';
import type { EpisodeSharedContext } from '../../services/series-brain.service';
import { SPEAKER_EMBED_PY } from '../../services/speaker-embed-script';
import type {
  ClusterMatchInput,
  ClusterMatchResult,
  VoiceCatalogStatus
} from '../../services/voice-calibration.service';
import { FEMALE_VOICE_SET, MALE_VOICE_SET } from '../../services/voice-catalog';
import { FULL_WIKI_CHAPTER_CONFIDENCE } from '../series-brain/episode-context.service';
import { writeTextAtomically } from '../atomic-file';
import { resolveVoiceprintsPath, type DubbingContext } from './dubbing-context';
import { isNonDialogueMetaLine, type NonDialogueMetaFields } from './non-dialogue-meta';
import {
  findOverlappingSegmentGroups,
  type OverlapSeparationService,
  type SeparatedSegmentClip
} from './overlap-separation.service';
import { enrichSegmentsWithProsodyAndEmotion } from './prosody-emotion.service';
import type {
  AnalyzeCharactersRequest,
  VoiceVectorCluster,
  VoiceVectorMapResult,
  VoiceVectorPoint,
  VoiceVectorRequest
} from './dubbing.types';

import { isVoiceprintName } from './speaker-labels';

export { isNonDialogueMetaLine } from './non-dialogue-meta';
export { isVoiceprintName } from './speaker-labels';

export interface DiarizationDeps {
  overlapSeparation: OverlapSeparationService;
  findCachedUvrVocalPath: (projectId: string) => string | null;
}

type AcousticSegment = { id: string; start: number; end: number } & NonDialogueMetaFields;

// Speaker labels may themselves be the result of a previous mixed-voice match.
// Never let them exempt two simultaneous lines from the acoustic guard.
function mixedDialogueIds(segments: readonly AcousticSegment[]): Set<string> {
  const dialogue = segments.filter((s) => !isNonDialogueMetaLine(s))
    .map(({ id, start, end }) => ({ id, start, end }));
  return new Set(findOverlappingSegmentGroups(dialogue).flatMap((group) => group.segmentIds));
}

export function buildEmbeddingSegments(
  segments: readonly AcousticSegment[],
  clips?: ReadonlyMap<string, SeparatedSegmentClip>
) {
  const mixed = mixedDialogueIds(segments);
  // Exclude mixed audio before clustering, so it cannot affect centroids, votes or voiceprints.
  return segments.filter((s) => !isNonDialogueMetaLine(s) && (!mixed.has(s.id) || clips?.get(s.id)?.clipPath))
    .map(({ id, start, end }) => {
      const clip = clips?.get(id);
      return {
        id, start, end,
        ...(clip && { audioPath: clip.clipPath, audioStart: clip.start, audioEnd: clip.end })
      };
    });
}

function canCacheVoiceVectors(
  segments: VoiceVectorRequest['segments'],
  clips?: ReadonlyMap<string, SeparatedSegmentClip>
): boolean {
  return !clips || findOverlappingSegmentGroups(segments).every((group) =>
    group.segmentIds.every((id) => clips.has(id)));
}

interface Voiceprint {
  name: string;
  voice: string;
  gender: 'female' | 'male';
  embedding: number[];
  samples: number;
  pitchHz?: number;
}

export interface VoiceprintFilter {
  seriesId?: string;
  projectId?: string;
}

export interface VoiceprintKey extends VoiceprintFilter {
  speakerName: string;
  scope?: 'project' | 'series';
}

export interface VoiceprintEntry extends Voiceprint, VoiceprintFilter {
  scope: 'project' | 'series';
}

const MIN_CLUSTER_PURITY = 0.65;

type ClusterIdentity = { name: string; voice: string; gender: 'female' | 'male' };
type ClusterVote = { name: string; voice: string; count: number; voiceprintVotes: number };
type LineClusterMeta = NonDialogueMetaFields & {
  clusterId?: string | null;
  pitchHz?: number | null;
  voiceprintEligible?: boolean;
};

const AGE_SPEAKER_PREFIX = /^(child|adult)\s+(.+)$/i;
const AGE_SPEAKER_SUFFIX = /^(.+?)\s*\(\s*(child|adult|çocuk|cocuk|yetişkin|yetiskin)\s*\)$/i;

function parseAgeSpeaker(label: string): { age: 'child' | 'adult'; base: string } | undefined {
  const cleaned = label.trim().replace(/\s+/g, ' ');
  const prefix = AGE_SPEAKER_PREFIX.exec(cleaned);
  if (prefix) {
    return { age: prefix[1].toLowerCase() === 'child' ? 'child' : 'adult', base: prefix[2].trim() };
  }
  const suffix = AGE_SPEAKER_SUFFIX.exec(cleaned);
  if (suffix) {
    const rawAge = suffix[2].toLowerCase();
    const age = rawAge === 'child' || rawAge === 'çocuk' || rawAge === 'cocuk' ? 'child' : 'adult';
    return { age, base: suffix[1].trim() };
  }
  return undefined;
}

const AGE_SPEAKER = AGE_SPEAKER_PREFIX;

export function createCastNameResolver(
  cast: ReadonlyArray<{ name: string; aliases?: string[] }>
): (name: string) => string {
  const fullNames = new Map<string, string>();
  const shortNames = new Map<string, Set<string>>();

  for (const entry of cast) {
    const name = sanitizeWikiCastField(entry.name);
    if (!name || AGE_SPEAKER.test(name) || !isVoiceprintName(name)) continue;
    const key = name.toLowerCase();
    if (!fullNames.has(key)) fullNames.set(key, name);
    for (const value of [name.split(/\s+/)[0], ...(entry.aliases ?? [])]) {
      const alias = sanitizeWikiCastField(value)?.toLowerCase();
      if (!alias) continue;
      const candidates = shortNames.get(alias) ?? new Set<string>();
      candidates.add(key);
      shortNames.set(alias, candidates);
    }
  }

  return (name) => {
    const key = name.trim().replace(/\s+/g, ' ').toLowerCase();
    const candidates = shortNames.get(key);
    if (candidates?.size === 1 && !key.includes(' ')) {
      return fullNames.get(candidates.values().next().value!)!;
    }
    if (key.includes(' ') && fullNames.has(key)) return fullNames.get(key)!;
    if (candidates?.size === 1) return fullNames.get(candidates.values().next().value!)!;
    return name;
  };
}

type SpeakerHygieneMeta = NonDialogueMetaFields & {
  pitchHz?: number | null;
  matchedSpeaker?: string;
  matchedVoice?: string | null;
};

interface SpeakerAgeGroup {
  name: string;
  total: number;
  child: number;
  adult: number;
  childPitches: number[];
  adultPitches: number[];
  untaggedPitches: number[];
  labels: Map<string, string>;
}

interface SpeakerVoiceVote {
  voice: string;
  count: number;
  matched: number;
}

export function finalizeEpisodeSpeakers<T extends AnalyzedLineResult>(
  lines: readonly T[],
  cast: ReadonlyArray<{ name: string; aliases?: string[] }>,
  segments: ReadonlyMap<string, SpeakerHygieneMeta>,
  canonicalizeDualLabels = false
): T[] {
  const canonicalName = createCastNameResolver(cast);
  const groups = new Map<string, SpeakerAgeGroup>();
  const entries = lines.map((line) => {
    const meta = segments.get(line.id);
    if (isNonDialogueMetaLine(line) || (meta && isNonDialogueMetaLine(meta))) return { line };
    const label = line.speaker.trim().replace(/\s+/g, ' ');
    const parsedAge = parseAgeSpeaker(label);
    const age = parsedAge?.age;
    const base = canonicalName(parsedAge?.base ?? label);
    const key = base.toLowerCase();
    const group = groups.get(key) ?? {
      name: base, total: 0, child: 0, adult: 0, childPitches: [], adultPitches: [], untaggedPitches: [],
      labels: new Map<string, string>()
    };
    groups.set(key, group);
    group.total++;
    const pitch = meta?.pitchHz ?? 0;
    if (age === 'child') {
      group.child++;
      if (pitch > 0 && Number.isFinite(pitch)) group.childPitches.push(pitch);
    } else if (age === 'adult') {
      group.adult++;
      if (pitch > 0 && Number.isFinite(pitch)) group.adultPitches.push(pitch);
    } else if (pitch > 0 && Number.isFinite(pitch)) {
      group.untaggedPitches.push(pitch);
    }
    if (age && !group.labels.has(age)) {
      const prefix = age === 'child' ? 'Child' : 'Adult';
      group.labels.set(age, canonicalizeDualLabels ? `${prefix} ${base}` : label);
    }
    return { line, meta, age, group };
  });

  const collapsed = new Set<SpeakerAgeGroup>();
  const groupPitchMedians = new Map<SpeakerAgeGroup, { child?: number; adult?: number }>();
  for (const group of groups.values()) {
    const smaller = Math.min(group.child, group.adult);
    const sparse = smaller === 0 || (smaller <= 3 && smaller / group.total < 0.1);
    const childPitch = median(group.child ? group.childPitches : group.untaggedPitches);
    const adultPitch = median(group.adult ? group.adultPitches : group.untaggedPitches);
    groupPitchMedians.set(group, { child: childPitch, adult: adultPitch });
    const acousticSplit = (childPitch ?? 0) >= 180 && (adultPitch ?? Infinity) <= 150;
    if (sparse && !acousticSplit) collapsed.add(group);
  }

  const inferDualAgeForUntagged = (
    line: T,
    meta: SpeakerHygieneMeta | undefined,
    group: SpeakerAgeGroup
  ): 'child' | 'adult' => {
    const pitch = meta?.pitchHz ?? 0;
    if (pitch > 0 && Number.isFinite(pitch)) {
      const medians = groupPitchMedians.get(group);
      if (pitch >= 180) return 'child';
      if (pitch <= 155) return 'adult';
      if (medians?.child !== undefined && medians?.adult !== undefined && medians.child > medians.adult + 25) {
        return Math.abs(pitch - medians.child) < Math.abs(pitch - medians.adult) ? 'child' : 'adult';
      }
    }
    const hintText = `${line.speakingStyle || ''} ${line.speakerReason || ''}`.toLowerCase();
    if (/\b(inner|internal|monologue|monolog|adult|yetiskin|yetişkin|iç ses|ic ses)\b/.test(hintText)) {
      return 'adult';
    }
    if (/\b(child|kid|boy|girl|cocuk|çocuk|baby|bebek)\b/.test(hintText)) {
      return 'child';
    }
    return group.adult >= group.child ? 'adult' : 'child';
  };

  const voicesBySpeaker = new Map<string, Map<string, SpeakerVoiceVote>>();
  const resolved = entries.map(({ line, meta, age, group }) => {
    if (!group || !group.name) return { line };
    const effectiveAge = collapsed.has(group)
      ? undefined
      : age ?? inferDualAgeForUntagged(line, meta, group);
    const speaker = effectiveAge
      ? (group.labels.get(effectiveAge) ?? `${effectiveAge === 'child' ? 'Child' : 'Adult'} ${group.name}`)
      : group.name;
    const key = speaker.toLowerCase();
    const votes = voicesBySpeaker.get(key) ?? new Map<string, SpeakerVoiceVote>();
    voicesBySpeaker.set(key, votes);
    const vote = (voice: string, matched: boolean) => {
      const voiceKey = voice.trim().toLowerCase();
      if (!voiceKey) return;
      const tally = votes.get(voiceKey) ?? { voice, count: 0, matched: 0 };
      if (matched) tally.matched++;
      else tally.count++;
      votes.set(voiceKey, tally);
    };
    vote(line.voice, false);
    if (meta?.matchedSpeaker && meta.matchedVoice) {
      const matchedAge = parseAgeSpeaker(meta.matchedSpeaker);
      const matchedBase = canonicalName(matchedAge?.base ?? meta.matchedSpeaker);
      const expectedAge = collapsed.has(group) ? undefined : effectiveAge;
      const actualAge = collapsed.has(group) ? undefined : matchedAge?.age;
      if (matchedBase.toLowerCase() === group.name.toLowerCase() && actualAge === expectedAge) {
        vote(meta.matchedVoice, true);
      }
    }
    return { line: { ...line, speaker }, key };
  });

  const winners = new Map<string, string>();
  for (const [key, votes] of voicesBySpeaker) {
    const [winner] = [...votes.values()].sort((a, b) => b.matched - a.matched || b.count - a.count);
    if (winner) winners.set(key, winner.voice);
  }
  return resolved.map(({ line, key }) => {
    if (key) return { ...line, voice: winners.get(key) ?? line.voice };
    const rawLabel = line.speaker.trim().replace(/\s+/g, ' ');
    if (!rawLabel || /^(?:op|ed|anlat[ıi]c[ıi]|narrator)$/i.test(rawLabel)) return line;
    const parsed = parseAgeSpeaker(rawLabel);
    const base = canonicalName(parsed?.base ?? rawLabel);
    const group = groups.get(base.toLowerCase());
    let speaker = rawLabel;
    if (group && group.name) {
      if (collapsed.has(group)) {
        speaker = group.name;
      } else if (parsed?.age) {
        speaker = group.labels.get(parsed.age) ?? `${parsed.age === 'child' ? 'Child' : 'Adult'} ${group.name}`;
      } else {
        const defaultAge = group.adult >= group.child ? 'adult' : 'child';
        speaker = group.labels.get(defaultAge) ?? `${defaultAge === 'child' ? 'Child' : 'Adult'} ${group.name}`;
      }
    } else if (base) {
      speaker = parsed?.age ? `${parsed.age === 'child' ? 'Child' : 'Adult'} ${base}` : base;
    }
    const fallbackKey = speaker.toLowerCase();
    return {
      ...line,
      speaker,
      voice: winners.get(fallbackKey) ?? line.voice
    };
  });
}

export function collectPureClusterWinners(
  lines: readonly AnalyzedLineResult[],
  segments: ReadonlyMap<string, LineClusterMeta>
): Map<string, { winner: ClusterVote; canRegisterVoiceprint: boolean }> {
  type ClusterSpeakerVotes = Omit<ClusterVote, 'voice'> & { voices: Map<string, number> };
  const votesByCluster = new Map<string, Map<string, ClusterSpeakerVotes>>();
  for (const line of lines) {
    const segment = segments.get(line.id);
    const cid = segment?.clusterId;
    if (!segment || !cid || isNonDialogueMetaLine(line) || isNonDialogueMetaLine(segment)) continue;

    const votes = votesByCluster.get(cid) ?? new Map<string, ClusterSpeakerVotes>();
    const key = line.speaker.toLowerCase();
    const vote = votes.get(key) ?? {
      name: line.speaker, count: 0, voiceprintVotes: 0, voices: new Map<string, number>()
    };
    vote.count++;
    vote.voices.set(line.voice, (vote.voices.get(line.voice) ?? 0) + 1);
    if (segment.voiceprintEligible) vote.voiceprintVotes++;
    votes.set(key, vote);
    votesByCluster.set(cid, votes);
  }

  const winners = new Map<string, { winner: ClusterVote; canRegisterVoiceprint: boolean }>();
  for (const [cid, votes] of votesByCluster) {
    const ranked = [...votes.values()].sort((a, b) => b.count - a.count);
    const winner = ranked[0];
    const totalClusterVotes = ranked.reduce((total, vote) => total + vote.count, 0);
    if (winner.count / totalClusterVotes < MIN_CLUSTER_PURITY) continue;

    const canRegisterVoiceprint = winner.voiceprintVotes > 0 &&
      ranked.slice(1).every((vote) => winner.voiceprintVotes > vote.voiceprintVotes);
    const { voices, ...speakerVote } = winner;
    const [[voice]] = [...voices].sort((a, b) => b[1] - a[1]);
    winners.set(cid, { winner: { ...speakerVote, voice }, canRegisterVoiceprint });
  }
  return winners;
}

export function harmonizeClusterLines<T extends AnalyzedLineResult>(
  lines: readonly T[],
  segments: ReadonlyMap<string, LineClusterMeta>,
  identities: ReadonlyMap<string, ClusterIdentity>,
  clusterMedianPitches: ReadonlyMap<string, number | null>,
  includeSpeakerReason: boolean,
  canonicalName: (name: string) => string = (name) => name
): T[] {
  return lines.map((line) => {
    const segment = segments.get(line.id);
    const cid = segment?.clusterId;
    const id = cid ? identities.get(cid) : undefined;
    if (!segment || !cid || !id || isNonDialogueMetaLine({ speaker: id.name }) ||
        isNonDialogueMetaLine(line) || isNonDialogueMetaLine(segment)) return line;

    if (id.name.toLowerCase() === line.speaker.toLowerCase()) {
      return { ...line, voice: id.voice };
    }

    const lineAge = AGE_SPEAKER.exec(line.speaker);
    const identityAge = AGE_SPEAKER.exec(id.name);
    if (lineAge?.[1].toLowerCase() !== identityAge?.[1].toLowerCase() &&
        canonicalName(lineAge?.[2] ?? line.speaker).toLowerCase() ===
          canonicalName(identityAge?.[2] ?? id.name).toLowerCase()) return line;

    const pitch = segment.pitchHz ?? 0;
    const medianPitch = clusterMedianPitches.get(cid) ?? 0;
    const isMale = id.gender === 'male';
    const isBoy = /^(?:child|boy|çocuk erkek|erkek çocuk)(?:\s|$)/i.test(id.name);
    const lineVoice = line.voice.toLowerCase();
    const oppositeGender = isMale ? FEMALE_VOICE_SET.has(lineVoice) : MALE_VOICE_SET.has(lineVoice);
    const pitchSupportsWinner = isMale ? pitch > 0 && pitch < 150 : pitch >= 210;

    if ((isMale && !isBoy && pitch >= 210) ||
        (!isMale && pitch > 0 && pitch <= 140) ||
        (oppositeGender && !pitchSupportsWinner) ||
        (pitch > 0 && medianPitch > 0 && Math.abs(pitch - medianPitch) >= 85)) return line;

    return {
      ...line,
      speaker: id.name,
      voice: id.voice,
      ...(includeSpeakerReason ? { speakerReason: `CAM++ ${cid} kümesinin ortak konuşmacısı` } : {})
    };
  });
}

interface AnalyzedBatch<TLine extends AnalyzedLineResult = AnalyzedLineResult> {
  characters: CharacterProfile[];
  lines: TLine[];
}

export async function analyzeBatchWithMissingRetry<T extends { id: string }, TLine extends AnalyzedLineResult>(
  slice: readonly T[],
  analyze: (items: T[], resolvedLines: TLine[], attempt: number) => Promise<AnalyzedBatch<TLine>>
): Promise<AnalyzedBatch<TLine> & { missingIds: string[] }> {
  const segmentsById = new Map(slice.map((segment) => [segment.id, segment]));
  const charactersByName = new Map<string, CharacterProfile>();
  const linesById = new Map<string, TLine>();
  const orderedLines = () => [...segmentsById.keys()].flatMap((id) => {
    const line = linesById.get(id);
    return line ? [line] : [];
  });
  let missing = [...segmentsById.values()];

  for (let attempt = 0; attempt <= 2 && missing.length > 0; attempt++) {
    const requestedIds = new Set(missing.map(({ id }) => id));
    const result = await analyze(missing, orderedLines(), attempt);
    for (const character of result.characters) {
      const key = character.name.toLowerCase();
      if (!charactersByName.has(key)) charactersByName.set(key, character);
    }
    for (const line of result.lines) {
      if (requestedIds.delete(line.id)) linesById.set(line.id, line);
    }
    missing = missing.filter(({ id }) => requestedIds.has(id));
  }

  return {
    characters: [...charactersByName.values()],
    lines: orderedLines(),
    missingIds: missing.map(({ id }) => id)
  };
}

const ACOUSTIC_FRAME_SEC = 0.05;

function median(values: number[]): number | undefined {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function classifyEnergy(loudnessDb: number, baselineDb?: number): EnergyHint {
  // Keep true silence (-60 dBFS or below) quiet, otherwise classify purely relative to the median
  // so quiet UVR vocal tracks (~-27 dBFS average) don't mark normal dialogue as quiet.
  if (loudnessDb <= -60) return 'quiet';
  const deltaDb = loudnessDb - (baselineDb ?? loudnessDb);
  if (deltaDb <= -5) return 'quiet';
  if (deltaDb >= 4.5) return 'loud';
  return 'normal';
}

export function filterReliableClusterHint(
  clusterId: string | undefined,
  clusterSize: number,
  durationSec: number
): string | undefined {
  if (!clusterId || clusterSize <= 1 || !Number.isFinite(durationSec) || durationSec < 1.6) {
    return undefined;
  }
  return clusterId;
}

function sanitizeWikiCastField(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\|\s*[a-zA-Z0-9_-]+\s*=[^|\n]*/g, ' ')
    .replace(/\|+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
}

interface EpisodeVoiceprintOptions {
  scope: VoiceprintScope;
  episodeCharacters?: ReadonlyArray<{ name: string }>;
  seriesCast?: ReadonlyArray<{ name: string; aliases?: string[] }>;
}

export function filterVoiceprintsForEpisode<T extends { name: string }>(
  voiceprints: readonly T[],
  { scope, episodeCharacters, seriesCast = [] }: EpisodeVoiceprintOptions
): T[] {
  if (scope === 'off') return [];

  const clean = voiceprints.filter((vp) => isVoiceprintName(vp.name));
  if (scope !== 'series' || !episodeCharacters?.length) return clean;

  const normalizeName = (name: string) =>
    sanitizeWikiCastField(name)?.toLowerCase().replace(/^(?:child|adult)\s+/, '') || '';
  const episodeNames = new Set(episodeCharacters.map((c) => normalizeName(c.name)).filter(Boolean));
  const allowed = new Set(episodeNames);
  for (const character of seriesCast) {
    const names = [character.name, ...(character.aliases || [])].map(normalizeName).filter(Boolean);
    if (names.some((name) => episodeNames.has(name))) {
      for (const name of names) allowed.add(name);
    }
  }

  // Age variants can use a first name on its own, while full names still need to match exactly.
  const firstNames = new Set(Array.from(allowed, (name) => name.split(' ')[0]));
  return clean.filter((vp) => {
    const name = normalizeName(vp.name);
    return allowed.has(name) || firstNames.has(name);
  });
}

export function buildEpisodeSeriesCast(
  rawSeriesCast: readonly SeriesCastHint[],
  episodeCharacters: ReadonlyArray<{ name: string; gender?: string; personality?: string }> = [],
  knownCharacters: ReadonlyArray<{ name: string }> = [],
  maxCast = 15
): SeriesCastHint[] {
  const sanitizeEntry = (entry: SeriesCastHint): SeriesCastHint | null => {
    const name = sanitizeWikiCastField(entry.name);
    if (!name) return null;
    const aliases = (entry.aliases || [])
      .map((a) => sanitizeWikiCastField(a))
      .filter((a): a is string => Boolean(a))
      .filter((a) => a.toLowerCase() !== name.toLowerCase());
    const personality = sanitizeWikiCastField(entry.personality);
    const speechStyle = sanitizeWikiCastField(entry.speechStyle);
    return {
      ...entry,
      name,
      aliases,
      ...(personality ? { personality } : { personality: undefined }),
      ...(speechStyle ? { speechStyle } : { speechStyle: undefined })
    };
  };

  const cleanRaw = rawSeriesCast.map(sanitizeEntry).filter((c): c is SeriesCastHint => c !== null);
  if (episodeCharacters.length === 0) {
    return cleanRaw.slice(0, maxCast);
  }

  const epNames = new Set(
    episodeCharacters
      .map((c) => sanitizeWikiCastField(c.name)?.toLowerCase())
      .filter((n): n is string => Boolean(n))
  );
  const knownNames = new Set(
    knownCharacters
      .map((c) => c.name?.trim().toLowerCase())
      .filter((n): n is string => Boolean(n))
  );

  const matchesSet = (c: SeriesCastHint, set: Set<string>): boolean =>
    set.has(c.name.toLowerCase()) || (c.aliases || []).some((a) => set.has(a.toLowerCase()));

  const selected: SeriesCastHint[] = [];
  const seen = new Set<string>();
  const pushUnique = (entry: SeriesCastHint) => {
    const key = entry.name.toLowerCase();
    if (seen.has(key) || selected.length >= maxCast) return;
    seen.add(key);
    selected.push(entry);
  };

  // 1. Episode Wiki cast matched in seriesCast
  for (const c of cleanRaw) {
    if (matchesSet(c, epNames)) pushUnique(c);
  }
  // 2. Episode Wiki cast not yet in seriesCast
  for (const c of episodeCharacters) {
    const name = sanitizeWikiCastField(c.name);
    if (!name || seen.has(name.toLowerCase())) continue;
    const personality = sanitizeWikiCastField(c.personality);
    pushUnique({
      name,
      aliases: [],
      gender: c.gender === 'female' || c.gender === 'male' ? c.gender : 'unknown',
      ageGroup: 'adult',
      ...(personality ? { personality } : {})
    });
  }
  // 3. Characters already identified in the episode or by voiceprints.
  for (const c of cleanRaw) {
    if (matchesSet(c, knownNames)) pushUnique(c);
  }

  return selected;
}

export function normalizeAnalyzedSpeakerLine<
  T extends { speaker: string; voice: string; speakingStyle?: string; speakerReason?: string }
>(
  line: T,
  ctx: {
    pitchHz?: number;
    clusterId?: string;
    adultClusterByBaseName?: ReadonlyMap<string, string>;
    adultProfileByBaseName?: ReadonlyMap<string, { name: string; voice: string }>;
  } = {}
): T {
  let speaker = (line.speaker || '').trim();
  let voice = line.voice;
  const reason = (line.speakerReason || '').trim();

  // 1. Normalize narrator typos ("Anatıcı", "Anlatici", "Narrator")
  if (/^(anat[ıi]c[ıi]|anlatici|narrator)$/i.test(speaker)) {
    speaker = 'Anlatıcı';
  }

  // 2. Normalize OP/ED meta lines when speakerReason explicitly marks OP/ED song or title card
  if (
    !/^(op|ed)$/i.test(speaker) &&
    /\b(op|opening|açılış|jenerik)\b/i.test(reason) &&
    /(şarkı|song|lyric|jenerik|title|başlık|müzik|op\b)/i.test(reason)
  ) {
    speaker = 'OP';
  } else if (
    !/^(op|ed)$/i.test(speaker) &&
    /\b(ed|ending|kapanış)\b/i.test(reason) &&
    /(şarkı|song|lyric|jenerik|müzik|ed\b)/i.test(reason)
  ) {
    speaker = 'ED';
  }

  // 3. Acoustic-confirmed Child -> Adult inner-monologue/narration guard:
  // Never override high-pitched child speech (>= 180 Hz) by text alone; require low baritone pitch (< 150 Hz)
  // or explicit match to the speaker's Adult acoustic cluster.
  const childMatch = /^child\s+(.+)$/i.exec(speaker);
  if (childMatch) {
    const baseKey = childMatch[1].trim().toLowerCase();
    const adultProf = ctx.adultProfileByBaseName?.get(baseKey);
    const highChildPitch = ctx.pitchHz !== undefined && ctx.pitchHz >= 180;
    if (adultProf && !highChildPitch) {
      const lowAdultPitch = ctx.pitchHz !== undefined && ctx.pitchHz > 0 && ctx.pitchHz < 150;
      const adultCluster = ctx.adultClusterByBaseName?.get(baseKey);
      const matchesAdultCluster = Boolean(adultCluster && ctx.clusterId && ctx.clusterId === adultCluster);
      if (lowAdultPitch || matchesAdultCluster) {
        speaker = adultProf.name;
        voice = adultProf.voice;
      }
    }
  }

  return { ...line, speaker, voice };
}

export function splitBimodalDualVoiceSpeakers<
  T extends { id: string; speaker: string; voice: string }
>(
  lines: readonly T[],
  metaById: ReadonlyMap<string, { pitchHz?: number; clusterId?: string }>,
  canonicalName?: (name: string) => string
): { lines: T[]; changed: T[] } {
  const bySpeaker = new Map<string, T[]>();
  for (const line of lines) {
    const spk = (line.speaker || '').trim();
    if (!spk) continue;
    if (/^(child|adult)\s+/i.test(spk)) continue;
    if (/^(op|ed|anlatıcı)$/i.test(spk)) continue;
    if (/\s+\d+$/.test(spk)) continue;
    const arr = bySpeaker.get(spk) ?? [];
    arr.push(line);
    bySpeaker.set(spk, arr);
  }

  const femaleVoices = new Set(['nova', 'shimmer', 'alloy', 'coral', 'sage', 'marin', 'ballad']);
  const splitTargets = new Map<
    string,
    { baseFirst: string; clusterRole: Map<string, 'adult' | 'child'> }
  >();

  for (const [spk, spkLines] of bySpeaker.entries()) {
    const lowPitches: number[] = [];
    const highPitches: number[] = [];
    const clusterPitches = new Map<string, number[]>();

    for (const ln of spkLines) {
      const meta = metaById.get(ln.id);
      const p = meta?.pitchHz;
      if (p !== undefined && p > 0) {
        if (p < 145) lowPitches.push(p);
        else if (p >= 190) highPitches.push(p);
        if (meta?.clusterId) {
          const arr = clusterPitches.get(meta.clusterId) ?? [];
          arr.push(p);
          clusterPitches.set(meta.clusterId, arr);
        }
      }
    }

    if (lowPitches.length < 3 || highPitches.length < 3) continue;
    const lowMed = median(lowPitches);
    const highMed = median(highPitches);
    if (lowMed === undefined || highMed === undefined || highMed - lowMed < 85) continue;

    const clusterRole = new Map<string, 'adult' | 'child'>();
    for (const [cid, arr] of clusterPitches.entries()) {
      const m = median(arr);
      if (m !== undefined && m < 150) clusterRole.set(cid, 'adult');
      else if (m !== undefined && m >= 180) clusterRole.set(cid, 'child');
    }

    const first = spk.split(/\s+/)[0];
    const baseFirst = canonicalName && canonicalName(first).toLowerCase() !== spk.toLowerCase() ? spk : first;
    splitTargets.set(spk, { baseFirst, clusterRole });
  }

  if (splitTargets.size === 0) {
    return { lines: [...lines], changed: [] };
  }

  const changed: T[] = [];
  const nextLines = lines.map((ln) => {
    const target = splitTargets.get((ln.speaker || '').trim());
    if (!target) return ln;

    const meta = metaById.get(ln.id);
    const p = meta?.pitchHz;
    const cRole = meta?.clusterId ? target.clusterRole.get(meta.clusterId) : undefined;

    let isAdult = false;
    if (p !== undefined && p > 0 && p < 150) {
      isAdult = true;
    } else if (p !== undefined && p >= 180) {
      isAdult = false;
    } else if (cRole === 'adult') {
      isAdult = true;
    }

    const nextSpeaker = isAdult ? `Adult ${target.baseFirst}` : `Child ${target.baseFirst}`;
    const nextVoice = isAdult
      ? 'echo'
      : femaleVoices.has(ln.voice)
        ? ln.voice
        : 'fable';
    const updated = { ...ln, speaker: nextSpeaker, voice: nextVoice };
    changed.push(updated);
    return updated;
  });

  return { lines: nextLines, changed };
}

export function withEnergyHints<T extends { loudnessDb?: number; clusterId?: string }>(
  segments: readonly T[]
): Array<T & { energyHint: EnergyHint | undefined }> {
  const voicedLevels: number[] = [];
  const levelsByCluster = new Map<string, number[]>();
  for (const { loudnessDb, clusterId } of segments) {
    // Exclude silence from baselines even when a timed subtitle covers it.
    if (loudnessDb === undefined || !(loudnessDb > -60)) continue;
    voicedLevels.push(loudnessDb);
    if (clusterId) {
      const levels = levelsByCluster.get(clusterId) ?? [];
      levels.push(loudnessDb);
      levelsByCluster.set(clusterId, levels);
    }
  }
  const episodeMedian = median(voicedLevels);
  const clusterMedians = new Map([...levelsByCluster].map(([id, levels]) => [id, median(levels)]));
  return segments.map((seg) => ({
    ...seg,
    energyHint: seg.loudnessDb === undefined ? undefined : classifyEnergy(
      seg.loudnessDb,
      (seg.clusterId ? clusterMedians.get(seg.clusterId) : undefined) ?? episodeMedian
    )
  }));
}

interface EnergyFrame {
  meanSquare: number;
  duration: number;
}

export class DiarizationService {
  constructor(
    private readonly ctx: DubbingContext,
    private readonly deps: DiarizationDeps
  ) {}

  private async extractAcousticFrames(filePath: string, estimatePitch: boolean, signal: AbortSignal) {
    const sampleRate = 8000;
    const frameSize = sampleRate * ACOUSTIC_FRAME_SEC;
    const energyFrames: EnergyFrame[] = [];
    if (signal.aborted) return { pitchFrames: [], energyFrames };

    // Apply the vocal band only to the pitch samples. RMS uses the unfiltered PCM.
    const highPass = Math.exp(-2 * Math.PI * 75 / sampleRate);
    const lowPass = Math.exp(-2 * Math.PI * 400 / sampleRate);
    const minLag = 22; // ~363 Hz
    const maxLag = 95; // ~84 Hz
    const pitchFrames: number[] = [];

    await new Promise<void>((resolve) => {
      const child = spawn(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          filePath,
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(sampleRate),
          '-f',
          's16le',
          'pipe:1'
        ],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );

      const onAbort = () => {
        if (!child.killed) child.kill('SIGTERM');
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const frameBuf = new Float32Array(frameSize);
      let framePos = 0;
      let frameEnergy = 0;
      let slow = 0;
      let band = 0;
      let leftover: Buffer | null = null;

      const processFrame = () => {
        let energy = 0;
        for (let i = 0; i < frameSize; i++) {
          energy += frameBuf[i] * frameBuf[i];
        }
        const rms = Math.sqrt(energy / frameSize);
        if (rms < 0.015) {
          pitchFrames.push(0);
          return;
        }

        let bestLag = 0;
        let bestCorr = 0;
        for (let lag = minLag; lag <= maxLag; lag++) {
          let sum = 0;
          let e1 = 0;
          let e2 = 0;
          const len = frameSize - lag;
          for (let i = 0; i < len; i++) {
            const a = frameBuf[i];
            const b = frameBuf[i + lag];
            sum += a * b;
            e1 += a * a;
            e2 += b * b;
          }
          const denom = Math.sqrt(e1 * e2);
          if (denom > 0) {
            const corr = sum / denom;
            if (corr > bestCorr) {
              bestCorr = corr;
              bestLag = lag;
            }
          }
        }

        if (bestCorr >= 0.56 && bestLag > 0) {
          pitchFrames.push(Math.round(sampleRate / bestLag));
        } else {
          pitchFrames.push(0);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        if (signal.aborted) return;
        const buf = leftover ? Buffer.concat([leftover, chunk]) : chunk;
        const evenLen = buf.length - (buf.length % 2);
        leftover = evenLen < buf.length ? buf.subarray(evenLen) : null;

        for (let i = 0; i < evenLen; i += 2) {
          const sample = buf.readInt16LE(i) / 32768;
          frameEnergy += sample * sample;
          if (estimatePitch) {
            slow = highPass * slow + (1 - highPass) * sample;
            band = lowPass * band + (1 - lowPass) * (sample - slow);
            frameBuf[framePos] = band;
          }
          framePos++;
          if (framePos === frameSize) {
            energyFrames.push({ meanSquare: frameEnergy / frameSize, duration: ACOUSTIC_FRAME_SEC });
            if (estimatePitch) processFrame();
            framePos = 0;
            frameEnergy = 0;
          }
        }
      });

      child.on('error', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (code === 0 && !signal.aborted && framePos > 0) {
          energyFrames.push({ meanSquare: frameEnergy / framePos, duration: framePos / sampleRate });
        }
        if (code !== 0 || signal.aborted) {
          energyFrames.length = 0;
          pitchFrames.length = 0;
        }
        resolve();
      });
    });

    return { pitchFrames, energyFrames };
  }

  private estimateSegmentLoudness(frames: EnergyFrame[], start: number, end: number): number | undefined {
    const first = Math.max(0, Math.floor(start / ACOUSTIC_FRAME_SEC));
    const last = Math.min(frames.length, Math.ceil(end / ACOUSTIC_FRAME_SEC));
    let energy = 0;
    let duration = 0;
    for (let i = first; i < last; i++) {
      const frameStart = i * ACOUSTIC_FRAME_SEC;
      const overlap = Math.max(0, Math.min(end, frameStart + frames[i].duration) - Math.max(start, frameStart));
      energy += frames[i].meanSquare * overlap;
      duration += overlap;
    }
    if (duration === 0) return undefined;
    return Math.round(100 * Math.log10(Math.max(1e-10, energy / duration))) / 10;
  }

  private estimateSegmentPitch(
    pitchFrames: number[],
    startSec: number,
    endSec: number
  ): { pitchHz?: number; audioGenderHint: 'female' | 'male' | 'uncertain' } {
    if (pitchFrames.length === 0) return { audioGenderHint: 'uncertain' };
    const frameDur = 0.05; // 50ms per frame
    const sIdx = Math.max(0, Math.floor(startSec / frameDur));
    const eIdx = Math.min(pitchFrames.length - 1, Math.ceil(endSec / frameDur));

    const voiced: number[] = [];
    for (let i = sIdx; i <= eIdx; i++) {
      if (pitchFrames[i] > 0) voiced.push(pitchFrames[i]);
    }

    if (voiced.length < 3) {
      return { audioGenderHint: 'uncertain' };
    }

    voiced.sort((a, b) => a - b);
    const median = voiced[Math.floor(voiced.length / 2)];
    return { pitchHz: median, audioGenderHint: 'uncertain' };
  }

  private voiceVectorVoiceprintKey(
    req: { projectId?: string; seriesId?: string; segments: VoiceVectorRequest['segments'] },
    options: EpisodeVoiceprintOptions,
    mode: StudioSettings['speaker']['overlapSeparation']
  ): string {
    const { scope, episodeCharacters, seriesCast } = options;
    const file = scope === 'off' ? null : this.ctx.getVoiceprintsPath(req.seriesId, req.projectId, scope);
    const stored = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
    return JSON.stringify([
      scope, req.seriesId, req.projectId, mode,
      req.segments.map((s) => [s.id, s.start, s.end, mode === 'mossformer2' ? s.speaker : null, isNonDialogueMetaLine(s)]),
      episodeCharacters?.map((c) => c.name),
      seriesCast?.map((c) => [c.name, c.aliases]),
      ...(stored ? [[stored.size, stored.mtimeMs]] : [])
    ]);
  }

  private getVoiceVectorCachePath(
    sourceFilePath: string,
    segments: Array<{ id: string; start: number; end: number }>,
    distanceThreshold: number,
    audioSource: 'uvr-vocal' | 'original',
    voiceprintKey: string
  ): string | null {
    try {
      const stat = fs.statSync(sourceFilePath);
      const segSig = segments
        .map((s) => `${s.id}:${Math.round(s.start * 10)}-${Math.round(s.end * 10)}`)
        .join('|');
      const threshKey = Math.round(distanceThreshold * 100);
      const srcTag = audioSource === 'original' ? ':orig' : '';
      const key = crypto
        .createHash('md5')
        .update(`v9:${threshKey}${srcTag}:${sourceFilePath}:${stat.size}:${stat.mtimeMs}:${segSig}:${voiceprintKey}`)
        .digest('hex')
        .slice(0, 16);
      return path.join(this.ctx.getVoiceVectorsCacheDir(), `vec_${key}.json`);
    } catch {
      return null;
    }
  }

  private buildVoiceVectorMapFromDiarization(
    diarization: NonNullable<Awaited<ReturnType<DiarizationService['runSpeakerEmbeddingDiarization']>>>,
    totalSegments: number,
    cached: boolean
  ): VoiceVectorMapResult {
    const points: VoiceVectorPoint[] = [];
    for (const [segmentId, info] of Object.entries(diarization.segments)) {
      if (
        info.clusterId &&
        typeof info.x === 'number' &&
        typeof info.y === 'number' &&
        Number.isFinite(info.x) &&
        Number.isFinite(info.y)
      ) {
        points.push({
          segmentId,
          clusterId: info.clusterId,
          x: info.x,
          y: info.y,
          pitchHz: info.pitchHz,
          genderHint: info.genderHint,
          centroidSim: typeof info.centroidSim === 'number' ? info.centroidSim : 1,
          nearest: Array.isArray(info.nearest) ? info.nearest : [],
          matchedSpeaker: info.matchedSpeaker
        });
      }
    }

    const clusters: VoiceVectorCluster[] = diarization.clusters
      .filter((c) => typeof c.x === 'number' && typeof c.y === 'number')
      .map((c) => ({
        clusterId: c.clusterId,
        count: c.count,
        x: c.x!,
        y: c.y!,
        medianPitchHz: c.medianPitchHz,
        genderHint: c.genderHint,
        similarities: c.similarities || {},
        matchedSpeaker: c.matchedSpeaker,
        matchedVoice: c.matchedVoice,
        matchScore: c.matchScore,
        centroid: c.centroid
      }));

    return {
      points,
      clusters,
      totalSegments,
      embeddedSegments: points.length,
      cached
    };
  }

  getVoiceCatalogStatus(): VoiceCatalogStatus {
    return this.ctx.voiceCalibrationService.getCatalogStatus();
  }

  async calibrateVoiceProfiles(force = false): Promise<VoiceCatalogStatus> {
    const controller = this.ctx.beginJob();
    this.ctx.gptService.setActiveUsageContext({ ttsOpOverride: 'calibrate' });
    try {
      return await this.ctx.voiceCalibrationService.calibrateActiveProvider({
        force,
        signal: controller.signal,
        onProgress: (message, percent) => {
          this.ctx.emitProgress('calibrate', message, percent);
        }
      });
    } finally {
      this.ctx.gptService.setActiveUsageContext({});
      this.ctx.endJob(controller);
    }
  }

  autoMatchClusterVoices(clusters: ClusterMatchInput[]): ClusterMatchResult {
    return this.ctx.voiceCalibrationService.matchClustersToVoices(clusters);
  }

  async extractVoiceVectors(req: VoiceVectorRequest): Promise<VoiceVectorMapResult> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('Ses vektörü çıkarmak için yerel video dosyası bulunamadı.');
    }
    const valid = (req.segments || []).filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
    if (valid.length === 0) {
      return {
        points: [],
        clusters: [],
        totalSegments: 0,
        embeddedSegments: 0,
        cached: false
      };
    }

    const studio = ConfigService.getStudioSettings();
    if (studio.speaker.camMode === 'off') {
      return {
        points: [],
        clusters: [],
        totalSegments: valid.length,
        embeddedSegments: 0,
        cached: false
      };
    }

    const distanceThreshold =
      typeof req.distanceThreshold === 'number' && Number.isFinite(req.distanceThreshold)
        ? Math.max(0.25, Math.min(0.75, req.distanceThreshold))
        : studio.speaker.distanceThreshold;

    const audioSource = studio.speaker.audioSource;
    const scope = studio.speaker.voiceprintScope;
    const seriesBrain = this.ctx.seriesBrainService;
    const seriesId = req.seriesId;
    const seriesCast = scope === 'series' && seriesId
      ? seriesBrain?.buildAnimeCastContext(seriesId)
      : undefined;
    const episodeContext = scope === 'series' && seriesId && req.episodeKey !== 'off'
      ? await seriesBrain?.resolveEpisodeSharedContext({
          projectId: req.projectId,
          projectName: req.projectName,
          seriesId,
          episodeKey: req.episodeKey,
          originalLines: [],
          wikiOnly: true
        }).catch(() => null)
      : null;
    const voiceprintOptions: EpisodeVoiceprintOptions = {
      scope, episodeCharacters: episodeContext?.episodeCharacters, seriesCast
    };
    const cachePath = this.getVoiceVectorCachePath(
      req.sourceFilePath,
      valid,
      distanceThreshold,
      audioSource,
      this.voiceVectorVoiceprintKey(req, voiceprintOptions, studio.speaker.overlapSeparation)
    );
    if (!req.forceRefresh && cachePath && fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as VoiceVectorMapResult;
        if (parsed && Array.isArray(parsed.points) && Array.isArray(parsed.clusters)) {
          return { ...parsed, cached: true };
        }
      } catch {
        // cache corrupted, regenerate
      }
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    try {
      const uvrVocalPath =
        audioSource === 'uvr-vocal' && req.projectId
          ? this.deps.findCachedUvrVocalPath(req.projectId)
          : null;
      const diarizationAudioPath =
        uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
      const separatedClips = studio.speaker.overlapSeparation === 'mossformer2' && req.projectId
        ? await this.deps.overlapSeparation.separateOverlappingSegments({
            projectId: req.projectId, audioPath: diarizationAudioPath, segments: valid, signal,
            onProgress: (label) => this.ctx.emitProgress('vectors', label, 15)
          })
        : undefined;
      this.ctx.emitProgress(
        'vectors',
        uvrVocalPath
          ? 'UVR vokal kanalından CAM++ ses vektörleri çıkarılıyor...'
          : 'CAM++ ses vektörleri çıkarılıyor ve 2D uzaya yansıtılıyor...',
        15
      );
      const diarization = await this.runSpeakerEmbeddingDiarization(
        diarizationAudioPath,
        valid,
        signal,
        distanceThreshold,
        req.seriesId,
        req.projectId,
        voiceprintOptions,
        separatedClips
      );
      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      if (!diarization) {
        throw new Error(
          'Ses vektörleri çıkarılamadı. Python ortamında onnxruntime, librosa ve scikit-learn kurulu olmalıdır.'
        );
      }
      const result = this.buildVoiceVectorMapFromDiarization(diarization, valid.length, false);
      if (cachePath && canCacheVoiceVectors(valid, separatedClips)) {
        try {
          fs.writeFileSync(cachePath, JSON.stringify(result), 'utf-8');
        } catch {
          // ignore cache write error
        }
      }
      this.ctx.emitProgress('vectors', `${result.embeddedSegments} replik ses vektörü haritalandı.`, 100);
      return result;
    } finally {
      this.ctx.endJob(controller);
    }
  }

  private async runSpeakerEmbeddingDiarization(
    audioPath: string,
    segments: AcousticSegment[],
    signal?: AbortSignal,
    distanceThreshold = 0.5,
    seriesId?: string,
    projectId?: string,
    voiceprintOptions: EpisodeVoiceprintOptions = { scope: 'project' },
    separatedClips?: ReadonlyMap<string, SeparatedSegmentClip>
  ): Promise<{
    segments: Record<
      string,
      {
        clusterId: string | null;
        pitchHz: number | null;
        genderHint: 'female' | 'male' | 'uncertain';
        matchedSpeaker: string | null;
        matchedVoice: string | null;
        voiceprintEligible: boolean;
        x?: number;
        y?: number;
        centroidSim?: number;
        nearest?: Array<{ id: string; sim: number }>;
      }
    >;
    clusters: Array<{
      clusterId: string;
      count: number;
      medianPitchHz: number | null;
      genderHint: 'female' | 'male' | 'uncertain';
      centroid: number[];
      voiceprintCentroid: number[];
      voiceprintSampleCount: number;
      x?: number;
      y?: number;
      similarities?: Record<string, number>;
      matchedSpeaker: string | null;
      matchedVoice: string | null;
      matchedGender: 'female' | 'male' | null;
      matchScore: number | null;
    }>;
  } | null> {
    if (signal?.aborted) return null;
    const modelsDir = this.ctx.getSpeakerModelsDir();
    const scriptPath = path.join(modelsDir, 'speaker_embed.py');
    const modelPath = path.join(modelsDir, 'voxceleb_CAM++.onnx');
    const vpPath = voiceprintOptions.scope === 'off'
      ? null
      : this.ctx.getVoiceprintsPath(seriesId, projectId, voiceprintOptions.scope);
    const voiceprints = vpPath
      ? filterVoiceprintsForEpisode(Array.from(this.readVoiceprints(vpPath).values()), voiceprintOptions)
      : [];
    fs.writeFileSync(scriptPath, SPEAKER_EMBED_PY, 'utf-8');

    const runWithPython = (pyCmd: string) =>
      new Promise<string | null>((resolve) => {
        const child = spawn(pyCmd, [scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
        });
        this.ctx.activeChildProcess = child;

        const onAbort = () => {
          if (!child.killed) child.kill('SIGTERM');
          resolve(null);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        let stdout = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8');
        });
        child.on('error', () => {
          signal?.removeEventListener('abort', onAbort);
          if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
          resolve(null);
        });
        child.on('close', (code) => {
          signal?.removeEventListener('abort', onAbort);
          if (this.ctx.activeChildProcess === child) this.ctx.activeChildProcess = null;
          resolve(code === 0 && stdout.trim() ? stdout.trim() : null);
        });
        child.stdin.on('error', () => resolve(null));

        try {
          child.stdin.write(
            JSON.stringify({
              audioPath,
              modelPath,
              voiceprints,
              distanceThreshold,
              segments: buildEmbeddingSegments(segments, separatedClips)
            })
          );
          child.stdin.end();
        } catch {
          resolve(null);
        }
      });

    const raw = (await runWithPython('py')) || (!signal?.aborted && await runWithPython('python'));
    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as {
        segments?: Record<
          string,
          {
            clusterId: string | null;
            pitchHz: number | null;
            genderHint: 'female' | 'male' | 'uncertain';
            matchedSpeaker: string | null;
            matchedVoice: string | null;
            voiceprintEligible: boolean;
            x?: number;
            y?: number;
            centroidSim?: number;
            nearest?: Array<{ id: string; sim: number }>;
          }
        >;
        clusters?: Array<{
          clusterId: string;
          count: number;
          medianPitchHz: number | null;
          genderHint: 'female' | 'male' | 'uncertain';
          centroid: number[];
          voiceprintCentroid: number[];
          voiceprintSampleCount: number;
          x?: number;
          y?: number;
          similarities?: Record<string, number>;
          matchedSpeaker: string | null;
          matchedVoice: string | null;
          matchedGender: 'female' | 'male' | null;
          matchScore: number | null;
        }>;
      };
      if (parsed && parsed.segments && Array.isArray(parsed.clusters)) {
        return { segments: parsed.segments, clusters: parsed.clusters };
      }
      return null;
    } catch {
      return null;
    }
  }

  private readVoiceprints(filePath: string): Map<string, Voiceprint> {
    const byName = new Map<string, Voiceprint>();
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (!Array.isArray(parsed)) return byName;

      for (const entry of parsed) {
        if (
          !entry ||
          !isVoiceprintName(entry.name) ||
          typeof entry.voice !== 'string' || !entry.voice.trim() ||
          !Array.isArray(entry.embedding) || !entry.embedding.length ||
          !entry.embedding.every(Number.isFinite) ||
          !Number.isFinite(entry.samples) || entry.samples <= 0
        ) {
          continue;
        }
        const name = entry.name.trim();
        byName.set(name.toLowerCase(), { ...entry, name });
      }
    } catch {
      // A missing or unreadable file provides no saved matches.
    }
    return byName;
  }

  listVoiceprints(filter: VoiceprintFilter = {}): VoiceprintEntry[] {
    const root = this.ctx.getVideosRoot();
    const work = path.join(root, '.dubai-work');
    const directories = (dir: string) => fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      : [];
    const read = (scope: VoiceprintEntry['scope'], seriesId?: string, projectId?: string) => {
      const file = resolveVoiceprintsPath(root, seriesId, projectId, scope);
      return file ? [...this.readVoiceprints(file).values()].map((entry) => ({
        ...entry, scope, ...(seriesId ? { seriesId } : {}), ...(projectId ? { projectId } : {})
      })) : [];
    };
    const { seriesId, projectId } = filter;
    if (seriesId || projectId) {
      return [...(seriesId ? read('series', seriesId) : []), ...(projectId ? read('project', undefined, projectId) : [])];
    }
    return [
      ...read('project'),
      ...directories(path.join(work, 'projects')).flatMap((id) => read('project', undefined, id)),
      ...directories(path.join(work, '_series_brain')).flatMap((id) => read('series', id))
    ];
  }

  deleteVoiceprint({ speakerName, scope, seriesId, projectId }: VoiceprintKey): boolean {
    const target = scope ?? (projectId ? 'project' : seriesId ? 'series' : 'project');
    if (target === 'series' && !seriesId?.trim()) return false;
    const file = resolveVoiceprintsPath(this.ctx.getVideosRoot(),
      target === 'series' ? seriesId : undefined, target === 'project' ? projectId : undefined, target);
    if (!file) return false;
    const entries = this.readVoiceprints(file);
    if (!entries.delete(speakerName.trim().toLowerCase())) return false;
    writeTextAtomically(file, JSON.stringify([...entries.values()], null, 2));
    return true;
  }

  saveClusterVoiceprints(
    clusters: Array<{ clusterId: string; voiceprintSampleCount: number; voiceprintCentroid: number[] }>,
    clusterIdentity: ReadonlyMap<string, ClusterIdentity>,
    seriesId: string | undefined,
    projectId: string | undefined,
    scope: VoiceprintScope
  ): void {
    if (scope === 'off') return;
    try {
      const vpPath = this.ctx.getVoiceprintsPath(seriesId, projectId, scope);
      if (!vpPath) return;
      const byName = this.readVoiceprints(vpPath);
      let changed = false;
      for (const c of clusters) {
        const { voiceprintCentroid: centroid, voiceprintSampleCount: count } = c;
        if (!centroid.length || !centroid.every(Number.isFinite) || count < 2) continue;
        const id = clusterIdentity.get(c.clusterId);
        if (!id || !isVoiceprintName(id.name)) continue;

        changed = true;
        const key = id.name.toLowerCase();
        const prev = byName.get(key);
        if (prev && prev.embedding.length === centroid.length) {
          // Weighted moving average of normalized embeddings
          const total = prev.samples + count;
          const blended = prev.embedding.map(
            (v, idx) => (v * prev.samples + centroid[idx] * count) / total
          );
          const norm = Math.sqrt(blended.reduce((acc, x) => acc + x * x, 0)) || 1;
          prev.embedding = blended.map((x) => Math.round((x / norm) * 100000) / 100000);
          prev.samples = Math.min(total, 500);
          prev.voice = id.voice;
          prev.gender = id.gender;
        } else {
          byName.set(key, {
            name: id.name,
            voice: id.voice,
            gender: id.gender,
            embedding: centroid,
            samples: count
          });
        }
      }

      if (changed) writeTextAtomically(vpPath, JSON.stringify([...byName.values()], null, 2));
    } catch {
      // Ignore voiceprint persistence errors
    }
  }

  async prepareEpisodeAcoustics<T extends AnalyzeCharactersRequest['segments'][number]>(
    req: Pick<AnalyzeCharactersRequest, 'sourceFilePath' | 'vocalPath' | 'seriesId' | 'projectId' | 'projectName'>,
    valid: T[],
    signal: AbortSignal,
    studio: StudioSettings,
    voiceprintOptions: EpisodeVoiceprintOptions,
    stage: 'analyze' | 'combined' = 'analyze'
  ) {
    const camMode = studio.speaker.camMode;
    // 1. Neural 512-dim CAM++ voice embedding diarization + F0 pitch (falls back to F0-only if Python unavailable)
    let diarization: Awaited<ReturnType<DiarizationService['runSpeakerEmbeddingDiarization']>> = null;
    let fallbackPitchFrames: number[] = [];
    let energyFrames: EnergyFrame[] = [];
    let diarizationAudioPath: string | undefined;

    if (req.sourceFilePath && fs.existsSync(req.sourceFilePath)) {
      const audioSource = studio.speaker.audioSource;
      const uvrVocalPath = audioSource === 'uvr-vocal'
        ? (req.vocalPath && fs.existsSync(req.vocalPath) ? req.vocalPath : null) ||
          (req.projectId ? this.deps.findCachedUvrVocalPath(req.projectId) : null)
        : null;
      diarizationAudioPath =
        uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : req.sourceFilePath;
      if (camMode !== 'off') {
        const separatedClips = studio.speaker.overlapSeparation === 'mossformer2' && req.projectId
          ? await this.deps.overlapSeparation.separateOverlappingSegments({
              projectId: req.projectId, audioPath: diarizationAudioPath, segments: valid, signal,
              onProgress: (label) => this.ctx.emitProgress(stage, label, 4)
            })
          : undefined;
        this.ctx.emitProgress(
          stage,
          uvrVocalPath
            ? 'UVR vokal kanalından CAM++ ses parmak izi ile konuşmacılar kümeleniyor...'
            : 'Ses parmak izi (CAM++ Voice Embedding) ile konuşmacılar kümeleniyor...',
          4
        );
        diarization = await this.runSpeakerEmbeddingDiarization(
          diarizationAudioPath,
          valid,
          signal,
          studio.speaker.distanceThreshold,
          req.seriesId,
          req.projectId,
          voiceprintOptions,
          separatedClips
        );
        if (diarization) {
          const vecCachePath = this.getVoiceVectorCachePath(
            req.sourceFilePath,
            valid,
            studio.speaker.distanceThreshold,
            audioSource,
            this.voiceVectorVoiceprintKey({ ...req, segments: valid }, voiceprintOptions, studio.speaker.overlapSeparation)
          );
          if (vecCachePath && canCacheVoiceVectors(valid, separatedClips)) {
            try {
              const vecMap = this.buildVoiceVectorMapFromDiarization(diarization, valid.length, false);
              fs.writeFileSync(vecCachePath, JSON.stringify(vecMap), 'utf-8');
            } catch {
              // ignore cache write error
            }
          }
        }
      }
      if (!signal.aborted) {
        this.ctx.emitProgress(stage, 'Repliklerin ses seviyesi analiz ediliyor...', 6);
        const frames = await this.extractAcousticFrames(diarizationAudioPath, camMode !== 'off' && !diarization, signal);
        fallbackPitchFrames = frames.pitchFrames;
        energyFrames = frames.energyFrames;
      }
      if (signal.aborted) throw new Error('İşlem kullanıcı tarafından iptal edildi.');
    }

    const clusterSizeById = new Map((diarization?.clusters || []).map((c) => [c.clusterId, c.count]));
    const mixedFallback = fallbackPitchFrames.length ? mixedDialogueIds(valid) : undefined;
    const acousticSegments = valid.map((seg) => {
      const dSeg = diarization?.segments[seg.id];
      const loudnessDb = this.estimateSegmentLoudness(energyFrames, seg.start, seg.end);
      const durationSec = Math.max(0, seg.end - seg.start);
      if (dSeg) {
        const clusterSize = dSeg.clusterId ? (clusterSizeById.get(dSeg.clusterId) ?? 0) : 0;
        return {
          ...seg,
          loudnessDb,
          pitchHz: dSeg.pitchHz ?? undefined,
          audioGenderHint: dSeg.genderHint,
          clusterId: filterReliableClusterHint(dSeg.clusterId ?? undefined, clusterSize, durationSec),
          matchedSpeaker:
            dSeg.voiceprintEligible && isVoiceprintName(dSeg.matchedSpeaker)
              ? dSeg.matchedSpeaker
              : undefined
        };
      }
      const pitch = this.estimateSegmentPitch(mixedFallback?.has(seg.id) ? [] : fallbackPitchFrames, seg.start, seg.end);
      return {
        ...seg,
        loudnessDb,
        pitchHz: pitch.pitchHz,
        audioGenderHint: pitch.audioGenderHint,
        clusterId: undefined,
        matchedSpeaker: undefined
      };
    });
    const energyEnriched = withEnergyHints(acousticSegments);
    const prosodyEmotionById =
      diarizationAudioPath && fs.existsSync(diarizationAudioPath) && !signal.aborted
        ? await enrichSegmentsWithProsodyAndEmotion({
            audioPath: diarizationAudioPath,
            segments: energyEnriched,
            settings: studio.diarization,
            workDir: this.ctx.getSpeakerModelsDir(),
            signal,
            usageContext: { projectId: req.projectId, projectName: req.projectName },
            onProgress: (done, total) => {
              this.ctx.emitProgress(stage, `Ses duygu & prozodisi analiz ediliyor (${done}/${total})...`, 8);
            }
          })
        : new Map<string, { prosodyHint?: string; audioEmotion?: string }>();
    const enriched = energyEnriched.map((seg) => {
      const pe = prosodyEmotionById.get(seg.id);
      const prosodyHint = pe?.prosodyHint ?? seg.prosodyHint;
      const audioEmotion = pe?.audioEmotion ?? seg.audioEmotion;
      return {
        ...seg,
        ...(prosodyHint ? { prosodyHint } : {}),
        ...(audioEmotion ? { audioEmotion } : {})
      };
    });
    signal.throwIfAborted();
    return { diarization, enriched };
  }

  async analyzeCharacters(req: AnalyzeCharactersRequest): Promise<AnalyzedLineResult[]> {
    const valid = req.segments
      .map((s) => {
        const text = s.originalText?.trim() || s.text.trim();
        return { ...s, text: this.ctx.cleanSubtitleText(text) || text };
      })
      .filter((s) => s.text.length > 0);
    if (valid.length === 0) {
      throw new Error('Analiz edilecek altyazı segmenti bulunamadı.');
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName
    });
    const studio = ConfigService.getStudioSettings();
    const batchSize = studio.translation.analyzeBatchSize;
    const totalBatches = Math.ceil(valid.length / batchSize);
    const knownCharacters: CharacterProfile[] = [];
    const canonicalBySpeaker = new Map<string, CharacterProfile>();
    const allResults: AnalyzedLineResult[] = [];
    const femaleVoices = FEMALE_VOICE_SET;
    const maleVoices = MALE_VOICE_SET;
    const camMode = studio.speaker.camMode;
    const ragMode = studio.rag.contextMode;
    const scope = studio.speaker.voiceprintScope;

    try {
      const rawSeriesCast =
        req.seriesId && this.ctx.seriesBrainService
          ? this.ctx.seriesBrainService.buildAnimeCastContext(req.seriesId)
          : [];

      // Resolve the Wiki cast before CAM++ so series voiceprints can be narrowed to this episode.
      let episodeContext: EpisodeSharedContext | null = null;
      let episodeCharacters: EpisodeSharedContext['episodeCharacters'] | undefined;
      let episodeContextFromCache = false;
      if (
        (ragMode === 'auto' || scope === 'series') &&
        req.seriesId &&
        this.ctx.seriesBrainService &&
        req.episodeKey !== 'off'
      ) {
        const hadCached = ragMode === 'auto' && req.projectId
          ? this.ctx.seriesBrainService.getCachedEpisodeSharedContext(req.projectId)
          : null;
        const contextLabel = ragMode === 'auto'
          ? 'Bölüm Wiki & Light Novel bağlamı hazırlanıyor...'
          : 'Bölüm Wiki kadrosu hazırlanıyor...';
        this.ctx.emitProgress('analyze', contextLabel, 2);
        const seriesBrain = this.ctx.seriesBrainService;
        const contextRequest = {
          projectId: req.projectId || '_global',
          projectName: req.projectName,
          seriesId: req.seriesId,
          episodeKey: req.episodeKey,
          volumeTag: req.volumeTag,
          originalLines: valid.map((s) => s.text),
          episodeTokenBudget: studio.rag.episodeTokenBudget
        };
        const resolvedContext = await seriesBrain.resolveEpisodeSharedContext({
          ...contextRequest,
          wikiOnly: ragMode !== 'auto'
        }).catch(() => null);
        episodeContext = ragMode === 'auto' ? resolvedContext : null;
        episodeCharacters = resolvedContext?.episodeCharacters;
        if (!resolvedContext && ragMode === 'auto' && scope === 'series' && !signal.aborted) {
          const wikiContext = await seriesBrain.resolveEpisodeSharedContext({
            ...contextRequest,
            wikiOnly: true
          }).catch(() => null);
          episodeCharacters = wikiContext?.episodeCharacters;
        }
        episodeContextFromCache = Boolean(
          hadCached && episodeContext && hadCached.fingerprint === episodeContext.fingerprint
        );
      }

      if (signal.aborted) throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      const wikiCast = [...rawSeriesCast, ...(episodeCharacters ?? [])];
      const canonicalName = createCastNameResolver(wikiCast);
      const voiceprintOptions: EpisodeVoiceprintOptions = {
        scope,
        ...(scope === 'series' && {
          episodeCharacters,
          seriesCast: rawSeriesCast
        })
      };

      const { diarization, enriched } = await this.prepareEpisodeAcoustics(
        req, valid, signal, studio, voiceprintOptions
      );

      // Seed knownCharacters with any clusters already recognized from saved cross-episode voiceprints
      if (diarization) {
        for (const c of diarization.clusters) {
          if (isVoiceprintName(c.matchedSpeaker) && c.matchedVoice) {
            const key = c.matchedSpeaker.toLowerCase();
            if (!canonicalBySpeaker.has(key)) {
              const prof: CharacterProfile = {
                name: c.matchedSpeaker,
                voice: c.matchedVoice,
                gender: c.matchedGender ?? (femaleVoices.has(c.matchedVoice) ? 'female' : 'male')
              };
              canonicalBySpeaker.set(key, prof);
              knownCharacters.push(prof);
            }
          }
        }
      }

      const enrichedById = new Map(enriched.map((e) => [e.id, e]));
      const speakerMeta = new Map(enriched.map((seg) => {
        const acoustic = diarization?.segments[seg.id];
        return [seg.id, {
          ...seg,
          matchedVoice: seg.matchedSpeaker ? acoustic?.matchedVoice : undefined
        }] as const;
      }));

      const seriesNotes =
        req.seriesId && this.ctx.seriesBrainService
          ? this.ctx.seriesBrainService.getSeries(req.seriesId)?.notes
          : undefined;

      // Narrow seriesCast to the episode's Wiki cast + knownCharacters (<=15) and strip Wiki template noise
      const seriesCast = buildEpisodeSeriesCast(
        rawSeriesCast,
        episodeCharacters,
        knownCharacters,
        15
      );

      const preferredVoiceByChar = new Map<string, string>();
      for (const sc of seriesCast) {
        if (sc.preferredVoice) {
          preferredVoiceByChar.set(sc.name.toLowerCase(), sc.preferredVoice);
          for (const al of sc.aliases || []) {
            preferredVoiceByChar.set(al.toLowerCase(), sc.preferredVoice);
          }
        }
      }

      const clusterCountLabel = diarization?.clusters.length
        ? ` (${diarization.clusters.length} akustik ses kümesi)`
        : '';
      const ttsRefCap = await this.ctx.gptService.getActiveTtsReferenceCapability();
      const skipSpeakingStyle = Boolean(ttsRefCap.supportsAudioReference);
      const hasSharedEpisodeLn = Boolean(episodeContext?.lnContextText?.trim());
      const useEpisodeContext = Boolean(
        hasSharedEpisodeLn ||
        episodeContext?.plot?.trim() ||
        episodeContext?.episodeTitle?.trim() ||
        episodeContext?.adaptationRaw?.trim() ||
        episodeContext?.episodeCharacters.length
      );
      const needsBatchRag = ragMode !== 'off' && (
        !hasSharedEpisodeLn ||
        (episodeContext?.mode === 'wiki-chapter' &&
          episodeContext.confidence < FULL_WIKI_CHAPTER_CONFIDENCE)
      );

      for (let i = 0; i < totalBatches; i++) {
        await this.ctx.waitIfPaused(signal);
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const slice = enriched.slice(i * batchSize, (i + 1) * batchSize).map((seg) => ({
          ...seg,
          needsStyle: skipSpeakingStyle && studio.dubbing.autoForceInstructionsShortRef && seg.end < seg.start + 2
        }));
        const pct = Math.round((i / totalBatches) * 82) + 10;
        this.ctx.emitProgress(
          'analyze',
          skipSpeakingStyle && !slice.some((seg) => seg.needsStyle)
            ? `Karakterler analiz ediliyor (Ref-Ses TTS: tonlama atlandı)${clusterCountLabel} (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, enriched.length)} / ${enriched.length})...`
            : `Karakterler & konuşma tonları analiz ediliyor${clusterCountLabel} (${i * batchSize + 1}–${Math.min((i + 1) * batchSize, enriched.length)} / ${enriched.length})...`,
          pct
        );

        let ragCtx: { ragPassages?: Array<{ docTitle: string; text: string }> } | null = null;
        let ragTrace: LlmTraceRagInfo;

        if (hasSharedEpisodeLn && episodeContext) {
          ragTrace = {
            seriesId: episodeContext.seriesId,
            seriesName: episodeContext.seriesName,
            ...(episodeContext.volumeTag ? { volumeTag: episodeContext.volumeTag } : {}),
            query: `[Episode Shared Context: ${episodeContext.episodeKey || 'auto'}${episodeContext.episodeTitle ? ` — ${episodeContext.episodeTitle}` : ''}]`,
            mode: episodeContextFromCache ? 'cache-hit' : episodeContext.mode,
            hitCount: episodeContext.lnSpans.length,
            hits: episodeContext.lnSpans.map((sp) => ({
              chunkId: `${sp.docId}_c${sp.startChunk}-${sp.endChunk}`,
              docTitle: sp.docTitle,
              ...(sp.volumeTag ? { volumeTag: sp.volumeTag } : {}),
              score: sp.avgScore,
              snippet: `${sp.kind} · ${sp.chunkCount} chunks (~${episodeContext!.estimatedTokens} tok toplam)`
            })),
            sentPassages: episodeContext.lnSpans.map((sp) => ({
              docTitle: sp.docTitle,
              ...(sp.volumeTag ? { volumeTag: sp.volumeTag } : {}),
              text: `[Shared LN Span c${sp.startChunk}–c${sp.endChunk}, ${sp.chunkCount} chunks]`
            })),
            wikiCharacters: episodeContext.episodeCharacters.map((c) => c.name)
          };
        } else {
          ragTrace = {
            query: '',
            mode: 'disabled',
            hitCount: 0,
            hits: [],
            sentPassages: [],
            wikiCharacters: []
          };
        }

        if (needsBatchRag) {
          const ragResult =
            req.seriesId && this.ctx.seriesBrainService
              ? await this.ctx.seriesBrainService
                  .buildAnimeTranslationContextWithTrace(
                    req.seriesId,
                    slice.map((s) => s.text).join(' '),
                    knownCharacters.map((c) => c.name),
                    req.volumeTag
                  )
                  .catch(() => null)
              : null;
          ragCtx = ragResult?.context ?? null;
          if (ragResult) {
            const fallbackTrace = ragResult.ragTrace;
            ragTrace = {
              ...fallbackTrace,
              hitCount: ragTrace.hitCount + fallbackTrace.hitCount,
              hits: [...ragTrace.hits, ...fallbackTrace.hits],
              sentPassages: [...ragTrace.sentPassages, ...fallbackTrace.sentPassages],
              wikiCharacters: [...new Set([...ragTrace.wikiCharacters, ...fallbackTrace.wikiCharacters])]
            };
          }
        }

        const priorBatchLines = allResults.slice(-6);
        const res = await analyzeBatchWithMissingRetry(slice, async (items, resolvedLines, attempt) => {
          const previousLines = [...priorBatchLines, ...resolvedLines].map((line) => ({
            speaker: line.speaker,
            text: this.ctx.cleanSubtitleText(enrichedById.get(line.id)?.text || '')
          }));
          try {
            return await this.ctx.runWithRateLimitRetry(
              () => this.ctx.gptService.analyzeCharactersBatch(items, knownCharacters, signal, seriesCast, {
                ragPassages: ragCtx?.ragPassages,
                previousLines,
                episodeContext: useEpisodeContext ? episodeContext : null,
                seriesNotes,
                ragTrace,
                skipSpeakingStyle,
                includeSpeakerReason: studio.diarization.includeSpeakerReason,
                camMode
              }),
              'analyze',
              pct,
              signal
            );
          } catch (err) {
            if (attempt === 0 || signal.aborted || this.ctx.isAbortError(err)) throw err;
            console.warn(`[DubAI] Missing character analysis IDs retry ${attempt} failed:`, err);
            return { characters: [], lines: [] };
          }
        });
        if (res.missingIds.length > 0) {
          console.warn(`[DubAI] Character analysis batch ${i + 1} still missing segment IDs after 2 retries: ${res.missingIds.join(', ')}`);
        }

        for (const c of res.characters) {
          const key = c.name.toLowerCase();
          if (!canonicalBySpeaker.has(key)) {
            canonicalBySpeaker.set(key, c);
            if (isVoiceprintName(c.name)) knownCharacters.push(c);
          }
        }

        const adultProfileByBaseName = new Map<string, { name: string; voice: string }>();
        for (const [k, prof] of canonicalBySpeaker) {
          const m = /^adult\s+(.+)$/i.exec(k);
          if (m) adultProfileByBaseName.set(m[1].trim(), { name: prof.name, voice: prof.voice });
        }
        for (const sc of seriesCast) {
          const m = /^adult\s+(.+)$/i.exec(sc.name.trim().toLowerCase());
          if (m && !adultProfileByBaseName.has(m[1].trim())) {
            adultProfileByBaseName.set(m[1].trim(), {
              name: sc.name,
              voice: sc.preferredVoice || 'echo'
            });
          }
        }
        const adultClusterByBaseName = new Map<string, string>();
        for (const r of allResults) {
          const m = /^adult\s+(.+)$/i.exec(r.speaker.trim().toLowerCase());
          const cid = diarization?.segments[r.id]?.clusterId;
          if (m && cid && !adultClusterByBaseName.has(m[1].trim())) {
            adultClusterByBaseName.set(m[1].trim(), cid);
          }
        }

        const normalizedLines = res.lines.map((rawLine) => {
          const segMeta = enrichedById.get(rawLine.id);
          const rawClusterId = diarization?.segments[rawLine.id]?.clusterId ?? segMeta?.clusterId;
          const line = normalizeAnalyzedSpeakerLine(rawLine, {
            pitchHz: segMeta?.pitchHz,
            clusterId: rawClusterId,
            adultClusterByBaseName,
            adultProfileByBaseName
          });
          const key = line.speaker.toLowerCase();
          const voice = line.voice;
          if (!canonicalBySpeaker.has(key)) {
            const prof: CharacterProfile = {
              name: line.speaker,
              voice,
              gender: femaleVoices.has(voice) ? 'female' : 'male'
            };
            canonicalBySpeaker.set(key, prof);
            if (isVoiceprintName(prof.name)) knownCharacters.push(prof);
          }

          const autoShortForce =
            Boolean(studio.dubbing.autoForceInstructionsShortRef) &&
            Boolean(segMeta && segMeta.end < segMeta.start + 2);
          return {
            ...line,
            voice,
            ...(segMeta?.prosodyHint ? { prosodyHint: segMeta.prosodyHint } : {}),
            ...(segMeta?.audioEmotion ? { audioEmotion: segMeta.audioEmotion } : {}),
            ...(autoShortForce ? { forceInstructions: true } : {})
          };
        });

        allResults.push(...normalizedLines);
        this.ctx.emitAnalysisBatch(normalizedLines);
      }

      // 1b. Optional opt-in bimodal dual-voice split (Settings > Ses & Karakter > Çift Sesli Karakter Bölme)
      if (studio.diarization.autoSplitDualVoice) {
        const acousticMetaById = new Map<string, { pitchHz?: number; clusterId?: string }>();
        for (const seg of enriched) {
          acousticMetaById.set(seg.id, {
            pitchHz: seg.pitchHz,
            clusterId: diarization?.segments[seg.id]?.clusterId ?? seg.clusterId
          });
        }
        const bimodalSplit = splitBimodalDualVoiceSpeakers(allResults, acousticMetaById, canonicalName);
        if (bimodalSplit.changed.length > 0) {
          allResults.splice(0, allResults.length, ...bimodalSplit.lines);
          this.ctx.emitAnalysisBatch(bimodalSplit.changed);
        }
      }

      // 2. Harmonize compatible dialogue in pure clusters and save eligible voiceprints.
      let episodeLines = allResults;
      if (diarization && diarization.clusters.length > 0 && camMode === 'full') {
        const acousticSegmentsById = diarization.segments;
        const clusterVoteSegments = new Map(enriched.map((seg) => {
          const acousticSegment = acousticSegmentsById[seg.id];
          return [seg.id, {
            ...seg,
            clusterId: acousticSegment?.clusterId,
            voiceprintEligible: acousticSegment?.voiceprintEligible
          }] as const;
        }));
        const pureClusterWinners = collectPureClusterWinners(allResults, clusterVoteSegments);

        const dotCosine = (a: number[], b: number[]): number => {
          if (!a?.length || a.length !== b?.length) return 0;
          let dot = 0;
          let na = 0;
          let nb = 0;
          for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            na += a[i] * a[i];
            nb += b[i] * b[i];
          }
          const denom = Math.sqrt(na) * Math.sqrt(nb);
          return denom > 1e-8 ? dot / denom : 0;
        };

        const usedSpeakerNames = new Set<string>();
        const claimedBySpeaker = new Map<
          string,
          Array<{ clusterId: string; centroid: number[]; voice: string; gender: 'female' | 'male' }>
        >();

        const isGenericSpeakerLabel = (name: string): boolean => {
          const clean = (name || '').trim().toLowerCase();
          return /^(erkek|kad[ıi]n|çocuk|cocuk|k[ıi]z|o[ğg]lan|adam|gen[çc]|konu[şs]mac[ıi]|k[öo]yl[üu]|muhaf[ıi]z|asker|hizmet[çc]i|[öo][ğg]renci|soylu|fig[üu]ran|speaker|man|woman|boy|girl|child|guard|soldier|villager|noble|extra)(\s+\d+)?$/i.test(
            clean
          );
        };

        const allocateUniqueName = (baseName: string): string => {
          const stripped = baseName.replace(/\s+\d+$/, '').trim() || baseName;
          let n = 2;
          while (usedSpeakerNames.has(`${stripped} ${n}`.toLowerCase())) {
            n++;
          }
          return `${stripped} ${n}`;
        };

        const clusterIdentity = new Map<string, ClusterIdentity>();
        const voiceprintIdentity = new Map<string, ClusterIdentity>();
        // Process clusters from largest (SPK_1) to smallest so lead characters keep the primary name/voice
        const sortedClusters = [...diarization.clusters].sort((a, b) => b.count - a.count);

        for (const cluster of sortedClusters) {
          const result = pureClusterWinners.get(cluster.clusterId);
          if (!result) continue;
          const { winner, canRegisterVoiceprint } = result;
          let finalName = winner.name.trim();
          const finalVoice = winner.voice;
          const gender: 'female' | 'male' = femaleVoices.has(finalVoice.toLowerCase()) ? 'female' : 'male';

          // Acoustic Collision Guard (DUB-02):
          // Only force-split generic labels (e.g. "Erkek 1", "Kadın 1") when centroid sim < 0.72.
          // A named character can span calm and emotional clusters. Opposite gender and
          // substantial centroid distance (< 0.45) can indicate a speaker collision.
          const existingClaims = claimedBySpeaker.get(finalName.toLowerCase());
          if (cluster.count >= 3 && existingClaims && existingClaims.length > 0 && cluster.centroid?.length) {
            const maxSimToClaimed = existingClaims.reduce(
              (best, claim) => Math.max(best, dotCosine(cluster.centroid, claim.centroid)),
              -1
            );
            const isGeneric = isGenericSpeakerLabel(finalName);
            const oppositeGenderMismatch =
              existingClaims.every((c) => c.gender !== gender) && maxSimToClaimed < 0.45;
            if (
              ((isGeneric || studio.speaker.namedCollisionGuard) && maxSimToClaimed < 0.72) ||
              oppositeGenderMismatch
            ) {
              finalName = allocateUniqueName(finalName);
            }
          }

          usedSpeakerNames.add(finalName.toLowerCase());
          const claimList = claimedBySpeaker.get(finalName.toLowerCase()) ?? [];
          claimList.push({
            clusterId: cluster.clusterId,
            centroid: cluster.centroid || [],
            voice: finalVoice,
            gender
          });
          claimedBySpeaker.set(finalName.toLowerCase(), claimList);

          const identity = { name: finalName, voice: finalVoice, gender };
          clusterIdentity.set(cluster.clusterId, identity);
          if (canRegisterVoiceprint) {
            voiceprintIdentity.set(cluster.clusterId, identity);
          }
        }

        // Automatically calibrate (if missing) & match all clusters to the acoustically closest unique TTS voices
        // using multi-emotion calibrated 512D CAM++ profiles + pitch-envelope matching (Hungarian 1-to-1).
        // Skip entirely when the active TTS model uses stateless reference-audio cloning (Fish Audio, Qwen Next, etc.).
        const usesAudioReferenceCloning =
          ttsRefCap.supportsAudioReference && ttsRefCap.maxAudioReferences > 0;

        if (!usesAudioReferenceCloning) {
          const clustersToMatch: ClusterMatchInput[] = [];
          for (const cluster of sortedClusters) {
            const id = clusterIdentity.get(cluster.clusterId);
            if (!id) continue;
            // Preserve explicit Series Bible preferredVoice if configured for this canonical character
            const seriesPrefVoice = preferredVoiceByChar.get(id.name.toLowerCase());
            if (seriesPrefVoice) {
              id.voice = seriesPrefVoice;
              continue;
            }
            // Preserve cross-episode voiceprint voice if already matched from previous episode
            if (cluster.matchedSpeaker && cluster.matchedVoice) continue;
            clustersToMatch.push({
              clusterId: cluster.clusterId,
              centroid: cluster.centroid || [],
              pitchHz: cluster.medianPitchHz ?? undefined,
              count: cluster.count,
              gender: id.gender
            });
          }

          if (clustersToMatch.length > 0) {
            const catalogStatus = this.ctx.voiceCalibrationService.getCatalogStatus();
            if (
              catalogStatus.totalVoices > 0 &&
              catalogStatus.calibratedCount < catalogStatus.totalVoices
            ) {
              this.ctx.emitProgress(
                'analyze',
                `${catalogStatus.providerGroup.toUpperCase()} sesleri 4 duygu ile kalibre ediliyor...`,
                92
              );
              try {
                this.ctx.gptService.setActiveUsageContext({
                  projectId: req.projectId,
                  projectName: req.projectName,
                  ttsOpOverride: 'calibrate'
                });
                await this.ctx.voiceCalibrationService.calibrateActiveProvider({
                  force: false,
                  signal,
                  onProgress: (message, percent) => {
                    this.ctx.emitProgress(
                      'analyze',
                      message,
                      Math.min(97, 92 + Math.round((percent / 100) * 5))
                    );
                  }
                });
              } catch (err) {
                if (signal.aborted) throw err;
                console.warn('[DubAI] Auto 4-emotion voice calibration skipped:', err);
              } finally {
                this.ctx.gptService.setActiveUsageContext({
                  projectId: req.projectId,
                  projectName: req.projectName
                });
              }
            }

            const matchResult = this.ctx.voiceCalibrationService.matchClustersToVoices(clustersToMatch);
            for (const [cid, matched] of Object.entries(matchResult.assignments)) {
              const existing = clusterIdentity.get(cid);
              if (existing && matched?.voice) {
                existing.voice = matched.voice;
              }
            }
          }
        }

        const harmonized = harmonizeClusterLines(
          allResults,
          enrichedById,
          clusterIdentity,
          new Map(diarization.clusters.map((cluster) => [cluster.clusterId, cluster.medianPitchHz])),
          studio.diarization.includeSpeakerReason,
          canonicalName
        );
        episodeLines = finalizeEpisodeSpeakers(harmonized, wikiCast, speakerMeta);

        // Persist the same name and voice emitted for clusters whose winning identity survived harmonization.
        const lockedIdentities = new Map(harmonized.map((line, index) =>
          [line.speaker.toLowerCase(), episodeLines[index]] as const
        ));
        for (const [clusterId, identity] of voiceprintIdentity) {
          const locked = lockedIdentities.get(identity.name.toLowerCase());
          if (locked) {
            voiceprintIdentity.set(clusterId, {
              name: locked.speaker,
              voice: locked.voice,
              gender: femaleVoices.has(locked.voice.toLowerCase()) ? 'female' : 'male'
            });
          }
        }

        this.saveClusterVoiceprints(
          diarization.clusters,
          voiceprintIdentity,
          req.seriesId,
          req.projectId,
          scope
        );
      } else {
        episodeLines = finalizeEpisodeSpeakers(allResults, wikiCast, speakerMeta);
      }

      const withOverlapVol = this.assignOverlapVolumes(episodeLines, valid);
      const uniqueSpeakers = new Set(withOverlapVol.map((line) => line.speaker)).size;
      this.ctx.emitAnalysisBatch(withOverlapVol);
      this.ctx.emitProgress(
        'analyze',
        `${uniqueSpeakers} karakter${clusterCountLabel} ve ${withOverlapVol.length} satır tonu belirlendi.`,
        100
      );
      return withOverlapVol;
    } finally {
      this.ctx.endJob(controller);
    }
  }

  private assignOverlapVolumes(
    lines: AnalyzedLineResult[],
    segments: ReadonlyArray<{ id: string; start: number; end: number } & NonDialogueMetaFields>
  ): AnalyzedLineResult[] {
    return computeOverlapVolumes(lines, segments, ConfigService.getStudioSettings().speaker);
  }
}

export function computeOverlapVolumes<T extends AnalyzedLineResult & NonDialogueMetaFields>(
  lines: readonly T[],
  segments: ReadonlyArray<{ id: string; start: number; end: number } & NonDialogueMetaFields>,
  { autoDuckOverlap, overlapDuckLevel }: Pick<StudioSettings['speaker'], 'autoDuckOverlap' | 'overlapDuckLevel'>
): T[] {
  if (!autoDuckOverlap) return lines.map((line) => ({ ...line, volume: 1.0 }));

  const segById = new Map(segments.map((segment) => [segment.id, segment]));
  const dialogueLines = lines.filter((line) => {
    const segment = segById.get(line.id);
    return !isNonDialogueMetaLine(line) && !(segment && isNonDialogueMetaLine(segment));
  });
  const speakerCounts = new Map<string, number>();
  for (const line of dialogueLines) {
    const speaker = line.speaker.trim().toLowerCase();
    if (speaker) speakerCounts.set(speaker, (speakerCounts.get(speaker) || 0) + 1);
  }

  const sorted = dialogueLines.flatMap((line) => {
    const segment = segById.get(line.id);
    if (!segment) return [];
    const speaker = line.speaker.trim().toLowerCase();
    return [{ ...segment, speakerCount: speakerCounts.get(speaker) || 1 }];
  }).sort((a, b) => a.start - b.start || a.end - b.end);

  const duckedIds = new Set<string>();
  for (const [i, a] of sorted.entries()) {
    const durA = Math.max(0.1, a.end - a.start);
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.start >= a.end - 0.15) break;
      const overlap = Math.min(a.end, b.end) - b.start;
      if (overlap < 0.25) continue;

      const durB = Math.max(0.1, b.end - b.start);
      if (a.speakerCount === b.speakerCount) {
        duckedIds.add(durB <= durA ? b.id : a.id);
      } else {
        duckedIds.add(a.speakerCount > b.speakerCount ? b.id : a.id);
      }
    }
  }

  return lines.map((line) => ({ ...line, volume: duckedIds.has(line.id) ? overlapDuckLevel : 1.0 }));
}
