import { dialog } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import { ConfigService, type StudioSettings } from '../../services/config.service';
import { resolveTtsPricePerMChars } from '../../services/usage-ledger.service';
import { isFemaleVoice } from '../../services/voice-catalog';
import type { TtsOptions, TtsReferenceEntry, TtsSynthesisResult, TtsWordTiming } from '../ai/ai.types';
import { readTtsWordTimings, writeTtsWordTimings } from '../ai/tts-client.service';
import { requireSourceMedia } from './source-media';
import { writeTextAtomically } from '../atomic-file';
import { isSegmentIdArray, readDubMixManifest } from './dub-mix-manifest';
import type { DubbingContext } from './dubbing-context';
import type { OverlapSeparationService } from './overlap-separation.service';
import { InlineAudioJudgeJob, type InlineRepair } from './inline-audio-judge.service';
import { enrichSegmentsWithProsodyAndEmotion } from './prosody-emotion.service';
import { deriveSceneEmotionFlow, isHighIntensityEmotion, resolveVoiceIdentityKey } from './scene-emotion.service';
import { SttService, shouldRunAsrCheckForClip, type AsrAnomalyReason, type AsrClipVerifier } from './stt.service';
import { passesContinuityDriftGuard, type CleanDubReference, type TtsReferenceService } from './tts-reference.service';
import {
  PersistentCamVoiceWorker,
  VoiceConsistencyTracker,
  type VoiceEmbeddingSample
} from './voice-consistency.service';
import {
  execFilePromise,
  getMinSafeSnapDuration,
  isKeepOriginalText,
  type DubFitInfo,
  type EstimatePartialRebuildRequest,
  type SmartPartialRebuildEstimate,
  type ExportVideoRequest,
  type MediaProbeResult,
  type PartialDubRequest,
  type PartialDubResult,
  type SynthesizeDubRequest,
  type SynthesizeDubResult
} from './dubbing.types';

export { readDubMixManifest } from './dub-mix-manifest';

export interface AudioMixDeps {
  overlapSeparation: OverlapSeparationService;
  findCachedUvrVocalPath: (projectId: string) => string | null;
  extractWaveform: (filePath: string, maxSamples?: number, timelineSec?: number) => Promise<number[]>;
  computeSpeechThreshold: (peaks: number[]) => number;
  snapSegmentsToSpeechEnvelope?: (
    segments: SynthesizeDubRequest['segments'],
    peaks: number[],
    totalDuration: number,
    threshold: number
  ) => {
    segments: SynthesizeDubRequest['segments'];
    snappedCount: number;
    deltasById: Map<string, { snappedStartDelta?: number; snappedEndDelta?: number }>;
  };
  prepareSpeakerReferenceClips: TtsReferenceService['prepareSpeakerReferenceClips'];
  getSpeakerReferenceBank?: TtsReferenceService['getSpeakerReferenceBank'];
  resolveSegmentReferences: TtsReferenceService['resolveSegmentReferences'];
  inspectMedia: (filePath: string) => Promise<MediaProbeResult>;
}

interface MixClip {
  startMs: number;
  filePath: string;
  fadeInSec?: number;
  fadeOutSec?: number;
  volume?: number;
  isBackground?: boolean;
}

interface PlaybackWindow {
  playStart: number;
  playEnd: number;
}

export interface DubMixTrace {
  refHash?: string;
  refMode?: string;
  camCosine?: number;
  voiceIdentityDrift?: boolean;
  retryCount?: number;
  acceptReason?: 'clean' | 'retry_clean' | 'fallback_anomalous';
  tailWordRetentionRatio?: number;
  asrCoverage?: number;
  asrReason?: AsrAnomalyReason;
}

export interface DubMixGroup extends PlaybackWindow {
  groupId: string;
  segmentIds: string[];
  trace?: DubMixTrace;
  inputFingerprint?: string;
  needsReview?: boolean;
  judgeAccepted?: boolean;
  fitStatus?: DubFitInfo['status'];
  reviewReason?: string;
  sourceSegmentIds?: string[];
  lastGoodClip?: LastGoodDubClip;
}

type DubSegment = SynthesizeDubRequest['segments'][number];

export interface PartialDubOptions {
  signal?: AbortSignal;
  explicitTargetsOnly?: boolean;
  referenceFreeSegmentIds?: ReadonlySet<string>;
  fixedRefOnlySegmentIds?: ReadonlySet<string>;
  styleBySegmentId?: ReadonlyMap<string, string>;
}

export interface DubCheckpointEntry {
  inputFingerprint: string;
  filePath: string;
  rawDurationSec: number;
  appliedTtsSpeed?: number;
  trace?: DubMixTrace;
  wordTimings?: TtsWordTiming[];
  fallbackUsed?: boolean;
  segmentIds?: string[];
}

type DubCheckpoint = Record<string, DubCheckpointEntry>;
type LastGoodDubClip = DubCheckpointEntry & {
  sourceStartSec?: number;
  sourceEndSec?: number;
  tempo: number;
  maxDurationSec?: number;
  volume: number;
  fit: DubFitInfo;
};

interface ScheduleGroup {
  segmentIds: string[];
  segments?: GroupSegmentSpan[];
  start: number;
  end: number;
  speaker: string;
  clusterId?: string;
  speakingStyle: string;
  explicitVolume?: number;
  text: string;
}

export interface GroupSegmentSpan {
  id: string;
  start: number;
  end: number;
  text: string;
}

export interface PlannedClipSplit {
  segmentId: string;
  startSec: number;
  sourceStartSec: number;
  sourceEndSec: number;
  tempo: number;
  maxDurationSec?: number;
  effectiveDurationSec: number;
  fadeInSec: number;
  fadeOutSec: number;
  fit: DubFitInfo;
}

interface ScheduledClip extends MixClip {
  segmentIds: string[];
  sourceStartSec?: number;
  sourceEndSec?: number;
  hardCeilingSec?: number;
  slotDurationSec?: number;
  tempo: number;
  maxDurationSec?: number;
  effectiveDurationSec?: number;
  rawDurationSec?: number;
  isShortLine?: boolean;
  volume: number;
  fit: DubFitInfo;
  trace?: DubMixTrace;
  inputFingerprint?: string;
  sourceSegmentIds?: string[];
  lastGoodClip?: LastGoodDubClip;
}

interface TtsClip extends TtsSynthesisResult {
  filePath: string;
  rawDurationSec: number;
  appliedTtsSpeed?: number;
  trace?: DubMixTrace;
}

interface SynthesizedDubGroup extends ScheduleGroup, TtsClip {
  inputFingerprint: string;
  entry: DubCheckpointEntry;
  reviewReason?: string;
  fittedParts?: ScheduledClip[];
}

interface ClipAsrCheck {
  verifier: AsrClipVerifier;
  mode: StudioSettings['dubbing']['asrVerification'];
  estimateTempo: (clip: TtsClip) => number;
}

const cjkSpeechScript = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const MIN_DUB_IDENTITY_DURATION_SEC = 1.4;
const DUB_IDENTITY_MIN_COSINE = 0.38;
const genericSpeakerRoles = new Set([
  'speaker', 'spk', 'konusmaci', 'male', 'female', 'man', 'woman', 'boy', 'girl', 'child', 'adult',
  'erkek', 'kadin', 'adam', 'cocuk', 'kiz', 'oglan', 'guard', 'soldier', 'villager', 'doctor',
  'doktor', 'gorevli', 'gorevlisi', 'attendant', 'nurse', 'hemsire', 'muhafiz', 'asker', 'koylu', 'student',
  'ogrenci', 'extra', 'figuran', 'servant', 'hizmetci', 'maid', 'noble', 'soylu', 'anlatici',
  'narrator', 'crowd', 'kalabalik', 'karakter', 'character', 'op', 'ed', 'chorus', 'koro', 'background',
  'spiker', 'spikeri', 'memur', 'memuru', 'polis', 'muhabir', 'sunucu', 'paramedik', 'paramedic',
  'announcer', 'anchor', 'reporter', 'officer', 'worker', 'operator', 'operatoru'
]);

const genericRoleSuffixPattern = /(?:^|[\s_-])(gorevli(?:si)?|spiker(?:i)?|memur(?:u)?|polis|muhabir(?:i)?|sunucu(?:su)?|doktor(?:u)?|hemsire(?:si)?|asker(?:i)?|muhafiz(?:i)?|koylu(?:su)?|ogrenci(?:si)?|hizmetci(?:si)?|figuran|paramedik|paramedic|announcer|anchor|reporter|dispatcher|responder|rescuer|officer|worker|operator(?:u)?|guard|soldier|villager|attendant|servant|narrator|anlatici|crowd|kalabalik)(?:[\s_-]*\d+)?$/;

function isGenericSpeakerLabel(speaker: string): boolean {
  const key = speaker.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
  return !key || /^(?:unknown|unidentified|bilinmeyen)(?:[\s_-]+.*|\d+)?$/.test(key) ||
    genericSpeakerRoles.has(key.replace(/[\s_-]*\d+$/, '')) ||
    genericRoleSuffixPattern.test(key);
}

export function shouldTreatOverlapAsSameSpeaker(
  a: Pick<ScheduleGroup, 'speaker' | 'clusterId' | 'start' | 'end'>,
  b: Pick<ScheduleGroup, 'speaker' | 'clusterId' | 'start' | 'end'>,
  overlapSec: number
): boolean {
  const label = a.speaker.trim().toLowerCase();
  if (!label || label !== b.speaker.trim().toLowerCase()) return false;
  if (!isGenericSpeakerLabel(label)) return true;
  if (a.clusterId && b.clusterId && a.clusterId !== b.clusterId) return false;
  return !(overlapSec >= 0.6 - 1e-9 && a.end - a.start >= 0.8 - 1e-9 && b.end - b.start >= 0.8 - 1e-9);
}

interface KeepOriginalRange {
  segmentIds: string[];
  clipStart: number;
  clipEnd: number;
  volume: number;
}

export function mergeKeepOriginalSegments(
  segments: ReadonlyArray<Pick<SynthesizeDubRequest['segments'][number], 'id' | 'start' | 'end' | 'translatedText' | 'volume'>>,
  vocalDur: number
): KeepOriginalRange[] {
  const clamp = (sec: number) => Math.max(0, vocalDur > 0 ? Math.min(vocalDur, sec) : sec);
  const dubbedSpeech = segments
    .filter((seg) => seg.translatedText.trim().length > 0 && !isKeepOriginalText(seg.translatedText) && seg.end > seg.start)
    .map((seg) => ({ start: clamp(seg.start), end: clamp(seg.end) }))
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const subtractSpeech = (start: number, end: number): Array<{ start: number; end: number }> => {
    let pieces = [{ start, end }];
    for (const speech of dubbedSpeech) {
      if (speech.start >= end) break;
      if (speech.end <= start) continue;
      const nextPieces: Array<{ start: number; end: number }> = [];
      for (const piece of pieces) {
        if (speech.end <= piece.start || speech.start >= piece.end) {
          nextPieces.push(piece);
          continue;
        }
        if (speech.start > piece.start) {
          nextPieces.push({ start: piece.start, end: speech.start });
        }
        if (speech.end < piece.end) {
          nextPieces.push({ start: speech.end, end: piece.end });
        }
      }
      pieces = nextPieces;
      if (!pieces.length) break;
    }
    return pieces.filter((piece) => piece.end - piece.start >= 0.08 - 1e-9);
  };

  const ranges: KeepOriginalRange[] = [];
  for (const seg of segments) {
    if (!isKeepOriginalText(seg.translatedText) || seg.end - seg.start < 0.08 - 1e-9) continue;
    const clipStart = clamp(seg.start);
    const clipEnd = clamp(seg.end);
    if (!Number.isFinite(clipEnd - clipStart) || clipEnd <= clipStart) continue;
    const volume = typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1;
    for (const piece of subtractSpeech(clipStart, clipEnd)) {
      ranges.push({
        segmentIds: [seg.id], clipStart: piece.start, clipEnd: piece.end, volume
      });
    }
  }
  ranges.sort((a, b) => a.clipStart - b.clipStart);
  const merged: KeepOriginalRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.clipStart <= previous.clipEnd + 0.06 + 1e-9) {
      previous.segmentIds.push(...range.segmentIds);
      previous.clipEnd = Math.max(previous.clipEnd, range.clipEnd);
      previous.volume = Math.max(previous.volume, range.volume);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

export function detectShortWordTtsAnomaly({ cleanText, rawDurationSec, wordTimings }: {
  cleanText: string;
  rawDurationSec: number;
  wordTimings?: TtsWordTiming[];
}): 'extra-words' | 'long-span' | 'duration-bloat' | undefined {
  if (!cleanText || cleanText.length > 12) return undefined;
  const expectedMaxDur = Math.max(1.35, cleanText.length * 0.18 + 0.65);
  if (wordTimings?.length) {
    const expectedWordCount = cleanText.trim().split(/\s+/).length;
    if (wordTimings.length > expectedWordCount + 2) return 'extra-words';
    if (wordTimings[wordTimings.length - 1].end - wordTimings[0].start > expectedMaxDur * 1.45) return 'long-span';
  } else if (rawDurationSec > expectedMaxDur * 1.55) {
    return 'duration-bloat';
  }
  return undefined;
}

export function detectTtsWordCoverageAnomaly({ cleanText, wordTimings }: {
  cleanText: string;
  wordTimings?: TtsWordTiming[];
}): 'low-word-coverage' | 'foreign-language-leak' | undefined {
  if (!wordTimings?.length) return undefined;
  if (!cjkSpeechScript.test(cleanText) && wordTimings.some(({ word }) => cjkSpeechScript.test(word))) {
    return 'foreign-language-leak';
  }
  const expected = tokenizeComparableWords(cleanText);
  const got = wordTimings.flatMap((w) => tokenizeComparableWords(w.word));
  const matchesPrefix = (a: string, b: string) => a === b || (a.length >= 3 && b.startsWith(a.slice(0, 3)));
  if (expected.length === 1 && expected[0].length >= 3 && got.length > 0) {
    const token = expected[0];
    for (let i = 0; i <= token.length - 3; i++) {
      const substring = token.slice(i, i + 3);
      if (got.some((word) => word.includes(substring))) return undefined;
    }
    return 'low-word-coverage';
  }
  if (expected.length >= 2 && expected.length <= 3 && got.length >= 2) {
    return expected.some((token) => got.some((word) => matchesPrefix(token, word)))
      ? undefined : 'low-word-coverage';
  }
  if (expected.length < 4) return undefined;
  if (got.length === 0) return 'low-word-coverage';

  const bag = new Map<string, number>();
  for (const token of got) bag.set(token, (bag.get(token) || 0) + 1);
  let matched = 0;
  for (const token of expected) {
    const count = bag.get(token) || 0;
    if (count > 0) {
      matched++;
      bag.set(token, count - 1);
    }
  }
  return matched / expected.length < 0.6 ? 'low-word-coverage' : undefined;
}

export function computePcmRmsDb(pcm16le: Buffer): number {
  const sampleCount = Math.floor(pcm16le.length / 2);
  if (sampleCount <= 0) return -100;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcm16le.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  return rms > 1e-6 ? 20 * Math.log10(rms) : -100;
}

export function collectOverlappingPartialDubIds(
  allSegments: ReadonlyArray<{ id: string; start: number; end: number }>,
  initialTargetIds: ReadonlySet<string>,
  padBeforeSec = 0.05,
  padAfterSec = 0.08
): Set<string> {
  const expanded = new Set(initialTargetIds);
  const overlapOnly = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    const windows = allSegments
      .filter((s) => expanded.has(s.id))
      .map((s) => ({ start: s.start - padBeforeSec, end: s.end + padAfterSec }));
    for (const seg of allSegments) {
      if (expanded.has(seg.id)) continue;
      if (windows.some((w) => seg.start < w.end && seg.end > w.start)) {
        expanded.add(seg.id);
        overlapOnly.add(seg.id);
        changed = true;
      }
    }
  }
  return overlapOnly;
}

export function computeGroupInputFingerprint(
  segments: ReadonlyArray<DubSegment>,
  refHash?: string,
  effectiveStyle?: string
): string {
  const baseStyle = segments[0]?.speakingStyle?.trim() ?? '';
  return crypto.createHash('sha256').update(JSON.stringify([
    segments.map((s) => [
      s.id, s.translatedText, s.speaker, s.voice, s.speakingStyle, s.forceInstructions,
      s.volume, Math.round(s.start * 100), Math.round(s.end * 100)
    ]),
    refHash,
    ...(effectiveStyle !== undefined && effectiveStyle !== baseStyle ? [effectiveStyle] : [])
  ])).digest('hex');
}

function auditReviewReason(trace?: DubMixTrace): string | undefined {
  if (trace?.voiceIdentityDrift) return 'voice-identity-drift';
  if (trace?.asrReason) return trace.asrReason;
  if (trace?.acceptReason === 'fallback_anomalous') return trace.acceptReason;
  if (trace?.tailWordRetentionRatio !== undefined && trace.tailWordRetentionRatio < 0.70) {
    return 'low-tail-word-retention';
  }
  return undefined;
}

export function planSmartPartialRebuild({
  previousGroups, currentSegments, currentFingerprintsByGroupId, explicitTargetIds,
  includeReviewFlagged = true, explicitTargetsOnly = false
}: {
  previousGroups: ReadonlyArray<DubMixGroup>;
  currentSegments: ReadonlyArray<{ id: string; start: number; end: number }>;
  currentFingerprintsByGroupId: Readonly<Record<string, string | undefined>>;
  explicitTargetIds?: Iterable<string>;
  includeReviewFlagged?: boolean;
  explicitTargetsOnly?: boolean;
}): {
  affectedSegmentIds: string[];
  affectedGroupIds: string[];
  retainedGroups: DubMixGroup[];
  reasonBySegmentId: Record<string, string>;
} {
  const reasons = new Map<string, string>();
  const segmentIds = new Set(currentSegments.map((segment) => segment.id));
  const previousIds = new Set(previousGroups.flatMap((group) => group.segmentIds));
  const add = (id: string, reason: string) => {
    if (!reasons.has(id)) reasons.set(id, reason);
  };
  for (const id of explicitTargetIds ?? []) {
    if (segmentIds.has(id) || previousIds.has(id)) add(id, 'explicit-target');
  }
  for (const group of explicitTargetsOnly ? [] : previousGroups) {
    const currentFingerprint = currentFingerprintsByGroupId[group.groupId];
    const changed = group.segmentIds.some((id) => !segmentIds.has(id)) ||
      (currentFingerprint !== undefined && group.inputFingerprint !== undefined &&
        group.inputFingerprint !== currentFingerprint);
    const auditReason = includeReviewFlagged && !group.judgeAccepted && (group.needsReview
      ? group.reviewReason || 'needs-review' : auditReviewReason(group.trace));
    const reason = changed ? 'input-changed' : auditReason;
    if (reason) group.segmentIds.forEach((id) => add(id, reason));
  }
  if (explicitTargetIds === undefined && !explicitTargetsOnly) {
    for (const id of segmentIds) {
      if (!previousIds.has(id)) add(id, 'new-segment');
    }
  }

  // Both the old rendered windows and the current subtitles can intersect a mute window.
  const timeline = [...currentSegments, ...previousGroups.flatMap((group) =>
    group.segmentIds.map((id) => ({ id, start: group.playStart, end: group.playEnd }))
  )];
  let priorSize: number;
  do {
    priorSize = reasons.size;
    for (const group of previousGroups) {
      if (group.segmentIds.some((id) => reasons.has(id))) {
        group.segmentIds.forEach((id) => add(id, 'group-member'));
      }
    }
    const neighbors = collectOverlappingPartialDubIds(timeline, new Set(reasons.keys()));
    neighbors.forEach((id) => add(id, 'overlapping-neighbor'));
  } while (priorSize < reasons.size);

  const affectedGroupIds = new Set(previousGroups
    .filter((group) => group.segmentIds.some((id) => reasons.has(id)))
    .map((group) => group.groupId));
  for (const id of reasons.keys()) {
    if (!previousIds.has(id)) affectedGroupIds.add(id);
  }
  return {
    affectedSegmentIds: [...reasons.keys()],
    affectedGroupIds: [...affectedGroupIds],
    retainedGroups: previousGroups.filter((group) => !affectedGroupIds.has(group.groupId)),
    reasonBySegmentId: Object.fromEntries(reasons)
  };
}

export function estimateSmartPartialRebuild({
  affectedGroups, cachedGroupIds, avgSecPerGroup = 3, usdPer1kChars = 0
}: {
  affectedGroups: ReadonlyArray<{ groupId: string; text: string }>;
  cachedGroupIds: Iterable<string>;
  avgSecPerGroup?: number;
  usdPer1kChars?: number;
}): SmartPartialRebuildEstimate {
  const cachedIds = new Set(cachedGroupIds);
  const uncached = affectedGroups.filter((group) => !cachedIds.has(group.groupId));
  const estimatedChars = uncached.reduce((total, group) => total + group.text.length, 0);
  return {
    totalAffectedGroups: affectedGroups.length,
    cachedGroups: affectedGroups.length - uncached.length,
    groupsToSynthesize: uncached.length,
    estimatedChars,
    estimatedDurationSec: uncached.length * avgSecPerGroup,
    estimatedCostUsd: (estimatedChars / 1000) * usdPer1kChars
  };
}

function isReusableDubFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    return Boolean(stat?.isFile() && stat.size >= 1024);
  } catch {
    return false;
  }
}

export function readDubCheckpoint(checkpointPath: string): DubCheckpoint {
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(checkpointPath, 'utf-8'));
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
    return Object.fromEntries(Object.entries(entries).filter(([, entry]) =>
      entry && typeof entry.inputFingerprint === 'string' && typeof entry.filePath === 'string' &&
      Number.isFinite(entry.rawDurationSec) && entry.rawDurationSec > 0 &&
      (entry.segmentIds === undefined || isSegmentIdArray(entry.segmentIds)) &&
      (entry.wordTimings === undefined || (Array.isArray(entry.wordTimings) && entry.wordTimings.every(
        (word: TtsWordTiming) => word && typeof word.word === 'string' && Number.isFinite(word.start) && Number.isFinite(word.end)
      )))
    ));
  } catch {
    return {};
  }
}

export function writeDubCheckpoint(checkpointPath: string, entries: DubCheckpoint): void {
  writeTextAtomically(checkpointPath, JSON.stringify(entries));
}

export function clearDubCheckpoint(checkpointPath: string): void {
  fs.rmSync(checkpointPath, { force: true });
}

export function getResumableDubClip(
  entries: DubCheckpoint, groupId: string, inputFingerprint: string
): DubCheckpointEntry | undefined {
  const entry = Object.hasOwn(entries, groupId) ? entries[groupId] : undefined;
  return entry?.inputFingerprint === inputFingerprint && isReusableDubFile(entry.filePath) ? entry : undefined;
}

export function recoverPreviousDubClip<T extends DubCheckpointEntry>(
  ...candidates: Array<T | undefined>
): { clip: T; needsReview: true; reviewReason: 'tts-error-kept-previous' } | undefined {
  const clip = candidates.find((entry) =>
    entry && !auditReviewReason(entry.trace) && isReusableDubFile(entry.filePath)
  );
  return clip ? { clip, needsReview: true, reviewReason: 'tts-error-kept-previous' } : undefined;
}

function sameSegmentIds(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return Boolean(a && a.length === b.length && a.every((id, index) => id === b[index]));
}

function checkpointFingerprint(inputFingerprint: string, ttsCacheKey: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([inputFingerprint, ttsCacheKey])).digest('hex');
}

function resumeTtsClip(entry: DubCheckpointEntry): TtsClip {
  return {
    ...entry,
    fallbackUsed: entry.fallbackUsed ?? false,
    wordTimings: entry.wordTimings ?? readTtsWordTimings(entry.filePath)
  };
}

function withDubReview(fit: DubFitInfo, trace?: DubMixTrace, recoveryReason?: string): DubFitInfo {
  if (fit.judgeAccepted || fit.needsReview) return fit;
  const reviewReason = recoveryReason ?? auditReviewReason(withTailRetentionTrace(trace, fit)) ??
    (fit.status === 'clipped' ? 'clip-trimmed' : undefined);
  return reviewReason ? { ...fit, needsReview: true, reviewReason } : fit;
}

export function isAbruptTailRmsDb(tailRmsDb: number): boolean {
  return Number.isFinite(tailRmsDb) && tailRmsDb > -25;
}

export function getTtsTrimWindow(
  rawDurationSec: number,
  words?: TtsWordTiming[],
  expectedText?: string
): {
  trimStart: number;
  trimEnd: number;
  wordTimings: TtsWordTiming[];
} | undefined {
  if (!words?.length || !Number.isFinite(rawDurationSec) || rawDurationSec <= 0) return undefined;
  const firstWordStart = words[0].start;
  const lastWordEnd = words[words.length - 1].end;

  // Never amputate the start or end of a clip when TTS word_timings dropped the first or last expected word.
  const expected = expectedText ? tokenizeComparableWords(expectedText) : [];
  const firstTokens = tokenizeComparableWords(words[0].word);
  const lastTokens = tokenizeComparableWords(words[words.length - 1].word);
  const canTrimStart = expected.length === 0 || (firstTokens.length > 0 && firstTokens[0] === expected[0]);
  const canTrimEnd =
    expected.length === 0 || (lastTokens.length > 0 && lastTokens[lastTokens.length - 1] === expected[expected.length - 1]);

  const trimStart = canTrimStart && firstWordStart > 0.08 ? Math.max(0, firstWordStart - 0.04) : 0;
  const trimEnd = canTrimEnd && rawDurationSec - lastWordEnd > 0.22 ? Math.min(rawDurationSec, lastWordEnd + 0.12) : rawDurationSec;
  if (trimStart <= 0 && trimEnd >= rawDurationSec) return undefined;
  if (trimEnd - trimStart < 0.15 || firstWordStart >= trimEnd) return undefined;
  const wordTimings = words.map(({ word, start, end }) => ({
    word,
    start: Math.max(0, start - trimStart),
    end: Math.max(0, end - trimStart)
  }));
  return { trimStart, trimEnd, wordTimings };
}

export function evaluateTailWordRetention(
  words: readonly TtsWordTiming[] | undefined,
  tempo: number,
  limitSec: number
): { retentionRatio: number; clippedWordCount: number; fittedWords?: TtsWordTiming[] } {
  let retentionRatio = 1;
  let clippedWordCount = 0;
  const fittedWords: TtsWordTiming[] = [];
  for (const { word, start, end } of words ?? []) {
    const wStart = start / tempo;
    const wEnd = end / tempo;
    const wDur = wEnd - wStart;
    if (wStart >= limitSec) {
      retentionRatio = 0;
      clippedWordCount++;
      continue;
    }
    if (wEnd > limitSec) {
      const kept = Math.max(0, limitSec - wStart);
      const ratio = wDur > 0 ? kept / wDur : 1;
      retentionRatio = Math.min(retentionRatio, ratio);
      if (kept < 0.06 - 1e-9 || ratio < 0.65 - 1e-9) {
        clippedWordCount++;
        continue;
      }
    }
    if (wDur > 0) fittedWords.push({ word, start: wStart, end: Math.min(limitSec, wEnd) });
  }
  return { retentionRatio, clippedWordCount, fittedWords: fittedWords.length ? fittedWords : undefined };
}

function fitWordTimings(
  words: TtsWordTiming[] | undefined,
  tempo: number,
  rawDurationSec: number,
  maxDurationSec: number | undefined,
  totalTempo: number,
  trimmedSec: number | undefined
): DubFitInfo {
  const { retentionRatio, clippedWordCount, fittedWords } =
    evaluateTailWordRetention(words, tempo, Math.min(maxDurationSec ?? Infinity, rawDurationSec / tempo));
  return {
    status: maxDurationSec !== undefined || retentionRatio < 0.70 - 1e-9 || clippedWordCount > 0
      ? 'clipped' : totalTempo > 1.25 ? 'sped' : 'fit',
    tempo: totalTempo,
    trimmedSec,
    wordTimings: fittedWords,
    tailWordRetentionRatio: words?.length ? retentionRatio : undefined
  };
}

function fitClipTail({ words, rawDurationSec, effectiveDurationSec, slotSec, tempo, ttsFactor, maxAtempo, maxDurationSec }: {
  words?: TtsWordTiming[];
  rawDurationSec: number;
  effectiveDurationSec: number;
  slotSec: number;
  tempo: number;
  ttsFactor: number;
  maxAtempo: number;
  maxDurationSec?: number;
}) {
  const lastWordEnd = words?.reduce((latest, { end }) => Math.max(latest, end), 0) ?? 0;
  const slotRetention = evaluateTailWordRetention(words, tempo, Math.min(slotSec, rawDurationSec / tempo));
  const tailAtRisk = slotRetention.retentionRatio < 0.70 - 1e-9 || slotRetention.clippedWordCount > 0;
  let cutOnlySilence = false;
  if ((maxDurationSec !== undefined || tailAtRisk) && lastWordEnd <= rawDurationSec) {
    // Use the same precision as the FFmpeg atempo filter and keep a little room for the final phoneme.
    const speechEnd = lastWordEnd ? Math.min(rawDurationSec, lastWordEnd + 0.02) : effectiveDurationSec;
    const requiredTempo = Math.ceil(Math.max(1.011, speechEnd / slotSec) * 1000 - 1e-9) / 1000;
    if (requiredTempo <= maxAtempo && requiredTempo * ttsFactor <= 1.28 + 1e-9) {
      tempo = requiredTempo;
      maxDurationSec = effectiveDurationSec / tempo > slotSec ? slotSec : undefined;
      cutOnlySilence = maxDurationSec !== undefined && lastWordEnd > 0;
    } else if (tailAtRisk && effectiveDurationSec / tempo > slotSec) {
      maxDurationSec ??= slotSec;
    }
  }
  const durationSec = Math.min(maxDurationSec ?? Infinity, effectiveDurationSec / tempo);
  const totalTempo = Math.round(tempo * ttsFactor * 100) / 100;
  const trimmedSec = maxDurationSec === undefined ? undefined
    : Math.max(0, Math.round((effectiveDurationSec / tempo - maxDurationSec) * 100) / 100);
  const fit = fitWordTimings(words, tempo, rawDurationSec, maxDurationSec, totalTempo, trimmedSec);
  if (cutOnlySilence && (fit.tailWordRetentionRatio ?? 0) >= 1 - 1e-9) {
    fit.status = totalTempo > 1.25 ? 'sped' : 'fit';
  }
  return { tempo, maxDurationSec, durationSec, fit };
}

function withTailRetentionTrace(trace: DubMixTrace | undefined, fit: DubFitInfo): DubMixTrace | undefined {
  const tailWordRetentionRatio = fit.tailWordRetentionRatio;
  return tailWordRetentionRatio === undefined ? trace : { ...trace, tailWordRetentionRatio };
}

function isShortDubLine(text: string, duration: number): boolean {
  return duration <= 1.5 || tokenizeComparableWords(text).length <= 3;
}

function normalizeComparableWord(raw: string): string {
  return raw
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .toLocaleLowerCase('tr-TR');
}

function tokenizeComparableWords(text: string): string[] {
  return stripInlineAudioTags(text)
    .split(/\s+/)
    .map(normalizeComparableWord)
    .filter((token) => token.length > 0);
}

/**
 * Splits a grouped multi-segment TTS clip at sentence/segment boundaries using TTS word_timings
 * so each sub-segment lands on its original start timestamp with natural instrumental silence in between.
 * Returns undefined when timings are missing, misaligned, or splitting adds no alignment benefit.
 */
export function planGroupedClipSplits(params: {
  segments: GroupSegmentSpan[];
  rawDurationSec: number;
  wordTimings?: TtsWordTiming[];
  groupStartSec: number;
  hardCeilingSec: number;
  maxTtsSpeed: number;
  appliedTtsSpeed?: number;
  adjacentFadeSec: number;
}): PlannedClipSplit[] | undefined {
  const { segments, rawDurationSec, wordTimings, groupStartSec, hardCeilingSec, maxTtsSpeed, appliedTtsSpeed, adjacentFadeSec } = params;
  if (segments.length < 2 || !wordTimings?.length || !Number.isFinite(rawDurationSec) || rawDurationSec <= 0) {
    return undefined;
  }

  const segWords = segments.map((seg) => tokenizeComparableWords(seg.text));
  if (segWords.some((words) => words.length === 0)) return undefined;

  const timings = wordTimings
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .map((w) => ({ ...w, token: normalizeComparableWord(w.word) }))
    .filter((w) => w.token.length > 0);
  if (timings.length < segments.length) return undefined;

  // Locate the last word index in `timings` for each sub-segment (except the last, which runs to the end).
  const totalExpected = segWords.reduce((sum, words) => sum + words.length, 0);
  const boundaryEndIndices: number[] = [];

  if (timings.length === totalExpected) {
    let cursor = 0;
    for (let i = 0; i < segWords.length - 1; i++) {
      cursor += segWords[i].length;
      boundaryEndIndices.push(cursor - 1);
    }
  } else {
    // Allow small ±2 token drift (e.g. hyphenated words) ONLY when boundary word tokens match verbatim.
    let expectedCursor = 0;
    let prevBoundary = -1;
    for (let i = 0; i < segWords.length - 1; i++) {
      expectedCursor += segWords[i].length;
      const expectedEnd = expectedCursor - 1;
      const prevToken = segWords[i][segWords[i].length - 1];
      const nextToken = segWords[i + 1][0];
      const minIdx = Math.max(prevBoundary + 1, expectedEnd - 2);
      const maxIdx = Math.min(timings.length - 2, expectedEnd + 2);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let idx = minIdx; idx <= maxIdx; idx++) {
        if (timings[idx].token === prevToken && timings[idx + 1].token === nextToken) {
          const dist = Math.abs(idx - expectedEnd);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        }
      }
      if (bestIdx < 0) return undefined;
      boundaryEndIndices.push(bestIdx);
      prevBoundary = bestIdx;
    }
  }

  // Convert word boundaries into clean audio slice windows [sourceStartSec, sourceEndSec].
  const slices: Array<{ sourceStartSec: number; sourceEndSec: number; words: TtsWordTiming[] }> = [];
  let sliceStart = 0;
  let wordStartIdx = 0;

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    let sliceEnd = rawDurationSec;
    let nextSliceStart = rawDurationSec;
    const wordEndIdx = isLast ? timings.length - 1 : boundaryEndIndices[i];

    if (!isLast) {
      const prevWordEnd = timings[wordEndIdx].end;
      const nextWordStart = timings[wordEndIdx + 1].start;
      if (nextWordStart < prevWordEnd - 0.05) return undefined; // inverted/overlapping timings
      if (nextWordStart > prevWordEnd) {
        const mid = (prevWordEnd + nextWordStart) / 2;
        sliceEnd = Math.min(mid, prevWordEnd + 0.06);
        nextSliceStart = Math.max(mid, nextWordStart - 0.04);
      } else {
        sliceEnd = prevWordEnd;
        nextSliceStart = Math.max(prevWordEnd, nextWordStart);
      }
    }

    sliceEnd = Math.min(rawDurationSec, Math.max(sliceStart, sliceEnd));
    if (sliceEnd - sliceStart < 0.12) return undefined;

    const sliceWords = timings
      .slice(wordStartIdx, wordEndIdx + 1)
      .map(({ word, start, end }) => ({
        word,
        start: Math.max(0, start - sliceStart),
        end: Math.max(0, end - sliceStart)
      }))
      .filter(({ start, end }) => end > start);

    slices.push({ sourceStartSec: sliceStart, sourceEndSec: sliceEnd, words: sliceWords });
    sliceStart = Math.min(rawDurationSec, Math.max(sliceEnd, nextSliceStart));
    wordStartIdx = wordEndIdx + 1;
  }

  // Only split when re-timing meaningfully improves alignment (>= 80ms drift on at least one sub-segment).
  const needsRetiming = slices.some(
    (slice, i) => i > 0 && Math.abs(groupStartSec + slice.sourceStartSec - segments[i].start) >= 0.08
  );
  if (!needsRetiming) return undefined;

  const { appliedTtsSpeed: ttsFactor, maxAtempo, softMaxAtempo: softMaxTempo } =
    computeRemainingTempoBudget(maxTtsSpeed, appliedTtsSpeed);
  const gentleSplitTempo = Math.min(1.15, softMaxTempo);
  const planned: PlannedClipSplit[] = [];
  let prevEndSec = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const slice = slices[i];
    const isLast = i === segments.length - 1;
    const subRawDur = slice.sourceEndSec - slice.sourceStartSec;
    const startSec = i === 0 ? groupStartSec : Math.max(seg.start, prevEndSec + 0.04);

    const remainingRaw = slices
      .slice(i + 1)
      .reduce((sum, s) => sum + (s.sourceEndSec - s.sourceStartSec) + 0.04, 0);
    const maxAllowedEnd = isLast
      ? hardCeilingSec
      : Math.max(startSec + 0.25, hardCeilingSec - remainingRaw / softMaxTempo);
    const preferredEnd = isLast
      ? Math.min(hardCeilingSec, Math.max(seg.end, startSec + subRawDur))
      : Math.min(maxAllowedEnd, Math.max(startSec + 0.25, segments[i + 1].start - 0.04));

    const maxSlotDur = Math.max(0.25, maxAllowedEnd - startSec);
    const preferredSlotDur = Math.max(0.25, preferredEnd - startSec);

    let tempo = 1;
    let maxDurationSec: number | undefined;
    let finalDur = subRawDur;

    if (subRawDur <= preferredSlotDur) {
      tempo = 1;
      finalDur = subRawDur;
    } else if (!isLast && subRawDur <= maxSlotDur) {
      // Gently speed up toward next segment's start (<=1.15x) before letting next segment shift slightly.
      tempo = Math.min(gentleSplitTempo, Math.max(1.02, subRawDur / preferredSlotDur));
      finalDur = subRawDur / tempo;
    } else if (subRawDur <= maxSlotDur * softMaxTempo) {
      tempo = Math.min(softMaxTempo, Math.max(1.02, subRawDur / maxSlotDur));
      finalDur = subRawDur / tempo;
    } else {
      tempo = maxAtempo;
      finalDur = Math.min(maxSlotDur, subRawDur / tempo);
      if (subRawDur / tempo > maxSlotDur + 0.04) {
        maxDurationSec = maxSlotDur;
      }
    }

    const fitted = fitClipTail({
      words: slice.words, rawDurationSec: subRawDur, effectiveDurationSec: subRawDur,
      slotSec: maxSlotDur, tempo, ttsFactor, maxAtempo, maxDurationSec
    });
    ({ tempo, maxDurationSec, durationSec: finalDur } = fitted);

    planned.push({
      segmentId: seg.id,
      startSec,
      sourceStartSec: slice.sourceStartSec,
      sourceEndSec: slice.sourceEndSec,
      tempo,
      maxDurationSec,
      effectiveDurationSec: finalDur,
      fadeInSec: i === 0 ? 0.018 : 0.015,
      fadeOutSec: maxDurationSec || !isLast ? Math.min(adjacentFadeSec, 0.025) : 0.045,
      fit: fitted.fit
    });
    prevEndSec = startSec + finalDur;
  }

  // Guard: never accept a split that causes clipping when the unsplit group fit cleanly.
  const unsplitFitsCleanly = groupStartSec + rawDurationSec / softMaxTempo <= hardCeilingSec + 0.04;
  const unsplitTail = evaluateTailWordRetention(wordTimings, softMaxTempo, hardCeilingSec - groupStartSec);
  if (unsplitFitsCleanly && unsplitTail.clippedWordCount === 0 && unsplitTail.retentionRatio >= 0.70 &&
      planned.some((p) => p.fit.status === 'clipped')) {
    return undefined;
  }

  return planned;
}

export function computeRemainingTempoBudget(maxTotalSpeed: number, appliedTtsSpeed?: number): {
  appliedTtsSpeed: number;
  maxAtempo: number;
  softMaxAtempo: number;
} {
  const safeMax = Number.isFinite(maxTotalSpeed) && maxTotalSpeed >= 1 ? maxTotalSpeed : 1.38;
  const tts = Number.isFinite(appliedTtsSpeed) && (appliedTtsSpeed ?? 1) > 1 ? appliedTtsSpeed! : 1;
  const maxAtempo = Math.max(1, Math.round((safeMax / tts) * 1000) / 1000);
  const softCeiling = Math.min(1.38, safeMax);
  const softMaxAtempo = Math.max(1, Math.min(maxAtempo, Math.round((softCeiling / tts) * 1000) / 1000));
  return { appliedTtsSpeed: tts, maxAtempo, softMaxAtempo };
}

export function estimateTtsSpeed(
  cleanText: string,
  charsPerSec: number,
  hardSlotDur: number,
  supportsSpeed: boolean,
  maxTotalSpeed = 1.38
): number | undefined {
  if (!supportsSpeed || !Number.isFinite(hardSlotDur) || hardSlotDur <= 0 || !Number.isFinite(charsPerSec) || charsPerSec <= 0) {
    return undefined;
  }
  const cap = Math.max(1, Math.min(1.22, Number.isFinite(maxTotalSpeed) ? maxTotalSpeed : 1.22));
  const ratio = cleanText.length / charsPerSec / hardSlotDur;
  return ratio > 1.04 && cap > 1.04 ? Math.round(Math.min(cap, ratio) * 100) / 100 : undefined;
}

export class AudioMixService {
  constructor(
    private readonly ctx: DubbingContext,
    private readonly deps: AudioMixDeps,
    private readonly sttService = new SttService()
  ) {}

  private createJobAsrVerifier(settings: StudioSettings['dubbing'], workDir: string, signal: AbortSignal, targetLang = 'tr') {
    if (settings.asrVerification === 'off') return undefined;
    return this.sttService.createClipVerifier({
      engine: settings.sttEngine, model: settings.sttModel, openrouterSttModel: settings.openrouterSttModel,
      targetLang, workDir, signal
    });
  }

  private saveDubClip(
    checkpointPath: string,
    groupId: string,
    inputFingerprint: string,
    segmentIds: string[],
    clip: TtsClip,
    temporaryClips: Set<string>,
    signal: AbortSignal
  ): DubCheckpointEntry {
    signal.throwIfAborted();
    let filePath = clip.filePath;
    if (temporaryClips.has(filePath)) {
      const durablePath = path.join(path.dirname(checkpointPath), `dub_clip_${crypto.randomUUID()}.mp3`);
      fs.copyFileSync(filePath, durablePath);
      filePath = durablePath;
    }
    const entry = { ...clip, inputFingerprint, segmentIds, filePath };
    writeDubCheckpoint(checkpointPath, { ...readDubCheckpoint(checkpointPath), [groupId]: entry });
    return entry;
  }

  private attachDubClipMetadata(
    clip: ScheduledClip,
    inputFingerprint: string,
    sourceSegmentIds: string[],
    entry: DubCheckpointEntry,
    previous?: LastGoodDubClip,
    recoveryReason?: string
  ): ScheduledClip {
    const fit = withDubReview(clip.fit, clip.trace, recoveryReason);
    return {
      ...clip, fit, inputFingerprint, sourceSegmentIds,
      lastGoodClip: fit.needsReview && !recoveryReason ? previous : {
        ...entry,
        sourceStartSec: clip.sourceStartSec, sourceEndSec: clip.sourceEndSec,
        tempo: clip.tempo, maxDurationSec: clip.maxDurationSec, volume: clip.volume, fit
      }
    };
  }

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    if (req.sourceFilePath !== undefined) requireSourceMedia(req.sourceFilePath);
    const timeline = [...req.segments].sort((a, b) => a.start - b.start || a.end - b.end);
    const rawTargets = timeline.filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText));
    if (rawTargets.length === 0) {
      throw new Error('Dublaj üretmek için önce çevrilmiş altyazı segmentleri gerekir.');
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    const temporaryClips = new Set<string>();
    let camWorker: PersistentCamVoiceWorker | null = null;
    let asrVerifier: AsrClipVerifier | undefined;
    let inlineJudge: InlineAudioJudgeJob | undefined;

    try {
      this.ctx.gptService.setActiveUsageContext({
        projectId: req.projectId,
        projectName: req.projectName,
        ttsOpOverride: 'tts'
      });
      const workDir = this.ctx.getProjectSubDir(req.projectId, 'dubs');
      const cacheDir = this.ctx.getSharedTtsCacheDir();
      const checkpointPath = path.join(workDir, 'dub-checkpoint.json');
      const checkpoint = readDubCheckpoint(checkpointPath);
      const previousGroups = this.readPreviousDubManifest(workDir, req.existingDubTrackPath);

      const studio = ConfigService.getStudioSettings();
      const { isFreeModel, isOpenRouter, cacheSalt } = this.ctx.gptService.getActiveTtsSignature();
      const uvrVocalPath = this.deps.findCachedUvrVocalPath(req.projectId);
      const cleanVocalPath =
        uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
      const judgeMode = studio.dubbing.audioJudgeMode ?? 'decision-hybrid';
      const judgeVocalPath = req.vocalPath && fs.existsSync(req.vocalPath) ? req.vocalPath : cleanVocalPath;
      if (judgeMode !== 'off') {
        inlineJudge = new InlineAudioJudgeJob({
          audioJudgeMode: judgeMode, vocalPath: judgeVocalPath, signal,
          projectId: req.projectId, projectName: req.projectName, targetLang: req.targetLang
        });
      }
      const prosodySourcePath = cleanVocalPath || (req.sourceFilePath && fs.existsSync(req.sourceFilePath) ? req.sourceFilePath : undefined);
      const prosodyEmotionById = prosodySourcePath && !signal.aborted
        ? await enrichSegmentsWithProsodyAndEmotion({
            audioPath: prosodySourcePath,
            segments: timeline.map((seg) => ({
              id: seg.id,
              start: seg.start,
              end: seg.end,
              text: seg.originalText || seg.translatedText,
              speaker: seg.speaker,
              prosodyHint: seg.prosodyHint,
              audioEmotion: seg.audioEmotion
            })),
            settings: studio.diarization,
            workDir: this.ctx.getSpeakerModelsDir?.(),
            signal,
            usageContext: { projectId: req.projectId, projectName: req.projectName }
          })
        : new Map<string, { prosodyHint?: string; audioEmotion?: string }>();
      const enrichedTimeline = timeline.map((seg) => {
        const pe = prosodyEmotionById.get(seg.id);
        return {
          ...seg,
          ...(pe?.prosodyHint ? { prosodyHint: pe.prosodyHint } : {}),
          ...(pe?.audioEmotion ? { audioEmotion: pe.audioEmotion } : {})
        };
      });
      const sceneEmotionMap = deriveSceneEmotionFlow(enrichedTimeline.map((seg) => ({ ...seg, text: seg.translatedText })));
      const enrichedRawTargets = enrichedTimeline.filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText));
      const rawById = new Map(enrichedRawTargets.map((segment) => [segment.id, segment]));
      const refSourcePath =
        studio.dubbing.ttsRefSource === 'original'
          ? req.sourceFilePath
          : cleanVocalPath || req.sourceFilePath;
      const refCap = await this.ctx.gptService.getActiveTtsReferenceCapability();
      const effectiveMaxRefs = refCap.supportsAudioReference
        ? Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount)
        : 0;
      const separatedSegmentClips = effectiveMaxRefs > 0 && refSourcePath && studio.speaker.overlapSeparation === 'mossformer2'
        ? await this.deps.overlapSeparation.separateOverlappingSegments({
            projectId: req.projectId, audioPath: refSourcePath, segments: req.segments, signal,
            onProgress: (label) => this.ctx.emitProgress('dub', label, 2)
          })
        : undefined;
      const modelsDir = studio.dubbing.voiceConsistencyCheck ? this.ctx.getSpeakerModelsDir?.() : undefined;
      camWorker = modelsDir ? new PersistentCamVoiceWorker(modelsDir) : null;
      const speakerRefMap =
        effectiveMaxRefs > 0 && !signal.aborted
          ? await this.deps.prepareSpeakerReferenceClips(
              req.projectId,
              refSourcePath,
              req.segments,
              effectiveMaxRefs,
              separatedSegmentClips,
              camWorker ? { embedFile: camWorker.embedFile.bind(camWorker) } : undefined
            )
          : new Map<string, string[]>();
      const fallbackRefsByGender = this.collectFallbackReferences(req.segments, speakerRefMap);
      const continuityMode = studio.dubbing.ttsRefMode === 'continuity-3ref';
      const concurrency = inlineJudge || continuityMode || isFreeModel || isOpenRouter ? 1 : 2;
      const paceDelayMs = isFreeModel ? 3200 : 0;

      // 1. Extract/load clean vocal (if UVR exists) or original audio waveform
      let origPeaks: number[] = [];
      let speechThreshold = 0.12;
      const totalDuration = Math.max(
        req.duration || 0,
        rawTargets[rawTargets.length - 1]?.end || 0
      );

      const waveSourcePath = cleanVocalPath || req.sourceFilePath;

      if (waveSourcePath && fs.existsSync(waveSourcePath)) {
        this.ctx.emitProgress(
          'dub',
          cleanVocalPath
            ? 'UVR vokal dalga formu analiz ediliyor ve SRT hizalanıyor...'
            : 'Orijinal ses dalga formu analiz ediliyor ve SRT hizalanıyor...',
          3
        );
        try {
          origPeaks = await this.deps.extractWaveform(waveSourcePath, 24000, totalDuration);
          if (origPeaks.length > 0) {
            speechThreshold = this.deps.computeSpeechThreshold(origPeaks);
          }
        } catch {
          origPeaks = [];
        }
      }

      // 1b. Pre-dub vocal waveform SRT snap: strip inflated SRT reading padding without breaking real overlaps
      const snapResult = this.deps.snapSegmentsToSpeechEnvelope
        ? this.deps.snapSegmentsToSpeechEnvelope(enrichedRawTargets, origPeaks, totalDuration, speechThreshold)
        : this.snapSegmentsToSpeechEnvelope(enrichedRawTargets, origPeaks, totalDuration, speechThreshold);
      const alignedTargets = snapResult.segments.sort((a, b) => a.start - b.start || a.end - b.end);

      // 2. Smart waveform-aware SRT merging: merge consecutive same-speaker lines ONLY when
      // there is no real speech pause/silence gap in the original waveform between them.
      const groups = this.buildWaveformAwareUtteranceGroups(
        alignedTargets,
        origPeaks,
        totalDuration,
        speechThreshold,
        enrichedTimeline,
        sceneEmotionMap
      );

      // Look up clips by their full synthesis configuration.
      const indexPath = path.join(cacheDir, 'text_index.json');
      let textIndex: Record<string, string> = {};
      try {
        if (fs.existsSync(indexPath)) {
          textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
        }
      } catch {
        textIndex = {};
      }
      const saveTextIndex = () => {
        try {
          fs.writeFileSync(indexPath, JSON.stringify(textIndex), 'utf-8');
        } catch {
          // ignore index write errors
        }
      };

      const synthesizedGroups: SynthesizedDubGroup[] = [];
      const initialScheduler = this.createClipScheduler(groups, origPeaks, totalDuration, speechThreshold, studio);
      const continuitySchedule = continuityMode ? initialScheduler.schedule : undefined;
      const continuityClips: ScheduledClip[] = [];
      const lastCleanTrDubRef = new Map<string, CleanDubReference>();
      const anchorCountBySpeaker = new Map<string, number>();
      const backgroundJudgments: Array<{
        inspected: ReturnType<InlineAudioJudgeJob['enqueue']>;
        apply: () => Promise<void>;
      }> = [];
      const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;
      const renderedClips = new WeakMap<ScheduledClip, Promise<{ filePath: string; durationSec: number }>>();
      const renderClip = (clip: ScheduledClip) => {
        let rendered = renderedClips.get(clip);
        if (!rendered) {
          rendered = this.prepareMixClips([clip], workDir, temporaryClips, signal).then(([audio]) =>
            ({ filePath: audio.filePath, durationSec: audio.durationSec }));
          renderedClips.set(clip, rendered);
        }
        return rendered;
      };
      const voiceConsistencyTracker = new VoiceConsistencyTracker();
      let completed = 0;
      let cursor = 0;
      let workerFailed = false;
      asrVerifier = this.createJobAsrVerifier(studio.dubbing, workDir, signal, req.targetLang);

      const worker = async () => {
        while (!workerFailed) {
          await this.ctx.waitIfPaused(signal);
          if (signal.aborted) {
            throw new Error('İşlem kullanıcı tarafından iptal edildi.');
          }

          const index = cursor++;
          if (index >= groups.length) break;
          const grp = groups[index];
          if (!grp) break;
          const groupId = grp.segmentIds[0];
          const segments = grp.segmentIds.map((id) => rawById.get(id)!);
          const text = grp.text;
          const style = sceneEmotionMap.get(groupId)?.effectiveStyle ?? grp.speakingStyle;
          const forceInst = grp.forceInstructions;
          const speakerKey = resolveVoiceIdentityKey(grp.speaker || 'konuşmacı 1', segments[0]);
          const isolateOwnLine = isGenericSpeakerLabel(grp.speaker);
          const refMode = isolateOwnLine ? 'per-line' : studio.dubbing.ttsRefMode;
          const fixedRefs = isolateOwnLine ? [] : speakerRefMap.get(speakerKey) || [];
          const rawStart = Math.min(...segments.map((segment) => segment.start));
          const rawEnd = Math.max(...segments.map((segment) => segment.end));
          const sourceGroup = { segmentIds: grp.segmentIds, start: rawStart, end: rawEnd };
          const referenceRequest = {
            projectId: req.projectId, sourceFilePath: refSourcePath, timeline: enrichedTimeline,
            group: isolateOwnLine ? sourceGroup : grp, speakerKey, fixedRefs, separatedSegmentClips, isolateOwnLine,
            fallbackRefs: isolateOwnLine ? fallbackRefsByGender.get(isFemaleVoice(grp.voice)) : undefined,
            previousDub: isolateOwnLine ? undefined : lastCleanTrDubRef.get(speakerKey), maxRefs: effectiveMaxRefs,
            settings: studio.dubbing, forceInstructions: forceInst, speakingStyle: style, text
          };
          const refResult = await this.deps.resolveSegmentReferences(referenceRequest);
          // Plan from stable source references. Resume keys also cover the actual continuity reference.
          const baseline = !isolateOwnLine && (referenceRequest.previousDub || rawStart !== grp.start || rawEnd !== grp.end)
            ? await this.deps.resolveSegmentReferences({
                ...referenceRequest, previousDub: undefined,
                group: sourceGroup
              })
            : refResult;
          const inputFingerprint = computeGroupInputFingerprint(segments, baseline.refHash, style);
          const { refs, refHash } = refResult;
          const effectiveForceInst =
            forceInst === true || (forceInst !== false && Boolean(refResult.autoForceInstructions));

          const cleanText = stripInlineAudioTags(text).trim();
          const ttsSpeed = estimateTtsSpeed(
            cleanText,
            studio.translation.charsPerSecTarget,
            initialScheduler.estimateHardSlot(index),
            refCap.supportsSpeed,
            studio.dubbing.maxTtsSpeed
          );
          const textKey = this.getTtsCacheKey(cacheSalt, refMode, refHash, grp.voice, style, effectiveForceInst, studio.dubbing.maxTtsSpeed, text, ttsSpeed, refCap.supportsWordTimings);
          const exactFile = path.join(cacheDir, `clip_${textKey}.mp3`);
          const indexedName = textIndex[textKey];
          const indexedFile = indexedName ? path.join(cacheDir, indexedName) : '';

          const resumeFingerprint = checkpointFingerprint(inputFingerprint, textKey);
          const resumed = getResumableDubClip(checkpoint, groupId, resumeFingerprint);
          const oldCheckpoint = Object.hasOwn(checkpoint, groupId) ? checkpoint[groupId] : undefined;
          const previous = previousGroups.find((group) =>
            sameSegmentIds(group.lastGoodClip?.segmentIds, grp.segmentIds)
          )?.lastGoodClip;
          let reviewReason: string | undefined;
          let recoveredEntry: DubCheckpointEntry | undefined;
          let outFile = exactFile;
          let isCached = false;

          if (fs.existsSync(exactFile) && fs.statSync(exactFile).size > 0) {
            outFile = exactFile;
            isCached = true;
          } else if (indexedFile && fs.existsSync(indexedFile) && fs.statSync(indexedFile).size > 0) {
            outFile = indexedFile;
            isCached = true;
          }

          const pctBefore = 6 + Math.round((completed / groups.length) * 72);
          const asrCheck: ClipAsrCheck | undefined = asrVerifier && {
            verifier: asrVerifier,
            mode: studio.dubbing.asrVerification,
            estimateTempo: (clip) => initialScheduler.schedule(
              index, clip.filePath, clip.rawDurationSec, clip.wordTimings, clip.appliedTtsSpeed, undefined, true
            ).fit.tempo
          };

          let prepared = resumed ? resumeTtsClip(resumed) : isCached
            ? await this.readCachedTtsClip(outFile, cleanText, ttsSpeed, { refHash, refMode }, asrCheck)
            : undefined;
          if (prepared && !resumed && auditReviewReason(prepared.trace)) prepared = undefined;
          isCached = prepared !== undefined;
          if (!prepared) {
            const synthesize = (instructions: string, retryCount = 0) => this.synthesizeTtsClip(
              exactFile, temporaryClips, retryCount === 0,
              {
                cleanText, signal, ttsSpeed, supportsSpeed: refCap.supportsSpeed, refs,
                refHash, refMode, retryCount, asrCheck, fixedRefs,
                resolveRetryLineRefs: isolateOwnLine ? undefined : () => this.resolveRetryLineRefs(referenceRequest),
                ...(camWorker && !isolateOwnLine && grp.end - grp.start >= MIN_DUB_IDENTITY_DURATION_SEC &&
                  !segments.some((seg) => isHighIntensityEmotion(style, seg.translatedText, seg.audioEmotion, seg.prosodyHint))
                  ? { voiceConsistency: { speakerKey, worker: camWorker, tracker: voiceConsistencyTracker } } : {})
              },
              (stagedFile, attemptRefs, options) => this.ctx.runWithRateLimitRetry(
                () => this.ctx.gptService.synthesizeSpeech(text, grp.voice, stagedFile, signal, instructions, attemptRefs, effectiveForceInst, options),
                'dub', pctBefore, signal
              )
            );
            try {
              prepared = await this.synthesizeWithModerationRetry(synthesize, style, signal);
            } catch (err) {
              signal.throwIfAborted();
              if (this.ctx.isAbortError(err)) throw err;
              const recovered = recoverPreviousDubClip<DubCheckpointEntry>(
                previous, !oldCheckpoint?.segmentIds || sameSegmentIds(oldCheckpoint.segmentIds, grp.segmentIds)
                  ? oldCheckpoint : undefined
              );
              if (recovered) {
                recoveredEntry = recovered.clip;
                prepared = resumeTtsClip(recovered.clip);
                reviewReason = recovered.reviewReason;
              } else if (this.ctx.isModerationError(err)) {
                console.warn(`[DubAI] TTS moderation skipped group ${groupId}`);
                completed++;
                continue;
              } else {
                throw err;
              }
            }
          }

          const entry = resumed ?? recoveredEntry ??
            this.saveDubClip(checkpointPath, groupId, resumeFingerprint, grp.segmentIds, prepared, temporaryClips, signal);
          outFile = entry.filePath;
          if (!reviewReason && outFile === exactFile && !textIndex[textKey]) {
            textIndex[textKey] = path.basename(outFile);
            saveTextIndex();
          }
          if (!isCached && !reviewReason && paceDelayMs > 0 && cursor < groups.length) {
            await this.ctx.sleepCancellable(paceDelayMs, signal);
          }

          const { rawDurationSec, fallbackUsed, wordTimings, appliedTtsSpeed, trace } = prepared;
          const synthesized: SynthesizedDubGroup = { ...grp, ...prepared, filePath: outFile, inputFingerprint, entry, reviewReason };
          synthesizedGroups.push(synthesized);
          if (inlineJudge) {
            const judge = inlineJudge;
            const fitAtSlot = initialScheduler.capture(index);
            let baseClip = fitAtSlot(synthesized);
            const partsFor = (clip: ScheduledClip, group: ScheduleGroup & TtsClip, recovery?: string) =>
              this.splitScheduledDubClip(clip, group, adjacentFadeSec, studio.dubbing.maxTtsSpeed).map((part) => ({
                ...part, fit: withDubReview(part.fit, part.trace, recovery)
              }));
            synthesized.fittedParts = partsFor(baseClip, synthesized, reviewReason);
            const namedContinuity = continuityMode && !isolateOwnLine;
            const priorAnchors = anchorCountBySpeaker.get(speakerKey) ?? 0;
            const anchorClipCount = namedContinuity ? Math.max(0, 2 - priorAnchors) : 0;
            if (namedContinuity) anchorCountBySpeaker.set(speakerKey, priorAnchors + synthesized.fittedParts.length);
            const synchronous = judgeMode === 'decision-hybrid' ||
              (namedContinuity && (anchorClipCount > 0 || effectiveMaxRefs > 1));
            const inspection = (parts: ScheduledClip[], lines: DubSegment[], anchors = 0) => ({
              clips: parts, lines, anchorClipCount: anchors,
              render: renderClip
            });
            const group = inspection(synthesized.fittedParts, segments, anchorClipCount);
            const inspected = judge.enqueue(group);
            const apply = async () => {
              const next = await judge.resolve(group, inspected, async (repair) => {
                const revised = await this.retryInlineClip({
                  repair, group: grp, segments, style, forceInst, refMode, referenceRequest, sourceGroup,
                  rawStart, rawEnd, cacheSalt, cacheDir, studio, refCap, signal, temporaryClips,
                  pctBefore, slotDurationSec: initialScheduler.estimateHardSlot(index), asrCheck
                });
                // A deferred replacement must fit the playback window already used to schedule later clips.
                const endLimit = !synchronous && baseClip.hardCeilingSec !== undefined
                  ? baseClip.startMs / 1000 + (baseClip.effectiveDurationSec ?? 0) : undefined;
                const fitted = fitAtSlot(revised.clip, endLimit);
                const parts = partsFor(fitted, revised.clip);
                return { value: { ...revised, fitted, parts }, group: inspection(parts, revised.lines) };
              });
              if (!next) return;
              const repairedEntry = this.saveDubClip(
                checkpointPath, groupId, next.resumeFingerprint, grp.segmentIds, next.clip, temporaryClips, signal
              );
              Object.assign(synthesized, next.clip, {
                filePath: repairedEntry.filePath, inputFingerprint: next.inputFingerprint,
                entry: repairedEntry, reviewReason: undefined, fittedParts: next.parts
              });
              // Keep the fitted source durable for last-good metadata. The rendered WAV has already been judged.
              for (const part of next.parts) part.filePath = repairedEntry.filePath;
              baseClip = next.fitted;
            };
            if (synchronous) await apply();
            else backgroundJudgments.push({ inspected, apply });
            initialScheduler.commit(index, baseClip);

            if (namedContinuity && effectiveMaxRefs > 1 && synthesized.fittedParts.every((part) => part.fit.judgeAccepted)) {
              const anchor = [...synthesized.fittedParts].sort((a, b) =>
                (b.effectiveDurationSec ?? 0) - (a.effectiveDurationSec ?? 0)
              )[0];
              const anchorText = synthesized.segments?.filter((line) => anchor.segmentIds.includes(line.id))
                .map((line) => line.text).join(' ') || synthesized.text;
              await this.rememberCleanDubReference(
                lastCleanTrDubRef, speakerKey, anchor.filePath, anchorText,
                synthesized.fallbackUsed || Boolean(synthesized.reviewReason) || Boolean(auditReviewReason(anchor.trace)),
                anchor, workDir, temporaryClips, signal, await renderedClips.get(anchor)
              );
            }
          } else if (continuitySchedule) {
            const clip = continuitySchedule(index, outFile, rawDurationSec, wordTimings, appliedTtsSpeed, trace);
            continuityClips.push(clip);
            if (!isolateOwnLine && effectiveMaxRefs > 1 && rawDurationSec > 0) {
              await this.rememberCleanDubReference(
                lastCleanTrDubRef, speakerKey, outFile, text,
                fallbackUsed || Boolean(reviewReason) || Boolean(auditReviewReason(clip.trace)),
                clip, workDir, temporaryClips, signal
              );
            }
          }

          completed++;
          const pct = 6 + Math.round((completed / groups.length) * 72);
          this.ctx.emitProgress(
            'dub',
            `Dublaj sesleri sentezleniyor (${completed}/${groups.length}${isCached ? ' • önbellek' : ''})...`,
            pct
          );
        }
      };

      const workers = await Promise.allSettled(Array.from(
        { length: Math.min(concurrency, groups.length) },
        () => worker().catch((err) => {
          workerFailed = true;
          throw err;
        })
      ));
      const failedWorker = workers.find((result) => result.status === 'rejected');
      if (failedWorker) throw failedWorker.reason;
      await Promise.all(backgroundJudgments.map(({ inspected }) => inspected));
      for (const judgment of backgroundJudgments) await judgment.apply();

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      synthesizedGroups.sort((a, b) => a.start - b.start || a.end - b.end);

      // 3. Waveform-aware zero-overlap scheduling, natural tempo fitting & background speech ducking
      this.ctx.emitProgress('dub', 'Konuşmalar hizalanıyor ve arka plan konuşmaları dengeleniyor...', 81);
      const rawScheduledClips = continuityClips;
      if (!inlineJudge && !continuitySchedule) {
        const { schedule } = this.createClipScheduler(synthesizedGroups, origPeaks, totalDuration, speechThreshold, studio);
        for (const [index, group] of synthesizedGroups.entries()) {
          rawScheduledClips.push(
            schedule(index, group.filePath, group.rawDurationSec, group.wordTimings, group.appliedTtsSpeed, group.trace)
          );
        }
      }
      const groupByFirstId = new Map(synthesizedGroups.map((g) => [g.segmentIds[0], g]));
      const scheduledClips: ScheduledClip[] = [];
      const addParts = (group: SynthesizedDubGroup, parts: ScheduledClip[]) => {
        for (const part of parts) {
          const prior = previousGroups.find((old) => sameSegmentIds(old.segmentIds, part.segmentIds))?.lastGoodClip;
          const withMetadata = this.attachDubClipMetadata(part, group.inputFingerprint, group.segmentIds, group.entry, prior, group.reviewReason);
          const rendered = renderedClips.get(part);
          if (rendered) renderedClips.set(withMetadata, rendered);
          scheduledClips.push(withMetadata);
        }
      };
      if (inlineJudge) {
        for (const group of synthesizedGroups) addParts(group, group.fittedParts ?? []);
      } else for (const clip of rawScheduledClips) {
        const group = groupByFirstId.get(clip.segmentIds[0]);
        if (group) addParts(group, this.splitScheduledDubClip(clip, group, adjacentFadeSec, studio.dubbing.maxTtsSpeed));
      }
      scheduledClips.sort((a, b) => a.startMs - b.startMs);

      // 3b. Restore original vocal audio for [ORİJİNAL] segments when UVR removed them from the instrumental track
      if (cleanVocalPath && timeline.some((seg) => isKeepOriginalText(seg.translatedText))) {
        const vocalDur = await this.ctx.probeAudioDuration(cleanVocalPath);
        for (const range of mergeKeepOriginalSegments(timeline, vocalDur)) {
          const clip = await this.prepareKeepOriginalClip(range, cleanVocalPath, workDir, signal);
          if (clip) scheduledClips.push(clip);
        }
        scheduledClips.sort((a, b) => a.startMs - b.startMs);
      }

      this.ctx.emitProgress('dub', 'Dublaj kanalı zaman kodlarına miksleniyor...', 85);
      const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}_${crypto.randomUUID()}.mp3`);
      const preparedClips = [];
      for (const clip of scheduledClips) {
        const rendered = await (renderedClips.get(clip)?.catch(() => undefined) ?? renderClip(clip))
          ?? (await this.prepareMixClips([clip], workDir, temporaryClips, signal))[0];
        preparedClips.push({ ...clip, ...rendered });
      }
      if (inlineJudge) {
        const active = preparedClips.filter((clip) => clip.segmentIds.some((id) => rawById.has(id)));
        const overlapClips = active.map((clip) => {
          const line = rawById.get(clip.segmentIds[0])!;
          return {
            ...clip, playStart: clip.startMs / 1000, playEnd: clip.startMs / 1000 + clip.durationSec,
            speaker: resolveVoiceIdentityKey(line.speaker || '', line),
            isInnerMonologue: line.isInnerMonologue || sceneEmotionMap.get(line.id)?.sceneMood === 'reflective'
          };
        });
        await inlineJudge.verifyOverlapIslands({
          clips: overlapClips, workDir, instrumentalPath: req.instrumentalPath,
          mixFilters: (clip, startMs) => this.buildMixFilters({ ...clip, startMs, durationSec: clip.playEnd - clip.playStart }, true)
        });
        for (const [index, clip] of active.entries()) {
          const { volume, fit } = overlapClips[index];
          if (clip.lastGoodClip?.fit === clip.fit) clip.lastGoodClip = { ...clip.lastGoodClip, volume, fit };
          Object.assign(clip, { volume, fit });
        }
      }
      const dubbedClips = preparedClips.filter((clip) => clip.segmentIds.some((id) => rawById.has(id)));
      const backgroundDuckCount = dubbedClips.filter((clip) => clip.isBackground || clip.volume < 0.95).length;
      const fitBySegmentId: Record<string, DubFitInfo> = {};
      for (const clip of dubbedClips) {
        for (const id of clip.segmentIds) fitBySegmentId[id] = { ...clip.fit, ...snapResult.deltasById.get(id) };
      }
      await this.mixSegmentsIntoTrack(preparedClips, dubTrackPath, workDir, signal);
      signal.throwIfAborted();
      this.writeMixManifest(dubTrackPath, preparedClips);
      clearDubCheckpoint(checkpointPath);

      this.ctx.emitProgress('dub', 'Dublaj kanalı hazır.', 100);
      return {
        dubTrackPath,
        synthesizedIds: synthesizedGroups.flatMap((g) => g.segmentIds),
        groupCount: synthesizedGroups.length,
        backgroundDuckCount,
        snappedCount: snapResult.snappedCount,
        fitBySegmentId,
        ...(inlineJudge ? { segmentUpdates: inlineJudge.segmentUpdates, inlineJudgeSummary: inlineJudge.summary } : {})
      };
    } finally {
      try {
        await inlineJudge?.close();
        await asrVerifier?.close();
      } finally {
        camWorker?.dispose();
        this.removeTemporaryClips(temporaryClips);
        this.ctx.endJob(controller);
      }
    }
  }

  private splitScheduledDubClip(
    clip: ScheduledClip, group: ScheduleGroup & TtsClip, adjacentFadeSec: number, maxTtsSpeed: number
  ): ScheduledClip[] {
    const splits = group.segments && group.segments.length >= 2 && !clip.isBackground && group.wordTimings?.length
      ? planGroupedClipSplits({
          segments: group.segments, rawDurationSec: group.rawDurationSec, wordTimings: group.wordTimings,
          groupStartSec: clip.startMs / 1000,
          hardCeilingSec: clip.hardCeilingSec ?? (clip.startMs / 1000 + Math.max(group.end - group.start, group.rawDurationSec) + 0.5),
          maxTtsSpeed, appliedTtsSpeed: group.appliedTtsSpeed, adjacentFadeSec
        })
      : undefined;
    return splits?.map((part) => {
      const span = group.segments!.find((segment) => segment.id === part.segmentId)!;
      return {
        segmentIds: [part.segmentId],
        startMs: Math.max(0, Math.round(part.startSec * 1000)),
        filePath: clip.filePath,
        sourceStartSec: part.sourceStartSec,
        sourceEndSec: part.sourceEndSec,
        tempo: part.tempo,
        maxDurationSec: part.maxDurationSec,
        effectiveDurationSec: part.effectiveDurationSec,
        slotDurationSec: Math.min(span.end - span.start, clip.slotDurationSec ?? Infinity),
        fadeInSec: part.fadeInSec,
        fadeOutSec: part.fadeOutSec,
        volume: clip.volume,
        isBackground: clip.isBackground,
        fit: part.fit,
        trace: withTailRetentionTrace(group.trace, part.fit)
      };
    }) ?? [clip];
  }

  private async retryInlineClip(options: {
    repair: InlineRepair;
    group: ScheduleGroup & { voice: string };
    segments: DubSegment[];
    style: string;
    forceInst?: boolean;
    refMode: StudioSettings['dubbing']['ttsRefMode'];
    referenceRequest: Parameters<TtsReferenceService['resolveSegmentReferences']>[0];
    sourceGroup: { segmentIds: string[]; start: number; end: number };
    rawStart: number;
    rawEnd: number;
    cacheSalt: string;
    cacheDir: string;
    studio: StudioSettings;
    refCap: Awaited<ReturnType<DubbingContext['gptService']['getActiveTtsReferenceCapability']>>;
    signal: AbortSignal;
    temporaryClips: Set<string>;
    pctBefore: number;
    slotDurationSec: number;
    asrCheck?: ClipAsrCheck;
  }) {
    const {
      repair, group, segments, referenceRequest, sourceGroup, cacheSalt, cacheDir, studio, refCap, signal,
      temporaryClips, pctBefore, slotDurationSec, asrCheck
    } = options;
    const byId = new Map(repair.updates.map((update) => [update.id, update]));
    const lines = segments.map((line) => ({ ...line, ...byId.get(line.id) }));
    const styleOverride = repair.updates.find(({ speakingStyle }) => speakingStyle !== undefined)?.speakingStyle;
    const speakingStyle = styleOverride ?? options.style;
    const forceInst = styleOverride !== undefined ? true : options.forceInst;
    const text = lines.map((line) => line.translatedText.trim()).join(' ').replace(/\s+/g, ' ');
    const refMode = repair.fixedRef ? 'fixed' : options.refMode;
    const fixedRefs = referenceRequest.fixedRefs.length ? referenceRequest.fixedRefs : referenceRequest.fallbackRefs ?? [];
    const referenceOptions = {
      ...referenceRequest, forceInstructions: forceInst, speakingStyle, text,
      ...(repair.fixedRef ? {
        isolateOwnLine: false, previousDub: undefined,
        fixedRefs: options.refMode === 'fixed' && fixedRefs.length > 1 ? fixedRefs.slice(1) : fixedRefs,
        settings: { ...referenceRequest.settings, ttsRefMode: 'fixed' as const }
      } : {})
    };
    const { refs, refHash, autoForceInstructions } = await this.deps.resolveSegmentReferences(referenceOptions);
    const baseline = !referenceOptions.isolateOwnLine &&
      (referenceOptions.previousDub || group.start !== options.rawStart || group.end !== options.rawEnd)
      ? await this.deps.resolveSegmentReferences({ ...referenceOptions, group: sourceGroup, previousDub: undefined })
      : { refHash };
    const inputFingerprint = computeGroupInputFingerprint(lines, baseline.refHash, speakingStyle);
    const effectiveForceInst = forceInst === true || (forceInst !== false && autoForceInstructions);
    const cleanText = stripInlineAudioTags(text).trim();
    const ttsSpeed = estimateTtsSpeed(
      cleanText, studio.translation.charsPerSecTarget, slotDurationSec, refCap.supportsSpeed, studio.dubbing.maxTtsSpeed
    );
    const textKey = this.getTtsCacheKey(
      cacheSalt, refMode, refHash, group.voice, speakingStyle, effectiveForceInst,
      studio.dubbing.maxTtsSpeed, text, ttsSpeed, refCap.supportsWordTimings
    );
    const retried = await this.synthesizeTtsClip(
      path.join(cacheDir, `clip_${textKey}.mp3`), temporaryClips, false,
      {
        cleanText, signal, ttsSpeed, supportsSpeed: refCap.supportsSpeed, refs, refHash, refMode,
        retryCount: 1, maxAttempts: 1, asrCheck
      },
      (filePath, attemptRefs, ttsOptions) => this.ctx.runWithRateLimitRetry(
        () => this.ctx.gptService.synthesizeSpeech(
          text, group.voice, filePath, signal, speakingStyle, attemptRefs, effectiveForceInst, ttsOptions
        ), 'dub', pctBefore, signal
      )
    );
    const spans = group.segments?.map((span) => ({
      ...span, text: byId.get(span.id)?.translatedText ?? span.text
    }));
    return {
      clip: { ...group, ...retried, segments: spans, text, speakingStyle },
      lines, inputFingerprint, resumeFingerprint: checkpointFingerprint(inputFingerprint, textKey)
    };
  }

  private async preparePartialDubPlan(
    req: PartialDubRequest, signal: AbortSignal, reportProgress = false, options: PartialDubOptions = {}
  ) {
    if (req.sourceFilePath !== undefined) requireSourceMedia(req.sourceFilePath);
    const workDir = this.ctx.getProjectSubDir(req.projectId, 'dubs');
    const studio = ConfigService.getStudioSettings();
    const uvrVocalPath = this.deps.findCachedUvrVocalPath(req.projectId);
    const cleanVocalPath = uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
    const prosodySourcePath = cleanVocalPath || (req.sourceFilePath && fs.existsSync(req.sourceFilePath) ? req.sourceFilePath : undefined);
    const targetWindowIds = req.targetSegmentIds?.length
      ? new Set(req.targetSegmentIds)
      : undefined;
    const prosodyTargets = targetWindowIds
      ? req.segments.filter((seg, idx) =>
          targetWindowIds.has(seg.id) ||
          req.segments.slice(Math.max(0, idx - 2), idx + 3).some((n) => targetWindowIds.has(n.id))
        )
      : req.segments;
    const prosodyEmotionById = prosodySourcePath && !signal.aborted
      ? await enrichSegmentsWithProsodyAndEmotion({
          audioPath: prosodySourcePath,
          segments: prosodyTargets.map((seg) => ({
            id: seg.id,
            start: seg.start,
            end: seg.end,
            text: seg.originalText || seg.translatedText,
            speaker: seg.speaker,
            prosodyHint: seg.prosodyHint,
            audioEmotion: seg.audioEmotion
          })),
          settings: studio.diarization,
          workDir: this.ctx.getSpeakerModelsDir?.(),
          signal,
          usageContext: { projectId: req.projectId, projectName: req.projectName }
        })
      : new Map<string, { prosodyHint?: string; audioEmotion?: string }>();
    const enrichedSegments = req.segments.map((seg) => {
      const pe = prosodyEmotionById.get(seg.id);
      return {
        ...seg,
        ...(pe?.prosodyHint ? { prosodyHint: pe.prosodyHint } : {}),
        ...(pe?.audioEmotion ? { audioEmotion: pe.audioEmotion } : {})
      };
    });
    const sceneEmotionMap = deriveSceneEmotionFlow(enrichedSegments.map((seg) => ({ ...seg, text: seg.translatedText })));
    const styleFor = (seg: DubSegment) =>
      options.styleBySegmentId?.get(seg.id) ?? sceneEmotionMap.get(seg.id)?.effectiveStyle ?? seg.speakingStyle?.trim() ?? '';
    const existingTrack = req.existingDubTrackPath;
    const baseTrack = existingTrack && isReusableDubFile(existingTrack) ? existingTrack : undefined;
    const previousGroups = baseTrack
      ? options.explicitTargetsOnly ? readDubMixManifest(baseTrack) : this.readMixManifest(workDir, baseTrack)
      : [];
    if (options.explicitTargetsOnly && (!previousGroups.length || !req.targetSegmentIds?.length)) {
      throw new Error('Hedefli onarım için mevcut dublaj kanalı, miks manifesti ve hedef segmentler gerekli.');
    }
    const hasKeepOriginal = enrichedSegments.some((seg) => isKeepOriginalText(seg.translatedText));
    const vocalDur = cleanVocalPath && hasKeepOriginal ? await this.ctx.probeAudioDuration(cleanVocalPath) : 0;
    const keepOrigRanges = mergeKeepOriginalSegments(enrichedSegments, vocalDur);
    const allSorted = enrichedSegments
      .filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText))
      .sort((a, b) => a.start - b.start || a.end - b.end);

    const cacheDir = this.ctx.getSharedTtsCacheDir();
    const { isFreeModel, cacheSalt } = this.ctx.gptService.getActiveTtsSignature();
    const refSourcePath =
      studio.dubbing.ttsRefSource === 'original'
        ? req.sourceFilePath
        : cleanVocalPath || req.sourceFilePath;
    const refCap = await this.ctx.gptService.getActiveTtsReferenceCapability();
    const effectiveMaxRefs = refCap.supportsAudioReference
      ? Math.min(refCap.maxAudioReferences, studio.dubbing.ttsRefClipCount)
      : 0;
    const separatedSegmentClips = effectiveMaxRefs > 0 && refSourcePath && studio.speaker.overlapSeparation === 'mossformer2'
      ? await this.deps.overlapSeparation.separateOverlappingSegments({
          projectId: req.projectId, audioPath: refSourcePath, segments: req.segments, signal,
          onProgress: reportProgress ? (label) => this.ctx.emitProgress('dub', label, 2) : undefined
        })
      : undefined;
    let speakerRefMap = new Map<string, string[]>();
    if (effectiveMaxRefs > 0 && !signal.aborted) {
      const modelsDir = studio.dubbing.voiceConsistencyCheck ? this.ctx.getSpeakerModelsDir?.() : undefined;
      const camWorker = modelsDir ? new PersistentCamVoiceWorker(modelsDir) : null;
      try {
        speakerRefMap = await this.deps.prepareSpeakerReferenceClips(
          req.projectId, refSourcePath, req.segments, effectiveMaxRefs, separatedSegmentClips,
          camWorker ? { embedFile: camWorker.embedFile.bind(camWorker) } : undefined
        );
      } finally {
        camWorker?.dispose();
      }
    }
    const fallbackRefsByGender = this.collectFallbackReferences(req.segments, speakerRefMap);
    const resolveReferences = (
      segments: DubSegment[],
      previousDub?: CleanDubReference,
      retryOwnLine = false
    ) => {
      signal.throwIfAborted();
      const first = segments[0];
      const speakerKey = resolveVoiceIdentityKey(first.speaker?.trim() || 'konuşmacı 1', first);
      const isolateOwnLine = isGenericSpeakerLabel(first.speaker ?? '');
      const forceInstructions = segments.some((segment) => segment.forceInstructions === true) ? true
        : segments.every((segment) => segment.forceInstructions === false) ? false : undefined;
      const request = {
        projectId: req.projectId, sourceFilePath: refSourcePath, timeline: enrichedSegments,
        group: {
          segmentIds: segments.map((segment) => segment.id),
          start: Math.min(...segments.map((segment) => segment.start)),
          end: Math.max(...segments.map((segment) => segment.end))
        },
        speakerKey, fixedRefs: isolateOwnLine ? [] : speakerRefMap.get(speakerKey) || [], separatedSegmentClips,
        fallbackRefs: isolateOwnLine ? fallbackRefsByGender.get(isFemaleVoice(first.voice || 'nova')) : undefined,
        previousDub: isolateOwnLine ? undefined : previousDub, isolateOwnLine,
        maxRefs: effectiveMaxRefs, settings: studio.dubbing, forceInstructions,
        speakingStyle: styleFor(first), text: segments.map((seg) => seg.translatedText).join(' ')
      };
      return retryOwnLine ? this.resolveRetryLineRefs(request) : this.deps.resolveSegmentReferences(request);
    };
    const byId = new Map(enrichedSegments.map((segment) => [segment.id, segment]));
    const resolved = new Map<string, Awaited<ReturnType<typeof resolveReferences>>>();
    const resolveBaseline = async (segments: DubSegment[]) => {
      const key = JSON.stringify(segments.map((segment) => segment.id));
      let result = resolved.get(key);
      if (!result) {
        result = await resolveReferences(segments);
        resolved.set(key, result);
      }
      return result;
    };
    const surgicalTargetsOnly = Boolean(
      options.explicitTargetsOnly || (req.targetSegmentIds?.length && req.includeReviewFlagged !== true)
    );
    const currentFingerprintsByGroupId: Record<string, string> = Object.create(null);
    for (const group of surgicalTargetsOnly ? [] : previousGroups) {
      if (!group.inputFingerprint) continue;
      const segments = (group.sourceSegmentIds ?? group.segmentIds)
        .flatMap((id) => byId.get(id) ?? []);
      const baseline = segments.length ? await resolveBaseline(segments) : undefined;
      currentFingerprintsByGroupId[group.groupId] = computeGroupInputFingerprint(
        segments, baseline?.refHash, segments.length ? styleFor(segments[0]) : undefined
      );
    }

    const originalIds = new Set(keepOrigRanges.flatMap((range) => range.segmentIds));
    const currentSegments = [...allSorted, ...req.segments.filter(({ id }) => originalIds.has(id))];
    const plan = planSmartPartialRebuild({
      previousGroups, currentSegments, currentFingerprintsByGroupId,
      explicitTargetIds: req.targetSegmentIds?.length ? req.targetSegmentIds : undefined,
      includeReviewFlagged: surgicalTargetsOnly ? false : req.includeReviewFlagged,
      explicitTargetsOnly: surgicalTargetsOnly
    });
    const affected = new Set(plan.affectedSegmentIds);
    const targets = allSorted.filter((segment) => affected.has(segment.id));
    const keepOrigTargets = keepOrigRanges.filter((range) => range.segmentIds.some((id) => affected.has(id)));
    const totalDuration = Math.max(req.duration || 0, allSorted.at(-1)?.end || 0);
    const indexById = new Map(allSorted.map((segment, index) => [segment.id, index]));
    const prepareTarget = async (seg: DubSegment, previousDub?: CleanDubReference) => {
      const text = seg.translatedText.trim();
      const style = styleFor(seg);
      const voice = (seg.voice || 'nova').trim();
      const referenceFree = options.referenceFreeSegmentIds?.has(seg.id);
      const fixedRefOnly = !referenceFree && options.fixedRefOnlySegmentIds?.has(seg.id);
      const speakerKeyForFixed = resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg);
      const fixedRefsForSeg = speakerRefMap.get(speakerKeyForFixed) || [];
      const isolateOwnLine = referenceFree || isGenericSpeakerLabel(seg.speaker ?? '');
      const refMode = referenceFree
        ? 'none'
        : fixedRefOnly
          ? (fixedRefsForSeg.length > 0 && !isGenericSpeakerLabel(seg.speaker ?? '') ? 'fixed' : 'none')
          : isolateOwnLine ? 'per-line' : studio.dubbing.ttsRefMode;
      const baseline = referenceFree || (fixedRefOnly && refMode === 'none')
        ? { refs: [], refHash: 'audio-judge-reference-free', autoForceInstructions: false }
        : fixedRefOnly
          ? {
              refs: [fixedRefsForSeg[0]],
              refHash: crypto.createHash('sha256').update(JSON.stringify([fixedRefsForSeg[0]])).digest('hex'),
              autoForceInstructions: false
            }
          : await resolveBaseline([seg]);
      const { refs, refHash, autoForceInstructions } = previousDub && !isolateOwnLine && !fixedRefOnly
        ? await resolveReferences([seg], previousDub) : baseline;
      const effectiveForceInst = options.styleBySegmentId?.has(seg.id) || seg.forceInstructions === true ||
        (seg.forceInstructions !== false && Boolean(autoForceInstructions));
      const allIdx = indexById.get(seg.id)!;
      const nextSeg = allSorted[allIdx + 1];
      const slotDur = Math.max(0.4, seg.end - seg.start);
      const hardSlotDur = nextSeg
        ? Math.max(slotDur, Math.min(slotDur + 1.1, nextSeg.start - seg.start - 0.06))
        : Math.max(slotDur, Math.min(slotDur + 1.5, totalDuration - seg.start + 1.0));
      const cleanText = stripInlineAudioTags(text).trim();
      const ttsSpeed = estimateTtsSpeed(
        cleanText, studio.translation.charsPerSecTarget, hardSlotDur, refCap.supportsSpeed, studio.dubbing.maxTtsSpeed
      );
      const textKey = this.getTtsCacheKey(cacheSalt, refMode, refHash, voice, style,
        effectiveForceInst, studio.dubbing.maxTtsSpeed, text, ttsSpeed, refCap.supportsWordTimings);
      const inputFingerprint = computeGroupInputFingerprint([seg], baseline.refHash, style);
      const shouldForceRegen = (req.forceRegenerate !== false &&
        ['explicit-target', 'group-member'].includes(plan.reasonBySegmentId[seg.id])) ||
        (!surgicalTargetsOnly && req.includeReviewFlagged !== false && previousGroups.some((group) =>
          group.segmentIds.includes(seg.id) && !group.judgeAccepted && (group.needsReview || auditReviewReason(group.trace))
        ));
      return {
        text, style, voice, refs, refHash, refMode, isolateOwnLine, effectiveForceInst, slotDur, hardSlotDur, nextSeg, cleanText,
        resolveRetryLineRefs: isolateOwnLine ? undefined : () => resolveReferences([seg], undefined, true),
        ttsSpeed, shouldForceRegen, inputFingerprint,
        resumeFingerprint: checkpointFingerprint(inputFingerprint, textKey),
        exactFile: path.join(cacheDir, `clip_${textKey}.mp3`)
      };
    };
    const checkpointPath = path.join(workDir, 'dub-checkpoint.json');
    return {
      workDir, baseTrack, previousGroups, plan, targets, keepOrigTargets, cleanVocalPath, studio,
      isFreeModel, refCap, effectiveMaxRefs, speakerRefMap, prepareTarget, checkpointPath,
      checkpoint: readDubCheckpoint(checkpointPath)
    };
  }

  private async canReusePartialCache(filePath: string, cleanText: string, appliedTtsSpeed?: number): Promise<boolean> {
    const clip = await this.readCachedTtsClip(filePath, cleanText, appliedTtsSpeed, {});
    return Boolean(clip && !auditReviewReason(clip.trace));
  }

  async estimatePartialRebuild(req: EstimatePartialRebuildRequest): Promise<SmartPartialRebuildEstimate> {
    const signal = new AbortController().signal;
    const { targets, checkpoint, prepareTarget, effectiveMaxRefs, studio, isFreeModel } =
      await this.preparePartialDubPlan(req, signal);
    const affectedGroups = targets.map((segment) => ({ groupId: segment.id, text: segment.translatedText.trim() }));
    const cachedGroupIds = new Set<string>();
    const earlierSpeakers = new Set<string>();
    for (const segment of targets) {
      const speaker = (segment.speaker || 'konuşmacı 1').trim().toLowerCase();
      // Earlier new audio may become a continuity reference, changing the exact cache key.
      const dynamicRef = studio.dubbing.ttsRefMode === 'continuity-3ref' &&
        effectiveMaxRefs > 1 && !isGenericSpeakerLabel(speaker) && earlierSpeakers.has(speaker);
      earlierSpeakers.add(speaker);
      if (dynamicRef) continue;
      const input = await prepareTarget(segment);
      if (getResumableDubClip(checkpoint, segment.id, input.resumeFingerprint) ||
        (!input.shouldForceRegen && isReusableDubFile(input.exactFile) &&
          await this.canReusePartialCache(input.exactFile, input.cleanText, input.ttsSpeed))) {
        cachedGroupIds.add(segment.id);
      }
    }
    const provider = ConfigService.get('ttsProvider') || ConfigService.get('aiProvider');
    const model = provider === 'openrouter'
      ? ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15'
      : 'tts-1';
    return estimateSmartPartialRebuild({
      affectedGroups, cachedGroupIds, avgSecPerGroup: req.avgSecPerGroup ?? (isFreeModel ? 5 : 3),
      usdPer1kChars: req.usdPer1kChars ?? resolveTtsPricePerMChars(model).pricePerM / 1000
    });
  }

  async synthesizePartialDub(req: PartialDubRequest, options: PartialDubOptions = {}): Promise<PartialDubResult> {
    options.signal?.throwIfAborted();
    const controller = this.ctx.beginJob();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName,
      ttsOpOverride: 'tts'
    });
    const temporaryClips = new Set<string>();
    let camWorker: PersistentCamVoiceWorker | null = null;
    let asrVerifier: AsrClipVerifier | undefined;

    try {
      const {
        workDir, baseTrack, previousGroups, plan, targets, keepOrigTargets, cleanVocalPath, studio,
        isFreeModel, refCap, effectiveMaxRefs, speakerRefMap, prepareTarget, checkpointPath, checkpoint
      } = await this.preparePartialDubPlan(req, signal, true, options);
      const retainedGroups = new Set(plan.retainedGroups);
      const expandedReplacedGroups = previousGroups.filter((group) => !retainedGroups.has(group));
      const expandedRecordedIds = new Set(expandedReplacedGroups.flatMap((group) => group.segmentIds));
      if (targets.length === 0 && keepOrigTargets.length === 0 && expandedReplacedGroups.length === 0) {
        if (baseTrack && !req.targetSegmentIds?.length) {
          this.ctx.emitProgress('dub', 'Dublaj güncel.', 100);
          return { dubTrackPath: baseTrack, synthesizedIds: [], patchedExisting: false };
        }
        throw new Error('Kısmi dublaj için çevrilmiş en az bir segment seçilmelidir.');
      }
      const lastCleanTrDubRef = new Map<string, CleanDubReference>();
      const restoredIds = new Set<string>();
      const scheduledClips: Array<ScheduledClip & { muteStartSec: number; muteEndSec: number }> = [];
      camWorker = studio.dubbing.voiceConsistencyCheck
        ? new PersistentCamVoiceWorker(this.ctx.getSpeakerModelsDir()) : null;
      const voiceConsistencyTracker = new VoiceConsistencyTracker();
      asrVerifier = this.createJobAsrVerifier(studio.dubbing, workDir, signal, req.targetLang);

      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const seg = targets[i];
        if (restoredIds.has(seg.id)) continue;
        const speakerKey = resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg);
        const {
          text, style, voice, refs, refHash, refMode, isolateOwnLine, effectiveForceInst, slotDur, hardSlotDur, nextSeg, cleanText,
          resolveRetryLineRefs,
          ttsSpeed, exactFile, shouldForceRegen, inputFingerprint, resumeFingerprint
        } = await prepareTarget(seg, lastCleanTrDubRef.get(speakerKey));

        const pct = Math.round(10 + (i / targets.length) * 65);
        this.ctx.emitProgress(
          'dub',
          targets.length === 1
            ? `Seçili replik dublajlanıyor (${seg.speaker || 'Konuşmacı'})...`
            : `Seçili replikler dublajlanıyor (${i + 1}/${targets.length})...`,
          pct
        );

        const isShortLine = isShortDubLine(text, seg.end - seg.start);
        const fitTiming = ({ rawDurationSec, wordTimings, appliedTtsSpeed }: TtsClip) => {
          const effectiveDur = wordTimings?.length || isShortLine ? rawDurationSec : Math.max(0.25, rawDurationSec - 0.08);
          const maxTtsSpeed = studio.dubbing.maxTtsSpeed;
          const partialMaxTotal = maxTtsSpeed === 1.42 ? 1.38 : maxTtsSpeed;
          const { appliedTtsSpeed: ttsFactor, maxAtempo: partialMaxTempo } =
            computeRemainingTempoBudget(partialMaxTotal, appliedTtsSpeed);
          let tempo = 1.0;
          let maxDurationSec: number | undefined;
          if (effectiveDur > hardSlotDur * 1.04) {
            tempo = Math.min(partialMaxTempo, Math.max(1.02, effectiveDur / hardSlotDur));
            if (effectiveDur / tempo > hardSlotDur + 0.05) {
              maxDurationSec = Math.max(0.35, hardSlotDur);
            }
          }
          return fitClipTail({
            words: wordTimings, rawDurationSec, effectiveDurationSec: effectiveDur, slotSec: hardSlotDur,
            tempo, ttsFactor, maxAtempo: partialMaxTempo, maxDurationSec
          });
        };
        const asrCheck: ClipAsrCheck | undefined = asrVerifier && {
          verifier: asrVerifier,
          mode: studio.dubbing.asrVerification,
          estimateTempo: (clip) => fitTiming(clip).fit.tempo
        };
        const groupId = seg.id;
        const previousGroup = expandedReplacedGroups.find((group) => group.segmentIds.includes(seg.id));
        const resumed = getResumableDubClip(checkpoint, groupId, resumeFingerprint);
        const oldCheckpoint = Object.hasOwn(checkpoint, groupId) ? checkpoint[groupId] : undefined;
        let recoveredEntry: DubCheckpointEntry | undefined;
        let reviewReason: string | undefined;
        let prepared = resumed ? resumeTtsClip(resumed) :
          !shouldForceRegen && isReusableDubFile(exactFile)
            ? await this.readCachedTtsClip(exactFile, cleanText, ttsSpeed, { refHash, refMode }, asrCheck)
            : undefined;
        if (prepared && !resumed && auditReviewReason(prepared.trace)) prepared = undefined;

        const usedTts = !prepared;
        if (!prepared) {
          const synthesize = (instructions: string, retryCount = 0) => this.synthesizeTtsClip(
            exactFile, temporaryClips, retryCount === 0,
            {
              cleanText, signal, ttsSpeed, supportsSpeed: refCap.supportsSpeed, refs,
              refHash, refMode, retryCount, asrCheck,
              fixedRefs: isolateOwnLine ? [] : speakerRefMap.get(speakerKey), resolveRetryLineRefs,
              ...(camWorker && !isolateOwnLine && seg.end - seg.start >= MIN_DUB_IDENTITY_DURATION_SEC &&
                !isHighIntensityEmotion(style, text, seg.audioEmotion, seg.prosodyHint)
                ? { voiceConsistency: { speakerKey, worker: camWorker, tracker: voiceConsistencyTracker } } : {})
            },
            (stagedFile, attemptRefs, options) => this.ctx.runWithRateLimitRetry(
              () => this.ctx.gptService.synthesizeSpeech(text, voice, stagedFile, signal, instructions, attemptRefs, effectiveForceInst, options),
              'dub', pct, signal
            )
          );
          try {
            prepared = await this.synthesizeWithModerationRetry(synthesize, style, signal);
          } catch (err) {
            signal.throwIfAborted();
            // An explicit repair must not publish a mix whose old audio would disagree with its edits.
            if (options.explicitTargetsOnly || this.ctx.isAbortError(err)) throw err;
            const prior = recoverPreviousDubClip(previousGroup?.lastGoodClip);
            if (prior && previousGroup) {
              const clip = prior.clip;
              // An unsplit utterance is indivisible. Restore it once and discard new clips for its members.
              const ids = new Set(previousGroup.segmentIds);
              for (let j = scheduledClips.length - 1; j >= 0; j--) {
                if (scheduledClips[j].segmentIds.some((id) => ids.has(id))) scheduledClips.splice(j, 1);
              }
              ids.forEach((id) => restoredIds.add(id));
              scheduledClips.push({
                ...clip,
                segmentIds: previousGroup.segmentIds,
                sourceSegmentIds: previousGroup.sourceSegmentIds,
                startMs: Math.round(previousGroup.playStart * 1000),
                muteStartSec: previousGroup.playStart,
                muteEndSec: previousGroup.playEnd,
                inputFingerprint: previousGroup.inputFingerprint,
                fit: withDubReview(clip.fit, clip.trace, prior.reviewReason),
                lastGoodClip: clip
              });
              continue;
            }
            const recovered = recoverPreviousDubClip(
              !oldCheckpoint?.segmentIds || sameSegmentIds(oldCheckpoint.segmentIds, [seg.id]) ? oldCheckpoint : undefined
            );
            if (recovered) {
              recoveredEntry = recovered.clip;
              prepared = resumeTtsClip(recovered.clip);
              reviewReason = recovered.reviewReason;
            } else if (shouldForceRegen && isReusableDubFile(exactFile)) {
              const cached = await this.readCachedTtsClip(exactFile, cleanText, ttsSpeed, {});
              if (!cached || auditReviewReason(cached.trace)) throw err;
              recoveredEntry = { ...cached, inputFingerprint: resumeFingerprint, segmentIds: [seg.id] };
              prepared = cached;
              reviewReason = 'tts-error-kept-previous';
            } else {
              throw err;
            }
          }
        }

        const entry = resumed ?? recoveredEntry ??
          this.saveDubClip(checkpointPath, groupId, resumeFingerprint, [seg.id], prepared, temporaryClips, signal);
        const outFile = entry.filePath;
        if (usedTts && !recoveredEntry && isFreeModel && i + 1 < targets.length) {
          await this.ctx.sleepCancellable(2200, signal);
        }

        const { rawDurationSec, fallbackUsed, trace } = prepared;
        const { tempo, maxDurationSec, durationSec: fittedDur, fit } = fitTiming(prepared);
        const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;

        const segVolume =
          typeof seg.volume === 'number' && Number.isFinite(seg.volume)
            ? Math.min(1.5, Math.max(0.15, seg.volume))
            : 1.0;
        const tightNext = Boolean(nextSeg && nextSeg.start - (seg.start + fittedDur) < 0.16);
        const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;

        const muteStartSec = Math.max(0, seg.start - 0.03);
        const muteEndSec = Math.max(
          seg.end + 0.04,
          Math.min(
            nextSeg ? Math.max(seg.end, nextSeg.start - 0.04) : seg.start + fittedDur + 0.08,
            seg.start + Math.max(slotDur, fittedDur) + 0.04
          )
        );

        const clip = this.attachDubClipMetadata({
          segmentIds: [seg.id],
          startMs: Math.max(0, Math.round(seg.start * 1000)),
          filePath: outFile,
          tempo,
          maxDurationSec,
          rawDurationSec,
          isShortLine,
          fadeInSec: 0.02,
          fadeOutSec,
          volume: segVolume,
          isBackground: segVolume <= 0.65,
          fit,
          trace: withTailRetentionTrace(trace, fit)
        }, inputFingerprint, [seg.id], entry, previousGroup?.lastGoodClip, reviewReason);
        scheduledClips.push({ ...clip, muteStartSec, muteEndSec });
        if (!isolateOwnLine && studio.dubbing.ttsRefMode === 'continuity-3ref' && effectiveMaxRefs > 1) {
          await this.rememberCleanDubReference(
            lastCleanTrDubRef, speakerKey, outFile, text, fallbackUsed || Boolean(clip.fit.needsReview),
            { ...clip, effectiveDurationSec: fittedDur },
            workDir, temporaryClips, signal
          );
        }
      }

      if (cleanVocalPath) {
        for (const range of keepOrigTargets) {
          const clip = await this.prepareKeepOriginalClip(range, cleanVocalPath, workDir, signal);
          if (clip) {
            scheduledClips.push({ ...clip, muteStartSec: range.clipStart, muteEndSec: range.clipEnd });
          }
        }
      }

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      const dubTrackPath = path.join(workDir, `dub_track_${Date.now()}_${crypto.randomUUID()}.mp3`);
      const preparedClips = await this.prepareMixClips(scheduledClips, workDir, temporaryClips, signal);
      if (baseTrack) {
        const muteWindows: PlaybackWindow[] = [
          ...expandedReplacedGroups.map(({ playStart, playEnd }) => ({
            playStart: Math.max(0, playStart - 0.003),
            playEnd: playEnd + 0.003
          })),
          ...req.segments.filter((seg) => expandedRecordedIds.has(seg.id)).map((seg) => ({
            playStart: Math.max(0, seg.start),
            playEnd: seg.end
          })),
          ...scheduledClips.filter((clip) => clip.segmentIds.some((id) => !expandedRecordedIds.has(id))).map((clip) => ({
            playStart: clip.muteStartSec,
            playEnd: clip.muteEndSec
          }))
        ];
        this.ctx.emitProgress('dub', 'Mevcut dublaj kanalında sadece seçili replik değiştiriliyor...', 85);
        await this.patchDubTrackWithClips(
          baseTrack,
          preparedClips,
          muteWindows,
          dubTrackPath,
          workDir,
          signal
        );
      } else {
        this.ctx.emitProgress('dub', 'Kısmi dublaj kanalı oluşturuluyor...', 85);
        await this.mixSegmentsIntoTrack(preparedClips, dubTrackPath, workDir, signal);
      }
      signal.throwIfAborted();
      this.writeMixManifest(dubTrackPath, preparedClips, plan.retainedGroups);
      clearDubCheckpoint(checkpointPath);

      this.ctx.emitProgress('dub', 'Kısmi dublaj tamamlandı.', 100);
      const fitBySegmentId: Record<string, DubFitInfo> = {};
      for (const c of scheduledClips) {
        for (const id of c.segmentIds) fitBySegmentId[id] = c.fit;
      }
      return {
        dubTrackPath,
        synthesizedIds: scheduledClips.flatMap((c) => c.segmentIds),
        patchedExisting: Boolean(baseTrack),
        fitBySegmentId
      };
    } finally {
      try {
        await asrVerifier?.close();
      } finally {
        camWorker?.dispose();
        this.removeTemporaryClips(temporaryClips);
        this.ctx.endJob(controller);
      }
    }
  }

  private async synthesizeWithModerationRetry(
    synthesize: (style: string, retryCount?: number) => Promise<TtsClip>,
    style: string,
    signal: AbortSignal
  ): Promise<TtsClip> {
    try {
      return await synthesize(style);
    } catch (error) {
      if (signal.aborted || this.ctx.isAbortError(error) || !style || !this.ctx.isModerationError(error)) throw error;
      return synthesize('', 1);
    }
  }

  private getTtsCacheKey(
    providerSignature: string,
    refMode: StudioSettings['dubbing']['ttsRefMode'] | 'none',
    refHash: string,
    voice: string,
    style: string,
    forceInstructions: boolean,
    maxTtsSpeed: number,
    text: string,
    ttsSpeed: number | undefined,
    requestWordTimings: boolean
  ): string {
    // The provider signature includes the model, configured voice and global instructions.
    // The reference hash includes ordered audio and any reference transcripts.
    const config = [providerSignature, refMode, refHash, voice, style.trim(), forceInstructions, maxTtsSpeed, text];
    const needsNewCacheKey = requestWordTimings || ttsSpeed !== undefined || stripInlineAudioTags(text).trim().length <= 12;
    const key = needsNewCacheKey ? ['v4', ...config, ttsSpeed, requestWordTimings] : ['v3', ...config];
    return crypto.createHash('md5')
      .update(JSON.stringify(key))
      .digest('hex')
      .slice(0, 16);
  }

  private async readCachedTtsClip(
    filePath: string, cleanText: string, appliedTtsSpeed: number | undefined, referenceTrace: DubMixTrace,
    asrCheck?: ClipAsrCheck
  ): Promise<TtsClip | undefined> {
    const wordTimings = readTtsWordTimings(filePath);
    if (detectTtsWordCoverageAnomaly({ cleanText, wordTimings })) return undefined;
    const rawDurationSec = await this.ctx.probeAudioDuration(filePath);
    if (!Number.isFinite(rawDurationSec) || rawDurationSec < 0.15) return undefined;
    let trace = referenceTrace;
    try {
      const cached = JSON.parse(fs.readFileSync(filePath + '.mix-trace.json', 'utf-8'));
      if (cached.trace && cached.stamp === this.getTtsCacheStamp(filePath)) trace = cached.trace;
    } catch {
      // Legacy cache entries may only have the audio and word timings.
    }
    const clip: TtsClip = {
      filePath,
      fallbackUsed: false,
      rawDurationSec,
      appliedTtsSpeed,
      wordTimings,
      trace
    };
    if (await this.verifyAsrClip(clip, cleanText, asrCheck)) return undefined;
    return clip;
  }

  private async verifyAsrClip(clip: TtsClip, cleanText: string, check?: ClipAsrCheck, recheckLeak = false): Promise<AsrAnomalyReason | undefined> {
    if (!check || check.mode === 'off' || (!recheckLeak && !shouldRunAsrCheckForClip({
      cleanText, hasWordTimings: Boolean(clip.wordTimings?.length), tempo: check.estimateTempo(clip), mode: check.mode
    }))) return undefined;
    const verdict = await check.verifier.verify(clip.filePath, cleanText);
    if (!verdict) return undefined;
    clip.trace = { ...clip.trace, asrCoverage: verdict.coverage, asrReason: verdict.reason };
    return verdict.reason;
  }

  private getTtsCacheStamp(filePath: string): string {
    const { ino, size, mtimeMs } = fs.statSync(filePath);
    return JSON.stringify([ino, size, mtimeMs]);
  }

  private collectFallbackReferences(timeline: DubSegment[], speakerRefMap: ReadonlyMap<string, string[]>) {
    const fallbackRefs = new Map<boolean, string[]>();
    const bestScores = new Map<boolean, number>();
    const voiceCounts = new Map<string, { female: number; male: number }>();
    for (const segment of timeline) {
      const speaker = segment.speaker ?? '';
      if (isGenericSpeakerLabel(speaker) || !segment.voice?.trim()) continue;
      const speakerKey = resolveVoiceIdentityKey(speaker, segment);
      if (!speakerRefMap.has(speakerKey)) continue;
      const counts = voiceCounts.get(speakerKey) ?? { female: 0, male: 0 };
      counts[isFemaleVoice(segment.voice) ? 'female' : 'male']++;
      voiceCounts.set(speakerKey, counts);
    }
    for (const [speakerKey, counts] of voiceCounts) {
      if (counts.female === counts.male) continue;
      const female = counts.female > counts.male;
      const corePath = speakerRefMap.get(speakerKey)?.[0];
      if (!corePath) continue;
      const core = this.deps.getSpeakerReferenceBank?.(speakerKey)[0];
      if (core?.path !== corePath || core.bucket !== 'neutral' ||
          core.qualityScore <= (bestScores.get(female) ?? -Infinity)) continue;
      fallbackRefs.set(female, [corePath]);
      bestScores.set(female, core.qualityScore);
    }
    return fallbackRefs;
  }

  private resolveRetryLineRefs(request: Parameters<TtsReferenceService['resolveSegmentReferences']>[0]) {
    return this.deps.resolveSegmentReferences({
      ...request, fixedRefs: [], previousDub: undefined, maxRefs: Math.min(1, request.maxRefs),
      settings: { ...request.settings, ttsRefMode: 'per-line' }
    });
  }

  private async synthesizeTtsClip(
    cacheFile: string,
    temporaryClips: Set<string>,
    cacheResult: boolean,
    request: {
      cleanText: string;
      signal: AbortSignal;
      ttsSpeed?: number;
      supportsSpeed: boolean;
      refs: TtsReferenceEntry[];
      fixedRefs?: string[];
      resolveRetryLineRefs?: () => Promise<{ refs: TtsReferenceEntry[] }>;
      refHash: string;
      refMode: string;
      retryCount: number;
      maxAttempts?: number;
      asrCheck?: ClipAsrCheck;
      voiceConsistency?: {
        speakerKey: string;
        worker: PersistentCamVoiceWorker;
        tracker: VoiceConsistencyTracker;
      };
    },
    synthesize: (filePath: string, refs: TtsReferenceEntry[], options: TtsOptions) => Promise<TtsSynthesisResult>
  ): Promise<TtsClip> {
    const { cleanText, signal, ttsSpeed, supportsSpeed, refs, fixedRefs = [], voiceConsistency } = request;
    const stage = () => {
      const file = path.join(path.dirname(cacheFile), 'tmp_tts_' + crypto.randomUUID() + '.mp3');
      temporaryClips.add(file);
      return file;
    };
    const trimClip = async (clip: TtsClip, filter: string): Promise<TtsClip> => {
      const filePath = stage();
      try {
        await execFilePromise('ffmpeg', [
          '-y', '-i', clip.filePath, '-af', filter, '-c:a', 'libmp3lame', '-b:a', '192k', filePath
        ], { signal, maxBuffer: 10 * 1024 * 1024 });
        const rawDurationSec = await this.ctx.probeAudioDuration(filePath);
        if (rawDurationSec >= 0.15 && rawDurationSec < clip.rawDurationSec) {
          return { ...clip, filePath, rawDurationSec };
        }
      } catch (error) {
        if (signal.aborted) throw error;
      }
      return clip;
    };
    const refPath = (ref: TtsReferenceEntry) => typeof ref === 'string' ? ref : ref.path;
    const fixedRef = fixedRefs[0];
    const switchRef = Boolean(fixedRef && (refs.length > 1 || refs.some((ref) => refPath(ref) !== fixedRef)));
    const triedLeakPaths = new Set<string>();
    const alternateReference = async (rejectedRefs: TtsReferenceEntry[]) => {
      if (rejectedRefs.length === 1) triedLeakPaths.add(refPath(rejectedRefs[0]));
      if (fixedRefs.length) return fixedRefs.find((ref) => !triedLeakPaths.has(ref));
      const sameLine = await request.resolveRetryLineRefs?.();
      const packPaths = new Set(rejectedRefs.map(refPath));
      const unusedLine = sameLine?.refs.find((ref) => !triedLeakPaths.has(refPath(ref)) && !packPaths.has(refPath(ref)));
      return unusedLine ?? (rejectedRefs.length > 1 ? rejectedRefs[0] : undefined);
    };
    const measureTailRmsDb = async (filePath: string): Promise<number> => {
      try {
        const { stdout } = await execFilePromise(
          'ffmpeg',
          ['-v', 'error', '-sseof', '-0.04', '-i', filePath, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
          { signal, windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 } as unknown as Parameters<typeof execFilePromise>[2]
        );
        return computePcmRmsDb(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      } catch (error) {
        if (signal.aborted) throw error;
        return -100;
      }
    };
    const anomaly = (clip: TtsClip, abruptTail = false, voiceDrift = false) =>
      (abruptTail ? 'abrupt_tail' : undefined) ??
      (voiceDrift ? 'voice_drift' : undefined) ??
      detectShortWordTtsAnomaly({ cleanText, ...clip }) ??
      detectTtsWordCoverageAnomaly({ cleanText, wordTimings: clip.wordTimings });
    const isShort = cleanText.length > 0 && cleanText.length <= 12;
    let bestValid: { clip: TtsClip; speed?: number; sample?: VoiceEmbeddingSample | null } | undefined;
    let bestAnomalous: { clip: TtsClip; cosine: number; foreign: boolean } | undefined;
    // Allow 1 fallback retry when a clip exhibits abrupt Early-EOS truncation (e.g. ep10 #1),
    // CAM++ voice/gender drift (e.g. ep10 #177 Hitogami), or severe word-coverage drop (ep9 #274).
    let maxAttempts = request.maxAttempts ?? (isShort ? 3 : 2);
    let leakRetryRefs: TtsReferenceEntry[] | undefined;
    const advanceLeakRetry = async (attemptRefs: TtsReferenceEntry[], attempt: number): Promise<boolean> => {
      if (request.maxAttempts !== undefined && attempt + 1 >= request.maxAttempts) return false;
      if (leakRetryRefs?.length === 0) return false;
      const alternate = await alternateReference(attemptRefs);
      if (!alternate && fixedRefs.length) return false;
      leakRetryRefs = alternate ? [alternate] : [];
      maxAttempts = Math.max(maxAttempts, attempt + 2);
      return true;
    };
    let retryCount = request.retryCount;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      signal.throwIfAborted();
      if (attempt > 0) retryCount++;
      const filePath = stage();
      const useFixed = leakRetryRefs === undefined && attempt > 0 && switchRef;
      const attemptRefs = leakRetryRefs ?? (useFixed ? [fixedRef!] : refs);
      const changedReference = attemptRefs !== refs;
      const speed = attempt > 0 && isShort && supportsSpeed ? 1.05 : ttsSpeed;
      let result: TtsSynthesisResult;
      try {
        result = await synthesize(filePath, attemptRefs, {
          speed,
          requestWordTimings: true
        });
      } catch (error) {
        if (attempt === 0 || signal.aborted) throw error;
        if (leakRetryRefs && !await advanceLeakRetry(attemptRefs, attempt)) break;
        continue;
      }
      let clip: TtsClip = {
        ...result, filePath,
        rawDurationSec: await this.ctx.probeAudioDuration(filePath),
        fallbackUsed: result.fallbackUsed || changedReference,
        appliedTtsSpeed: supportsSpeed ? speed : undefined,
        trace: {
          refHash: changedReference
            ? crypto.createHash('sha256').update(JSON.stringify(attemptRefs)).digest('hex')
            : request.refHash,
          refMode: result.fallbackUsed ? 'provider-fallback' : !attemptRefs.length ? 'none'
            : leakRetryRefs ? 'alternate-single' : useFixed ? 'fixed' : request.refMode
        }
      };
      const tailDb = clip.rawDurationSec >= 0.4 ? await measureTailRmsDb(clip.filePath) : -100;
      const abruptTail = isAbruptTailRmsDb(tailDb);
      const trim = getTtsTrimWindow(clip.rawDurationSec, clip.wordTimings, cleanText);
      if (trim) {
        const trimmed = await trimClip(clip, 'atrim=start=' + trim.trimStart + ':end=' + trim.trimEnd + ',asetpts=PTS-STARTPTS');
        if (trimmed !== clip) clip = { ...trimmed, wordTimings: trim.wordTimings };
      } else if (!clip.wordTimings?.length && anomaly(clip, abruptTail)) {
        try {
          const { stderr } = await execFilePromise('ffmpeg', [
            '-hide_banner', '-i', clip.filePath,
            '-af', 'silencedetect=noise=-38dB:d=0.25', '-f', 'null', '-'
          ], { signal, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
          const silences = [...stderr.matchAll(/silence_end:\s*([\d.]+)/g)];
          // A stop-period filter can also stop at an internal pause. Confirm the first silence reaches EOF.
          if (silences.length === 1 && Number(silences[0][1]) >= clip.rawDurationSec - 0.06) {
            clip = await trimClip(clip, 'silenceremove=stop_periods=1:stop_duration=0.25:stop_threshold=-38dB');
          }
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      if (!Number.isFinite(clip.rawDurationSec) || clip.rawDurationSec < 0.15) {
        if (leakRetryRefs && !await advanceLeakRetry(attemptRefs, attempt)) break;
        continue;
      }
      let sample: VoiceEmbeddingSample | null = null;
      let voiceDrift = false;
      let cosine = 1;
      if (voiceConsistency && clip.rawDurationSec >= MIN_DUB_IDENTITY_DURATION_SEC) {
        const { tracker, speakerKey, worker } = voiceConsistency;
        if (fixedRefs.length && !tracker.getAnchor(speakerKey)) {
          const neutral = this.deps.getSpeakerReferenceBank?.(speakerKey)
            .find((entry) => entry.bucket === 'neutral' && fixedRefs.includes(entry.path));
          if (neutral) await tracker.seedAnchorFromGoldenRef(speakerKey, () => worker.embedFile(neutral.path));
        }
        sample = await worker.embedFile(clip.filePath);
        const verdict = tracker.evaluate(speakerKey, sample);
        voiceDrift = verdict.cosine < DUB_IDENTITY_MIN_COSINE || verdict.reason === 'gender-pitch-jump';
        cosine = verdict.cosine;
        if (sample?.embedding.length && tracker.getAnchor(speakerKey)) {
          clip.trace = { ...clip.trace, camCosine: cosine };
        }
        if (voiceDrift) clip.trace = { ...clip.trace, voiceIdentityDrift: true };
      }
      const asrReason = await this.verifyAsrClip(clip, cleanText, request.asrCheck, leakRetryRefs !== undefined);
      const foreign = asrReason === 'foreign-language-leak' ||
        detectTtsWordCoverageAnomaly({ cleanText, wordTimings: clip.wordTimings }) === 'foreign-language-leak';
      if (!anomaly(clip, abruptTail, voiceDrift) && !asrReason) {
        if (!bestValid || clip.rawDurationSec < bestValid.clip.rawDurationSec) {
          bestValid = { clip, speed, sample };
        }
        if (attempt === 0 || leakRetryRefs !== undefined) break;
        continue;
      }
      if (
        !bestAnomalous ||
        (bestAnomalous.foreign && !foreign) ||
        (bestAnomalous.foreign === foreign && (voiceDrift
          ? cosine > bestAnomalous.cosine : clip.rawDurationSec < bestAnomalous.clip.rawDurationSec))
      ) {
        bestAnomalous = { clip, cosine, foreign };
      }
      if ((foreign && attemptRefs.length && !result.fallbackUsed) || leakRetryRefs !== undefined) {
        if (!await advanceLeakRetry(attemptRefs, attempt)) break;
      }
    }

    if (bestValid) {
      const { clip, speed, sample } = bestValid;
      clip.trace = { ...clip.trace, retryCount, acceptReason: retryCount > 0 ? 'retry_clean' : 'clean' };
      if (voiceConsistency && sample) {
        voiceConsistency.tracker.recordCleanSample(voiceConsistency.speakerKey, sample);
      }
      if (!cacheResult || clip.fallbackUsed || speed !== ttsSpeed || isReusableDubFile(cacheFile)) return clip;
      fs.renameSync(clip.filePath, cacheFile);
      temporaryClips.delete(clip.filePath);
      try {
        writeTtsWordTimings(cacheFile, clip.wordTimings);
      } catch (error) {
        console.warn('[DubAI] Could not save TTS word timings:', error);
      }
      try {
        const stamp = this.getTtsCacheStamp(cacheFile);
        fs.writeFileSync(cacheFile + '.mix-trace.json', JSON.stringify({ stamp, trace: clip.trace }), 'utf-8');
      } catch (error) {
        console.warn('[DubAI] Could not save TTS mix trace:', error);
      }
      return { ...clip, filePath: cacheFile };
    }
    const shortestAnomalous = bestAnomalous?.clip;

    // Keep the dub playable when every usable attempt is still anomalous.
    if (shortestAnomalous) {
      return {
        ...shortestAnomalous,
        fallbackUsed: true,
        trace: { ...shortestAnomalous.trace, retryCount, acceptReason: 'fallback_anomalous' }
      };
    }
    throw new Error('TTS did not produce a playable audio clip.');
  }

  private async rememberCleanDubReference(
    references: Map<string, CleanDubReference>,
    speakerKey: string,
    filePath: string,
    text: string,
    fallbackUsed: boolean,
    clip: Pick<ScheduledClip, 'tempo' | 'maxDurationSec' | 'effectiveDurationSec' | 'rawDurationSec' | 'isShortLine'> &
      { fit?: DubFitInfo },
    workDir: string,
    temporaryClips: Set<string>,
    signal: AbortSignal,
    approvedAudio?: { filePath: string; durationSec: number }
  ): Promise<void> {
    if (!passesContinuityDriftGuard(
      fallbackUsed, clip.maxDurationSec !== undefined || clip.fit?.status === 'clipped',
      clip.tempo, clip.effectiveDurationSec ?? 0
    )) return;

    const [prepared] = approvedAudio ? [approvedAudio] : await this.prepareMixClips(
      [{ ...clip, startMs: 0, filePath }], workDir, temporaryClips, signal
    );
    if (prepared.durationSec < 1.2) {
      if (!approvedAudio) this.removeTemporaryClips(new Set([prepared.filePath]));
      return;
    }
    const referencePath = approvedAudio ? path.join(workDir, `tmp_ref_${crypto.randomUUID()}.wav`) : prepared.filePath;
    if (approvedAudio) {
      temporaryClips.add(referencePath);
      await fs.promises.copyFile(prepared.filePath, referencePath);
    }
    const hash = crypto.createHash('sha256').update(await fs.promises.readFile(referencePath)).digest('hex');
    const previous = references.get(speakerKey);
    references.set(speakerKey, { path: referencePath, text, hash });
    if (previous) this.removeTemporaryClips(new Set([previous.path]));
  }

  private removeTemporaryClips(temporaryClips: Set<string>): void {
    for (const clip of temporaryClips) {
      try { fs.rmSync(clip, { force: true }); } catch {}
    }
  }

  private async prepareKeepOriginalClip(
    { segmentIds, clipStart, clipEnd, volume }: KeepOriginalRange,
    vocalPath: string,
    workDir: string,
    signal: AbortSignal
  ): Promise<ScheduledClip | undefined> {
    signal.throwIfAborted();
    const duration = clipEnd - clipStart;
    if (duration < 0.08 - 1e-9) return undefined;
    const hash = crypto.createHash('md5')
      .update(`origkeep|${vocalPath}|${clipStart.toFixed(3)}|${duration.toFixed(3)}`)
      .digest('hex').slice(0, 12);
    const filePath = path.join(workDir, `keep_orig_${hash}.mp3`);
    const isValid = async (file: string) => {
      const stat = await fs.promises.stat(file).catch(() => undefined);
      return Boolean(stat && stat.size >= 1024 && await this.ctx.probeAudioDuration(file) >= 0.04);
    };
    if (!(await isValid(filePath))) {
      const tempPath = path.join(workDir, `tmp_keep_orig_${crypto.randomUUID()}.mp3`);
      try {
        await execFilePromise('ffmpeg', [
          '-y', '-ss', clipStart.toFixed(3), '-i', vocalPath, '-t', duration.toFixed(3),
          '-map', '0:a:0', '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', tempPath
        ], { signal, maxBuffer: 10 * 1024 * 1024 });
        if (!(await isValid(tempPath))) return undefined;
        await fs.promises.rename(tempPath, filePath);
      } catch (error) {
        if (signal.aborted) throw error;
        return undefined;
      } finally {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
    return {
      segmentIds,
      startMs: Math.round(clipStart * 1000),
      filePath,
      sourceStartSec: 0,
      sourceEndSec: duration,
      tempo: 1,
      fadeInSec: 0.025,
      fadeOutSec: 0.05,
      volume,
      isBackground: false,
      fit: { status: 'fit', tempo: 1 }
    };
  }

  private readPreviousDubManifest(workDir: string, trackPath?: string): DubMixGroup[] {
    if (trackPath) return this.readMixManifest(workDir, trackPath);
    const suffix = '.mix-manifest.json';
    const manifests = fs.readdirSync(workDir)
      .filter((file) => /^dub_track_\d+_.*\.mix-manifest\.json$/.test(file)).sort().reverse();
    for (const name of manifests) {
      const candidate = path.join(workDir, name.slice(0, -suffix.length));
      if (!isReusableDubFile(candidate)) continue;
      const groups = this.readMixManifest(workDir, candidate);
      if (groups.length) return groups;
    }
    return [];
  }

  private readMixManifest(workDir: string, trackPath: string): DubMixGroup[] {
    return readDubMixManifest(path.join(workDir, path.basename(trackPath)));
  }

  private writeMixManifest(
    trackPath: string,
    clips: Array<{
      segmentIds: string[];
      startMs: number;
      durationSec: number;
      trace?: DubMixTrace;
      fit?: DubFitInfo;
      inputFingerprint?: string;
      sourceSegmentIds?: string[];
      lastGoodClip?: LastGoodDubClip;
    }>,
    retainedGroups: DubMixGroup[] = []
  ): void {
    const groups: DubMixGroup[] = clips.map((clip) => ({
      groupId: clip.segmentIds[0],
      segmentIds: clip.segmentIds,
      playStart: clip.startMs / 1000,
      playEnd: clip.startMs / 1000 + clip.durationSec,
      trace: clip.trace,
      inputFingerprint: clip.inputFingerprint,
      sourceSegmentIds: clip.sourceSegmentIds,
      needsReview: clip.fit?.needsReview,
      judgeAccepted: clip.fit?.judgeAccepted,
      fitStatus: clip.fit?.status === 'clipped' ? 'clipped' : undefined,
      reviewReason: clip.fit?.reviewReason,
      lastGoodClip: clip.lastGoodClip
    }));
    writeTextAtomically(`${trackPath}.mix-manifest.json`, JSON.stringify([...retainedGroups, ...groups]));
  }

  private async prepareMixClips<T extends MixClip & {
    sourceStartSec?: number; sourceEndSec?: number; tempo: number; maxDurationSec?: number;
    rawDurationSec?: number; isShortLine?: boolean; fit?: DubFitInfo;
  }>(
    clips: T[],
    workDir: string,
    temporaryClips: Set<string>,
    signal: AbortSignal
  ): Promise<Array<T & { durationSec: number }>> {
    const prepared: Array<T & { durationSec: number }> = [];
    for (const clip of clips) {
      const filePath = path.join(workDir, `tmp_mix_${crypto.randomUUID()}.wav`);
      temporaryClips.add(filePath);
      const hasExplicitSlice =
        clip.sourceStartSec !== undefined &&
        clip.sourceEndSec !== undefined &&
        clip.sourceEndSec > clip.sourceStartSec;
      // Timed clips already have a measured trim window. Keep their time origin intact.
      const trimSilence = !hasExplicitSlice && !clip.fit?.wordTimings?.length &&
        clip.fit?.tailWordRetentionRatio === undefined;
      const sourceDur = trimSilence
        ? clip.rawDurationSec ?? await this.ctx.probeAudioDuration(clip.filePath)
        : 0;
      const softThresholds = clip.isShortLine || (sourceDur > 0 && sourceDur <= 1.8);
      const chain = hasExplicitSlice
        ? [`atrim=start=${clip.sourceStartSec!.toFixed(4)}:end=${clip.sourceEndSec!.toFixed(4)}`, 'asetpts=PTS-STARTPTS']
        : [];
      if (clip.tempo > 1.01) {
        chain.push(`atempo=${Math.min(2, clip.tempo).toFixed(3)}`);
      }
      if (clip.maxDurationSec && clip.maxDurationSec > 0.15) {
        chain.push(`atrim=duration=${clip.maxDurationSec.toFixed(3)}`);
      }
      chain.push('asetpts=N/SR/TB');
      const render = async (filters: string[]) => {
        await this.ctx.runFfmpegSimple([
          '-y', '-i', clip.filePath, '-vn', '-af', filters.join(','), '-c:a', 'pcm_f32le', filePath
        ], signal);
        return this.ctx.probeAudioDuration(filePath);
      };
      const silenceFilters = trimSilence ? [
        `silenceremove=start_periods=1:start_duration=0.02:start_threshold=${softThresholds ? -48 : -42}dB`,
        'areverse',
        `silenceremove=start_periods=1:start_duration=0.02:start_threshold=${softThresholds ? -50 : -46}dB`,
        'areverse'
      ] : [];
      let durationSec = await render([...silenceFilters, ...chain]);
      if (trimSilence && sourceDur >= 0.35 && durationSec < Math.max(0.14, sourceDur * 0.45)) {
        durationSec = await render(chain);
      }
      if (durationSec <= 0) {
        throw new Error('Miks için hazırlanan ses klibinin süresi ölçülemedi.');
      }
      prepared.push({ ...clip, filePath, durationSec });
    }
    return prepared;
  }

  private buildMixFilters(clip: MixClip & { durationSec?: number }, applyBackgroundEq: boolean): string[] {
    const chain: string[] = [];
    if (clip.durationSec !== undefined) {
      const duration = clip.durationSec;
      const fadeIn = Math.min(clip.fadeInSec ?? 0.018, duration * 0.2);
      if (fadeIn >= 0.008) {
        chain.push(`afade=t=in:st=0:d=${fadeIn.toFixed(6)}:curve=qsin`);
      }
      if (duration > 0.18) {
        const fadeOut = Math.min(clip.fadeOutSec ?? 0.045, duration * 0.25);
        if (fadeOut >= 0.012) {
          chain.push(`afade=t=out:st=${(duration - fadeOut).toFixed(6)}:d=${fadeOut.toFixed(6)}:curve=qsin`);
        }
      }
    }
    if (applyBackgroundEq && clip.isBackground) {
      chain.push('highpass=f=180,lowpass=f=4800');
    }
    if (clip.volume !== undefined && Math.abs(clip.volume - 1) > 0.02) {
      chain.push(`volume=${clip.volume.toFixed(2)}`);
    }
    if (clip.startMs > 0) {
      chain.push(`adelay=${clip.startMs}:all=1`);
    }
    return chain;
  }

  private async patchDubTrackWithClips(
    existingDubTrackPath: string,
    clips: Array<MixClip & { durationSec: number }>,
    muteWindows: PlaybackWindow[],
    outputPath: string,
    workDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    const args: string[] = ['-y', '-i', existingDubTrackPath];
    const filterLines: string[] = [];

    const muteExpr = muteWindows
      .map(({ playStart, playEnd }) => `between(t,${playStart.toFixed(6)},${playEnd.toFixed(6)})`)
      .join('+');
    // Evaluate the mute on short frames so MP3 decoder frame boundaries don't leave old syllables audible.
    filterLines.push(`[0:a]asetnsamples=n=64:p=0,volume=0:enable='${muteExpr || '0'}'[base]`);

    const labels: string[] = ['[base]'];
    clips.forEach((clip, idx) => {
      const inputIdx = idx + 1;
      args.push('-i', clip.filePath);

      const chain = this.buildMixFilters(clip, false);
      if (chain.length > 0) {
        filterLines.push(`[${inputIdx}:a]${chain.join(',')}[p${idx}]`);
        labels.push(`[p${idx}]`);
      } else {
        labels.push(`[${inputIdx}:a]`);
      }
    });

    filterLines.push(
      `${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100[out]`
    );

    const scriptPath = path.join(workDir, `filter_${path.basename(outputPath)}.txt`);
    fs.writeFileSync(scriptPath, filterLines.join(';\n'), 'utf-8');
    args.push('-filter_complex_script', scriptPath, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '192k', outputPath);

    try {
      await this.ctx.runFfmpegSimple(args, signal);
    } finally {
      try {
        if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
      } catch {
        // ignore
      }
    }
  }

  private hasSilenceGapInWaveform(
    peaks: number[],
    totalDuration: number,
    fromSec: number,
    toSec: number,
    threshold: number,
    minSilenceSec: number
  ): boolean {
    if (peaks.length === 0 || totalDuration <= 0 || toSec <= fromSec) return false;
    const secPerBucket = totalDuration / peaks.length;
    const startIdx = Math.max(0, Math.floor((fromSec / totalDuration) * peaks.length));
    const endIdx = Math.min(peaks.length - 1, Math.ceil((toSec / totalDuration) * peaks.length));

    let quietRun = 0;
    let maxQuietRun = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      if (peaks[i] < threshold) {
        quietRun++;
        if (quietRun > maxQuietRun) maxQuietRun = quietRun;
      } else {
        quietRun = 0;
      }
    }
    return maxQuietRun * secPerBucket >= minSilenceSec;
  }

  private findSilenceAllowanceAfter(
    peaks: number[],
    totalDuration: number,
    afterSec: number,
    hardLimitSec: number,
    threshold: number
  ): number {
    if (hardLimitSec <= afterSec) return afterSec;
    if (peaks.length === 0 || totalDuration <= 0) {
      return Math.min(hardLimitSec, afterSec + 0.75);
    }

    const secPerBucket = totalDuration / peaks.length;
    const startIdx = Math.max(0, Math.floor((afterSec / totalDuration) * peaks.length));
    const limitIdx = Math.min(peaks.length - 1, Math.floor((hardLimitSec / totalDuration) * peaks.length));

    // Allow extending into trailing silence until a sustained new speech burst (~150ms) appears
    let speechRun = 0;
    const speechBurstBuckets = Math.max(2, Math.round(0.15 / secPerBucket));

    for (let i = startIdx; i <= limitIdx; i++) {
      if (peaks[i] >= threshold) {
        speechRun++;
        if (speechRun >= speechBurstBuckets) {
          const burstStartSec = (i - speechRun) * secPerBucket;
          return Math.max(afterSec, burstStartSec - 0.04);
        }
      } else {
        speechRun = 0;
      }
    }
    return hardLimitSec;
  }

  private snapSegmentsToSpeechEnvelope(
    segments: SynthesizeDubRequest['segments'],
    peaks: number[],
    totalDuration: number,
    threshold: number
  ): {
    segments: SynthesizeDubRequest['segments'];
    snappedCount: number;
    deltasById: Map<string, { snappedStartDelta?: number; snappedEndDelta?: number }>;
  } {
    const deltasById = new Map<string, { snappedStartDelta?: number; snappedEndDelta?: number }>();
    if (!peaks.length || totalDuration <= 0) {
      return { segments, snappedCount: 0, deltasById };
    }

    const uvrSettings = ConfigService.getStudioSettings().uvr;
    const leadPadSec = uvrSettings.snapLeadPaddingMs / 1000;
    const tailPadSec = uvrSettings.snapTailPaddingMs / 1000;
    const minSafeDurationSec = uvrSettings.snapMinSafeDurationSec;

    const secPerBucket = totalDuration / peaks.length;
    let snappedCount = 0;
    const snapped = segments.map((seg) => {
      const rawDur = seg.end - seg.start;
      if (rawDur < Math.max(0.7, minSafeDurationSec)) return seg;
      const minSafeDur = getMinSafeSnapDuration(seg, rawDur, uvrSettings);

      const sIdx = Math.max(0, Math.min(peaks.length - 1, Math.floor((seg.start / totalDuration) * peaks.length)));
      const eIdx = Math.max(sIdx, Math.min(peaks.length - 1, Math.ceil((seg.end / totalDuration) * peaks.length)));

      let firstActive = -1;
      let lastActive = -1;
      for (let i = sIdx; i <= eIdx; i++) {
        if (peaks[i] >= threshold) {
          if (firstActive === -1) firstActive = i;
          lastActive = i;
        }
      }
      if (firstActive === -1 || lastActive <= firstActive) return seg;

      const speechStartSec = firstActive * secPerBucket;
      const speechEndSec = (lastActive + 1) * secPerBucket;

      let newStart = seg.start;
      let newEnd = seg.end;

      const leadSilence = speechStartSec - seg.start;
      if (leadSilence > 0.14 && leadSilence <= 0.65) {
        newStart = Math.min(seg.end - minSafeDur, Math.max(seg.start, speechStartSec - leadPadSec));
      }

      const tailSilence = seg.end - speechEndSec;
      if (tailSilence > 0.22) {
        newEnd = Math.min(seg.end, Math.max(newStart + minSafeDur, speechEndSec + tailPadSec));
      }

      const startDelta = Math.round((newStart - seg.start) * 100) / 100;
      const endDelta = Math.round((newEnd - seg.end) * 100) / 100;
      if (Math.abs(startDelta) >= 0.08 || Math.abs(endDelta) >= 0.12) {
        snappedCount++;
        deltasById.set(seg.id, {
          ...(Math.abs(startDelta) >= 0.08 ? { snappedStartDelta: startDelta } : {}),
          ...(Math.abs(endDelta) >= 0.12 ? { snappedEndDelta: endDelta } : {})
        });
        return { ...seg, start: newStart, end: newEnd };
      }
      return seg;
    });

    return { segments: snapped, snappedCount, deltasById };
  }

  private buildWaveformAwareUtteranceGroups(
    segments: SynthesizeDubRequest['segments'],
    peaks: number[],
    totalDuration: number,
    threshold: number,
    timeline = segments,
    sceneEmotionMap?: ReturnType<typeof deriveSceneEmotionFlow>
  ): Array<ScheduleGroup & {
    segments: GroupSegmentSpan[];
    voice: string;
    forceInstructions?: boolean;
  }> {
    const groups: Array<ScheduleGroup & {
      segments: GroupSegmentSpan[];
      speakerKey: string;
      voice: string;
      forceInstructions?: boolean;
    }> = [];

    // Preserve source adjacency even when snapping filters or reorders cues.
    const positions = new Map(timeline.map((cue, index) => [cue.id, index]));
    let previousIndex = -2;
    let groupHasShortCue = false;
    for (const seg of segments) {
      const text = seg.translatedText.trim();
      if (!text || isKeepOriginalText(text)) continue;
      const index = positions.get(seg.id);
      const adjacent = index !== undefined && index === previousIndex + 1;
      previousIndex = index ?? -2;
      const shortCue = seg.end - seg.start < 2;

      const speaker = seg.speaker?.trim() ?? '';
      const speakerKey = resolveVoiceIdentityKey(speaker, seg);
      const clusterId = seg.voiceCluster || seg.clusterId;
      const style = (seg.speakingStyle || '').trim();
      const prev = groups[groups.length - 1];

      let canMerge = false;
      if (prev && adjacent) {
        const sameVoice = prev.voice === seg.voice;
        const isGenericSpeaker = isGenericSpeakerLabel(speaker);
        const firstDelivery = sceneEmotionMap?.get(prev.segmentIds[0]);
        const currentDelivery = sceneEmotionMap?.get(seg.id);
        const distinctSceneMood = firstDelivery && currentDelivery && (
          firstDelivery.highEmotion !== currentDelivery.highEmotion ||
          (firstDelivery.sceneMood === 'reflective') !== (currentDelivery.sceneMood === 'reflective')
        );
        const distinctStyle = firstDelivery && currentDelivery && firstDelivery.effectiveStyle !== currentDelivery.effectiveStyle;
        const sameIdentifiedSpeaker = !isGenericSpeaker && prev.speakerKey === speakerKey;
        const sameGenericVoice = isGenericSpeaker && Boolean(clusterId) && prev.clusterId === clusterId &&
          prev.speakerKey === speakerKey;
        const plainText = stripInlineAudioTags(text);
        const previousPlainText = stripInlineAudioTags(prev.text);
        const startsWithDialogueDash = /^[-–—]\s*/.test(plainText);
        const gap = seg.start - prev.end;
        const combinedDuration = Math.max(prev.end, seg.end) - prev.start;
        const combinedLength = previousPlainText.length + 1 + plainText.length;
        const prevEndsSentence = /[.!?…]$/.test(previousPlainText);

        const prevVol = prev.explicitVolume ?? 1.0;
        const curVol = typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1.0;
        const shortGroup = groupHasShortCue || shortCue;

        // Path A (classic): mid-sentence continuation (<=0.65s, <=14s) or tight sentence follow-up (<=0.30s, <=14s)
        const baseMaxGap = prevEndsSentence ? 0.3 : 0.65;
        const classicSpeakerAllows = sameIdentifiedSpeaker || (sameGenericVoice && !prevEndsSentence);
        const classicVolumeAllows = Math.abs(prevVol - curVol) <= 0.08;
        const classicCandidate =
          classicSpeakerAllows &&
          classicVolumeAllows &&
          gap <= baseMaxGap + 1e-9 &&
          combinedDuration <= 14 + 1e-9;

        // Path B (DUB-40): same identified speaker short-neighbor merge (<=0.45s gap, <=6.5s total, exact volume)
        const shortNeighborCandidate =
          shortGroup &&
          sameIdentifiedSpeaker &&
          prevVol === curVol &&
          gap <= 0.45 + 1e-9 &&
          combinedDuration <= 6.5 + 1e-9;

        const lastCue = prev.segments[prev.segments.length - 1];
        const cueDuration = lastCue.end - lastCue.start;
        const cueCps = stripInlineAudioTags(lastCue.text).trim().length / cueDuration;
        const tightContinuation = (sameIdentifiedSpeaker || sameGenericVoice) && classicVolumeAllows &&
          gap <= 0.15 + 1e-9 && (cueDuration <= 1.5 + 1e-9 || cueCps > 17) && combinedDuration <= 6.5 + 1e-9;

        if (
          sameVoice &&
          !distinctSceneMood &&
          !startsWithDialogueDash &&
          gap >= -0.05 &&
          combinedLength <= 280 &&
          (tightContinuation || (!distinctStyle && (classicCandidate || shortNeighborCandidate)))
        ) {
          // Classic path blocks >=300ms silence; DUB-40 short-neighbor path allows natural 300-450ms breath pauses
          // (which word_timings splitting re-times cleanly) while still blocking dead silence >=500ms.
          const minSilenceSec = tightContinuation || (shortNeighborCandidate && !classicCandidate) ? 0.5 : 0.3;
          const hasPauseInWave = this.hasSilenceGapInWaveform(
            peaks,
            totalDuration,
            Math.max(0, prev.end - 0.08),
            seg.start + 0.08,
            threshold,
            minSilenceSec
          );
          if (!hasPauseInWave) {
            canMerge = true;
          }
        }
      }

      groupHasShortCue = shortCue || (canMerge && groupHasShortCue);
      if (canMerge && prev) {
        prev.segmentIds.push(seg.id);
        prev.segments.push({ id: seg.id, start: seg.start, end: Math.max(seg.start + 0.25, seg.end), text });
        prev.clusterId ??= clusterId;
        prev.end = Math.max(prev.end, seg.end);
        prev.text = `${prev.text} ${text}`.replace(/\s+/g, ' ').trim();
        if (!prev.speakingStyle && style) {
          prev.speakingStyle = style;
        }
        if (seg.forceInstructions === true) {
          prev.forceInstructions = true;
        } else if (prev.forceInstructions === false && seg.forceInstructions !== false) {
          prev.forceInstructions = undefined;
        }
      } else {
        const segEnd = Math.max(seg.start + 0.25, seg.end);
        groups.push({
          segmentIds: [seg.id],
          segments: [{ id: seg.id, start: seg.start, end: segEnd, text }],
          start: seg.start,
          end: segEnd,
          speaker,
          speakerKey,
          clusterId,
          voice: seg.voice,
          speakingStyle: style,
          forceInstructions: seg.forceInstructions,
          explicitVolume:
            typeof seg.volume === 'number' && Number.isFinite(seg.volume)
              ? Math.min(1.5, Math.max(0.15, seg.volume))
              : undefined,
          text
        });
      }
    }

    return groups.map(({ speakerKey: _s, ...rest }) => rest);
  }

  private isLikelyBackgroundCue(speaker: string, style: string, text: string): boolean {
    const sp = (speaker || '').toLowerCase();
    const st = (style || '').toLowerCase();
    const tx = stripInlineAudioTags(text || '');
    if (
      /\b(kalabalık|kalabalik|arka plan|arkaplan|radyo|spiker|anons|dış ses|dis ses|fısıltı|fisilti|köylü|koylu|kalabalık|crowd|background|radio|tv|announcer|whisper|chatter|murmur|distant|pa system|passerby)\b/i.test(
        sp
      )
    ) {
      return true;
    }
    if (/\b(whisper|quietly|softly|distant|background|mutter|murmur|faintly)\b/i.test(st)) {
      return true;
    }
    if (/^[\[(].*[\])]$/.test(tx)) {
      return true;
    }
    return false;
  }

  private createClipScheduler(
    groups: ScheduleGroup[],
    peaks: number[],
    totalDuration: number,
    threshold: number,
    studio: StudioSettings
  ): {
    schedule: (
      index: number, filePath: string, rawDurationSec: number,
      wordTimings?: TtsWordTiming[], appliedTtsSpeed?: number, trace?: DubMixTrace, preview?: boolean
    ) => ScheduledClip;
    estimateHardSlot: (index: number) => number;
    capture: (index: number) => (audio: TtsClip, endLimit?: number) => ScheduledClip;
    commit: (index: number, clip: ScheduledClip) => void;
  } {
    // 1. Count speaker prominence across the project so main characters are prioritized over one-off background voices
    const speakerCounts = new Map<string, number>();
    for (const g of groups) {
      const key = g.speaker.trim().toLowerCase();
      if (key) {
        speakerCounts.set(key, (speakerCounts.get(key) || 0) + 1);
      }
    }

    // 2. Detect genuinely overlapping speech pairs and classify the secondary voice as background
    const isOverlappingBg = new Array<boolean>(groups.length).fill(false);
    const isCueBg = groups.map((g) => this.isLikelyBackgroundCue(g.speaker, g.speakingStyle, g.text));
    const wordCounts = groups.map((g) => tokenizeComparableWords(g.text).length);

    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i];
        const b = groups[j];
        if (b.start >= a.end - 0.1) break; // sorted by start

        const overlapSec = Math.min(a.end, b.end) - Math.max(a.start, b.start);
        const sameSpeaker = shouldTreatOverlapAsSameSpeaker(a, b, overlapSec);

        if (overlapSec >= 0.35 && !sameSpeaker) {
          // Decide which of the two overlapping lines is the background speech
          if (isCueBg[i] && !isCueBg[j]) {
            isOverlappingBg[i] = true;
          } else if (isCueBg[j] && !isCueBg[i]) {
            isOverlappingBg[j] = true;
          } else {
            const countA = speakerCounts.get(a.speaker.trim().toLowerCase()) || 1;
            const countB = speakerCounts.get(b.speaker.trim().toLowerCase()) || 1;
            const durA = a.end - a.start;
            const durB = b.end - b.start;

            // Score foreground priority: speaker prominence + duration + started-earlier lead
            const scoreA = countA * 2 + durA + 0.5;
            const scoreB = countB * 2 + durB;
            if (scoreA >= scoreB) {
              isOverlappingBg[j] = true;
            } else {
              isOverlappingBg[i] = true;
            }
          }
        }
      }
    }

    // A near-simultaneous cue must not leave a substantial line with only the 300ms slot floor.
    const foregroundIndices: number[] = [];
    for (const [i, next] of groups.entries()) {
      if (isOverlappingBg[i]) continue;
      while (foregroundIndices.length > 0) {
        const prevIndex = foregroundIndices[foregroundIndices.length - 1];
        const grp = groups[prevIndex];
        const duration = grp.end - grp.start;
        const lead = next.start - grp.start;
        const overlapSec = Math.min(grp.end, next.end) - Math.max(grp.start, next.start);
        const severeLongOverlap = duration >= 3.0 && overlapSec >= Math.max(1.5, duration * 0.5) && lead < Math.min(2.2, duration * 0.45);
        if (
          !severeLongOverlap &&
          (next.start >= grp.end - 0.5 || lead >= Math.min(1, duration * 0.45) ||
            (wordCounts[prevIndex] < 4 && duration < 1.5))
        ) break;

        if (next.end - next.start <= duration) {
          isOverlappingBg[i] = true;
          break;
        }
        isOverlappingBg[prevIndex] = true;
        foregroundIndices.pop();
      }
      if (!isOverlappingBg[i]) foregroundIndices.push(i);
    }

    const maxTtsSpeed = studio.dubbing.maxTtsSpeed;
    const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;
    const bgDefaultVol = studio.speaker.autoDuckOverlap ? 0.32 : 1.0;

    let prevForegroundEndSec = 0;

    const nextForeground = (index: number) => {
      for (let i = index + 1; i < groups.length; i++) {
        if (!isOverlappingBg[i]) return groups[i];
      }
      return undefined;
    };
    const bgSlotDuration = (group: ScheduleGroup) => Math.max(0.35, group.end - group.start + 0.35);
    const estimateHardSlot = (index: number) => {
      const group = groups[index];
      if (isOverlappingBg[index]) return bgSlotDuration(group);
      const next = nextForeground(index);
      return Math.max(0.3, (next ? next.start - 0.07 : totalDuration + 2) - group.start);
    };

    const fit = (
      i: number, filePath: string, rawDurationSec: number,
      wordTimings: TtsWordTiming[] | undefined, appliedTtsSpeed: number | undefined, trace: DubMixTrace | undefined,
      previousEnd: number, endLimit?: number
    ): ScheduledClip => {
      const grp = groups[i];
      const overlappingBackground = isOverlappingBg[i];
      const cueBackground = isCueBg[i];
      const isShortLine = grp.end - grp.start <= 1.5 || wordCounts[i] <= 3;
      const { appliedTtsSpeed: ttsFactor, maxAtempo, softMaxAtempo } =
        computeRemainingTempoBudget(maxTtsSpeed, appliedTtsSpeed);

      const effectiveTtsDur =
        rawDurationSec > 0
          ? (wordTimings?.length || isShortLine ? rawDurationSec : Math.max(0.2, rawDurationSec - 0.06))
          : Math.max(0.3, grp.end - grp.start);

      if (overlappingBackground) {
        // Overlapping background speech: play at its true simultaneous timestamp with ducked volume
        // and cinema background EQ so it never drowns out the foreground speaker or shifts main dialogue
        const slotDur = bgSlotDuration(grp);
        const bgMaxAtempo = Math.min(computeRemainingTempoBudget(1.35, appliedTtsSpeed).maxAtempo, maxAtempo);
        let tempo = 1;
        let maxDurationSec: number | undefined;
        if (effectiveTtsDur > slotDur * 1.05) {
          tempo = Math.min(bgMaxAtempo, Math.max(1.02, effectiveTtsDur / slotDur));
          if (effectiveTtsDur / tempo > slotDur + 0.15) {
            maxDurationSec = slotDur + 0.1;
          }
        }
        const bgVol = grp.explicitVolume !== undefined ? grp.explicitVolume : bgDefaultVol;
        const { fit, durationSec: bgFinalDur, tempo: fittedTempo, maxDurationSec: fittedLimit } = fitClipTail({
          words: wordTimings, rawDurationSec, effectiveDurationSec: effectiveTtsDur,
          slotSec: slotDur, tempo, ttsFactor, maxAtempo: bgMaxAtempo, maxDurationSec
        });
        return {
          segmentIds: grp.segmentIds,
          startMs: Math.max(0, Math.round(grp.start * 1000)),
          filePath,
          tempo: fittedTempo,
          maxDurationSec: fittedLimit,
          effectiveDurationSec: bgFinalDur,
          slotDurationSec: slotDur,
          rawDurationSec,
          isShortLine,
          fadeInSec: 0.025,
          fadeOutSec: fittedLimit ? adjacentFadeSec : 0.06,
          volume: bgVol,
          isBackground: true,
          fit,
          trace: withTailRetentionTrace(trace, fit)
        };
      }

      // Find next foreground group so background murmurs don't artificially constrain the main speaker
      const nextFgGrp = nextForeground(i);

      // Never start before the previous foreground dubbed clip has finished (+ 50ms breathing room)
      const startSec = Math.max(grp.start, previousEnd > 0 ? previousEnd + 0.05 : 0);

      // Hard ceiling before the next foreground group starts (leave 70ms clean separation)
      const ceiling = nextFgGrp
        ? Math.max(startSec + 0.3, nextFgGrp.start - 0.07)
        : Math.max(totalDuration + 2, startSec + effectiveTtsDur);
      const hardCeilingSec = endLimit === undefined ? ceiling : Math.min(ceiling, Math.max(startSec + 0.3, endLimit));

      // Check waveform for trailing silence after grp.end so we don't needlessly speed up or cut off
      const silenceEndSec = this.findSilenceAllowanceAfter(
        peaks,
        totalDuration,
        grp.end,
        Math.min(hardCeilingSec, grp.end + 1.4),
        threshold
      );
      let preferredEndSec = Math.max(grp.end, silenceEndSec);
      if (isShortLine) {
        preferredEndSec = Math.max(preferredEndSec, Math.min(hardCeilingSec, grp.end + 0.30));
      }
      const hardSlotDur = Math.max(0.3, hardCeilingSec - startSec);
      const preferredSlotDur = Math.min(hardSlotDur, Math.max(0.3, preferredEndSec - startSec));

      let tempo = 1;
      let maxDurationSec: number | undefined;
      const softMaxTempo = softMaxAtempo;
      const softSlotFactor = Math.min(1.35 / ttsFactor, maxAtempo);

      if (effectiveTtsDur <= preferredSlotDur) {
        tempo = 1;
      } else if (effectiveTtsDur <= hardSlotDur * softSlotFactor) {
        const targetDur = Math.min(hardSlotDur, Math.max(preferredSlotDur, effectiveTtsDur / 1.18));
        tempo = Math.min(softMaxTempo, Math.max(1.02, effectiveTtsDur / targetDur));
      } else {
        tempo = maxAtempo;
        if (effectiveTtsDur / tempo > hardSlotDur + 0.04) {
          maxDurationSec = hardSlotDur;
        }
      }

      const fitted = fitClipTail({
        words: wordTimings, rawDurationSec, effectiveDurationSec: effectiveTtsDur,
        slotSec: hardSlotDur, tempo, ttsFactor, maxAtempo, maxDurationSec
      });
      ({ tempo, maxDurationSec } = fitted);
      const { durationSec: finalDur, fit } = fitted;

      const tightPrev = previousEnd > 0 && startSec - previousEnd < 0.15;
      const tightNext = Boolean(nextFgGrp && nextFgGrp.start - (startSec + finalDur) < 0.16);
      const fadeInSec = tightPrev ? 0.025 : 0.018;
      const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;
      const finalVol =
        grp.explicitVolume !== undefined ? grp.explicitVolume : cueBackground ? 0.68 : 1.0;

      return {
        segmentIds: grp.segmentIds,
        startMs: Math.max(0, Math.round(startSec * 1000)),
        hardCeilingSec,
        slotDurationSec: preferredSlotDur,
        filePath,
        tempo,
        maxDurationSec,
        effectiveDurationSec: finalDur,
        rawDurationSec,
        isShortLine,
        fadeInSec,
        fadeOutSec,
        volume: finalVol,
        isBackground: cueBackground || finalVol <= 0.65,
        fit,
        trace: withTailRetentionTrace(trace, fit)
      };
    };
    const commit = (index: number, clip: ScheduledClip) => {
      if (!isOverlappingBg[index]) {
        const start = Math.max(groups[index].start, prevForegroundEndSec > 0 ? prevForegroundEndSec + 0.05 : 0);
        prevForegroundEndSec = start + (clip.effectiveDurationSec ?? 0);
      }
    };
    const schedule = (
      index: number, filePath: string, rawDurationSec: number, wordTimings?: TtsWordTiming[],
      appliedTtsSpeed?: number, trace?: DubMixTrace, preview = false
    ) => {
      const clip = fit(index, filePath, rawDurationSec, wordTimings, appliedTtsSpeed, trace, prevForegroundEndSec);
      if (!preview) commit(index, clip);
      return clip;
    };
    const capture = (index: number) => {
      const previousEnd = prevForegroundEndSec;
      return (audio: TtsClip, endLimit?: number) => fit(
        index, audio.filePath, audio.rawDurationSec, audio.wordTimings, audio.appliedTtsSpeed, audio.trace, previousEnd, endLimit
      );
    };
    return { schedule, estimateHardSlot, capture, commit };
  }

  async exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    requireSourceMedia(req.sourceFilePath);
    if (req.mixMode === 'instrumental') {
      if (!req.instrumentalPath || !fs.existsSync(req.instrumentalPath)) {
        throw new Error('Arka plan müziği dışa aktarımı için önce UVR adımını çalıştırmalısınız.');
      }
    } else if (req.mixMode === 'vocal') {
      if (!req.vocalPath || !fs.existsSync(req.vocalPath)) {
        throw new Error('Vokal kanalı dışa aktarımı için önce UVR adımını çalıştırmalısınız.');
      }
    } else if (req.mixMode !== 'original' && (!req.dubTrackPath || !fs.existsSync(req.dubTrackPath))) {
      throw new Error('Dışa aktarmak için önce dublaj kanalını üretmelisiniz.');
    }

    const baseDir = this.ctx.getProjectSubDir(req.projectId, 'exports');
    const safeName = (req.defaultFileName || 'dubai_export').replace(/[^a-zA-Z0-9._-]/g, '_');
    const saveResult = await dialog.showSaveDialog({
      title: 'Dublajlı Videoyu Kaydet',
      defaultPath: path.join(baseDir, `${safeName}_dubbed.mp4`),
      filters: [{ name: 'MP4 Video', extensions: ['mp4'] }]
    });

    if (saveResult.canceled || !saveResult.filePath) {
      return null;
    }

    const probe = await this.deps.inspectMedia(req.sourceFilePath);
    const outPath = saveResult.filePath;
    const useGpu = Boolean(ConfigService.get('useGpu'));
    const videoArgs =
      probe.videoCodec === 'h264'
        ? ['-c:v', 'copy']
        : useGpu
          ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '22', '-pix_fmt', 'yuv420p']
          : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p'];

    let args: string[];
    if (req.mixMode === 'original') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-map',
        '0:v:0',
        ...(probe.hasAudio ? ['-map', '0:a:0'] : []),
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'vocal') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.vocalPath!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'instrumental') {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.instrumentalPath!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.mixMode === 'dubbed' || !probe.hasAudio) {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.dubTrackPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        // Pad short dialogue with silence so -shortest stops at the video end.
        '-af',
        'apad',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else if (req.instrumentalPath && fs.existsSync(req.instrumentalPath)) {
      // Studio-grade mix: UVR Instrumental (music + SFX, zero original vocals) + Dubbed track
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.instrumentalPath,
        '-i',
        req.dubTrackPath,
        '-filter_complex',
        '[1:a]volume=0.9[inst];[2:a]volume=1.0[dub];[inst][dub]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    } else {
      args = [
        '-y',
        '-i',
        req.sourceFilePath,
        '-i',
        req.dubTrackPath,
        '-filter_complex',
        '[0:a]volume=0.22[orig];[1:a]volume=1.0[dub];[orig][dub]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        ...videoArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outPath
      ];
    }

    this.ctx.emitProgress('export', 'Dublajlı video dışa aktarılıyor...', 5);
    await this.ctx.runFfmpegWithProgress(args, probe.duration, 'export', 'Dublajlı video dışa aktarılıyor...');
    this.ctx.emitProgress('export', 'Video dışa aktarıldı.', 100);
    return outPath;
  }

  private async mixSegmentsIntoTrack(
    clips: Array<MixClip & { durationSec: number }>,
    outputPath: string,
    workDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (clips.length === 0) {
      throw new Error('Mikslenecek ses klibi yok.');
    }

    const chunkSize = 35;
    if (clips.length <= chunkSize) {
      this.ctx.emitProgress('dub', 'Dublaj kanalı birleştiriliyor...', 90);
      await this.runAmixChunk(clips, outputPath, workDir, false, signal);
      return;
    }

    const totalChunks = Math.ceil(clips.length / chunkSize);
    const chunkFiles: MixClip[] = [];

    for (let i = 0; i < clips.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }
      const chunkIdx = Math.floor(i / chunkSize) + 1;
      const pct = 85 + Math.round((chunkIdx / (totalChunks + 1)) * 11);
      this.ctx.emitProgress('dub', `Dublaj miksleniyor (parça ${chunkIdx}/${totalChunks})...`, pct);

      const slice = clips.slice(i, i + chunkSize);
      const chunkBaseMs = slice[0].startMs;
      // Use relative offsets inside each chunk so FFmpeg doesn't encode minutes of leading silence
      const relativeSlice = slice.map((clip) => ({ ...clip, startMs: clip.startMs - chunkBaseMs }));
      const chunkOut = path.join(workDir, `${path.basename(outputPath)}.chunk_${i}.wav`);
      await this.runAmixChunk(relativeSlice, chunkOut, workDir, true, signal);
      chunkFiles.push({ startMs: chunkBaseMs, filePath: chunkOut });
    }

    this.ctx.emitProgress('dub', 'Final dublaj kanalı oluşturuluyor...', 96);
    await this.runAmixChunk(chunkFiles, outputPath, workDir, false, signal);

    // Clean up temporary WAV chunks
    for (const c of chunkFiles) {
      try {
        if (fs.existsSync(c.filePath)) fs.unlinkSync(c.filePath);
      } catch {
        // ignore cleanup errors
      }
    }
  }

  private async runAmixChunk(
    clips: Array<MixClip & { durationSec?: number }>,
    outputPath: string,
    workDir: string,
    asWav: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    const args: string[] = ['-y'];
    const filterLines: string[] = [];
    const labels: string[] = [];

    clips.forEach((clip, idx) => {
      args.push('-i', clip.filePath);
      const chain = this.buildMixFilters(clip, true);

      if (chain.length > 0) {
        filterLines.push(`[${idx}:a]${chain.join(',')}[a${idx}]`);
        labels.push(`[a${idx}]`);
      } else {
        labels.push(`[${idx}:a]`);
      }
    });

    if (clips.length > 1) {
      filterLines.push(
        `${labels.join('')}amix=inputs=${clips.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100[out]`
      );
    }
    const scriptPath = path.join(workDir, `filter_${path.basename(outputPath)}.txt`);
    if (filterLines.length > 0) {
      fs.writeFileSync(scriptPath, filterLines.join(';\n'), 'utf-8');
      args.push('-filter_complex_script', scriptPath, '-map', clips.length === 1 ? labels[0] : '[out]');
    }

    if (asWav) {
      args.push('-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', outputPath);
    } else {
      args.push('-c:a', 'libmp3lame', '-b:a', '192k', outputPath);
    }

    try {
      await this.ctx.runFfmpegSimple(args, signal);
    } finally {
      if (filterLines.length > 0) {
        this.removeTemporaryClips(new Set([scriptPath]));
      }
    }
  }
}
