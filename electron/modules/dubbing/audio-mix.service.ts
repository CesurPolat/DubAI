import { dialog } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import { ConfigService, type StudioSettings } from '../../services/config.service';
import type { TtsOptions, TtsReferenceEntry, TtsSynthesisResult, TtsWordTiming } from '../ai/ai.types';
import { readTtsWordTimings, writeTtsWordTimings } from '../ai/tts-client.service';
import type { DubbingContext } from './dubbing-context';
import type { OverlapSeparationService } from './overlap-separation.service';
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
  type ExportVideoRequest,
  type MediaProbeResult,
  type PartialDubRequest,
  type PartialDubResult,
  type SynthesizeDubRequest,
  type SynthesizeDubResult
} from './dubbing.types';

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

interface DubMixTrace {
  refHash?: string;
  refMode?: string;
  camCosine?: number;
  retryCount?: number;
  acceptReason?: 'clean' | 'retry_clean' | 'fallback_anomalous';
  tailWordRetentionRatio?: number;
  asrCoverage?: number;
  asrReason?: AsrAnomalyReason;
}

interface DubMixGroup extends PlaybackWindow {
  groupId: string;
  segmentIds: string[];
  trace?: DubMixTrace;
}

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
  tempo: number;
  maxDurationSec?: number;
  effectiveDurationSec?: number;
  rawDurationSec?: number;
  isShortLine?: boolean;
  volume: number;
  fit: DubFitInfo;
  trace?: DubMixTrace;
}

interface TtsClip extends TtsSynthesisResult {
  filePath: string;
  rawDurationSec: number;
  appliedTtsSpeed?: number;
  trace?: DubMixTrace;
}

interface ClipAsrCheck {
  verifier: AsrClipVerifier;
  mode: StudioSettings['dubbing']['asrVerification'];
  estimateTempo: (clip: TtsClip) => number;
}

const cjkSpeechScript = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const genericSpeakerRoles = new Set([
  'speaker', 'spk', 'konusmaci', 'male', 'female', 'man', 'woman', 'boy', 'girl', 'child', 'adult',
  'erkek', 'kadin', 'adam', 'cocuk', 'kiz', 'oglan', 'guard', 'soldier', 'villager', 'doctor',
  'doktor', 'gorevli', 'attendant', 'nurse', 'hemsire', 'muhafiz', 'asker', 'koylu', 'student',
  'ogrenci', 'extra', 'figuran', 'servant', 'hizmetci', 'maid', 'noble', 'soylu', 'anlatici',
  'narrator', 'crowd', 'kalabalik'
]);

function isGenericSpeakerLabel(speaker: string): boolean {
  const key = speaker.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
  return /^(?:unknown|bilinmeyen)(?:[\s_-]+.*)?$/.test(key) ||
    genericSpeakerRoles.has(key.replace(/[\s_-]*\d+$/, ''));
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
  const ranges: KeepOriginalRange[] = [];
  for (const seg of segments) {
    if (!isKeepOriginalText(seg.translatedText) || seg.end - seg.start < 0.08 - 1e-9) continue;
    const clipStart = clamp(seg.start);
    const clipEnd = clamp(seg.end);
    if (!Number.isFinite(clipEnd - clipStart) || clipEnd <= clipStart) continue;
    ranges.push({
      segmentIds: [seg.id], clipStart, clipEnd,
      volume: typeof seg.volume === 'number' && Number.isFinite(seg.volume) ? seg.volume : 1
    });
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

    const totalEffectiveTempo = Math.round(tempo * ttsFactor * 100) / 100;
    const trimmedSec = maxDurationSec
      ? Math.max(0, Math.round((subRawDur / tempo - maxDurationSec) * 100) / 100)
      : undefined;
    const fit = fitWordTimings(slice.words, tempo, subRawDur, maxDurationSec, totalEffectiveTempo, trimmedSec);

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
      fit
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

  async synthesizeDub(req: SynthesizeDubRequest): Promise<SynthesizeDubResult> {
    const timeline = [...req.segments].sort((a, b) => a.start - b.start || a.end - b.end);
    const rawTargets = timeline.filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText));
    if (rawTargets.length === 0) {
      throw new Error('Dublaj üretmek için önce çevrilmiş altyazı segmentleri gerekir.');
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName,
      ttsOpOverride: 'tts'
    });
    const workDir = this.ctx.getProjectSubDir(req.projectId, 'dubs');
    const cacheDir = this.ctx.getSharedTtsCacheDir();

    const studio = ConfigService.getStudioSettings();
    const { isFreeModel, isOpenRouter, cacheSalt } = this.ctx.gptService.getActiveTtsSignature();
    const uvrVocalPath = this.deps.findCachedUvrVocalPath(req.projectId);
    const cleanVocalPath =
      uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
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
    const speakerRefMap =
      effectiveMaxRefs > 0 && !signal.aborted
        ? await this.deps.prepareSpeakerReferenceClips(
            req.projectId,
            refSourcePath,
            req.segments,
            effectiveMaxRefs,
            separatedSegmentClips
          )
        : new Map<string, string[]>();
    const continuityMode = studio.dubbing.ttsRefMode === 'continuity-3ref';
    const concurrency = continuityMode || isFreeModel || isOpenRouter ? 1 : 2;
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
      ? this.deps.snapSegmentsToSpeechEnvelope(rawTargets, origPeaks, totalDuration, speechThreshold)
      : this.snapSegmentsToSpeechEnvelope(rawTargets, origPeaks, totalDuration, speechThreshold);
    const alignedTargets = snapResult.segments.sort((a, b) => a.start - b.start || a.end - b.end);

    // 2. Smart waveform-aware SRT merging: merge consecutive same-speaker lines ONLY when
    // there is no real speech pause/silence gap in the original waveform between them.
    const groups = this.buildWaveformAwareUtteranceGroups(
      alignedTargets,
      origPeaks,
      totalDuration,
      speechThreshold,
      timeline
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

    const synthesizedGroups: Array<ScheduleGroup & TtsClip> = [];
    const initialScheduler = this.createClipScheduler(groups, origPeaks, totalDuration, speechThreshold, studio);
    const continuitySchedule = continuityMode ? initialScheduler.schedule : undefined;
    const continuityClips: ScheduledClip[] = [];
    const lastCleanTrDubRef = new Map<string, CleanDubReference>();
    const camWorker = studio.dubbing.voiceConsistencyCheck
      ? new PersistentCamVoiceWorker(this.ctx.getSpeakerModelsDir())
      : null;
    const voiceConsistencyTracker = new VoiceConsistencyTracker();
    let completed = 0;
    let cursor = 0;
    let workerFailed = false;
    const temporaryClips = new Set<string>();
    const asrVerifier = this.createJobAsrVerifier(studio.dubbing, workDir, signal, req.targetLang);

    try {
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
          const text = grp.text;
          const style = grp.speakingStyle;
          const forceInst = grp.forceInstructions;
          const speakerKey = (grp.speaker || 'konuşmacı 1').trim().toLowerCase();
          const refResult = await this.deps.resolveSegmentReferences({
            projectId: req.projectId, sourceFilePath: refSourcePath, timeline: req.segments,
            group: grp, speakerKey, fixedRefs: speakerRefMap.get(speakerKey) || [], separatedSegmentClips,
            previousDub: lastCleanTrDubRef.get(speakerKey), maxRefs: effectiveMaxRefs,
            settings: studio.dubbing, forceInstructions: forceInst
          });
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
          const textKey = this.getTtsCacheKey(cacheSalt, studio.dubbing.ttsRefMode, refHash, grp.voice, style, effectiveForceInst, studio.dubbing.maxTtsSpeed, text, ttsSpeed, refCap.supportsWordTimings);
          const exactFile = path.join(cacheDir, `clip_${textKey}.mp3`);
          const indexedName = textIndex[textKey];
          const indexedFile = indexedName ? path.join(cacheDir, indexedName) : '';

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

          let prepared = isCached
            ? await this.readCachedTtsClip(outFile, cleanText, ttsSpeed, { refHash, refMode: studio.dubbing.ttsRefMode }, asrCheck)
            : undefined;
          isCached = prepared !== undefined;
          if (!prepared) {
            const synthesize = (instructions: string, retryCount = 0) => this.synthesizeTtsClip(
              exactFile, temporaryClips, retryCount === 0,
              {
                cleanText, signal, ttsSpeed, supportsSpeed: refCap.supportsSpeed, refs,
                refHash, refMode: studio.dubbing.ttsRefMode, retryCount, asrCheck,
                fixedRef: speakerRefMap.get(speakerKey)?.[0],
                ...(camWorker ? { voiceConsistency: { speakerKey, worker: camWorker, tracker: voiceConsistencyTracker } } : {})
              },
              (stagedFile, attemptRefs, options) => this.ctx.runWithRateLimitRetry(
                () => this.ctx.gptService.synthesizeSpeech(text, grp.voice, stagedFile, signal, instructions, attemptRefs, effectiveForceInst, options),
                'dub', pctBefore, signal
              )
            );
            let result: Awaited<ReturnType<AudioMixService['synthesizeTtsClip']>> | undefined;
            try {
              result = await synthesize(style);
            } catch (err) {
              if (this.ctx.isModerationError(err)) {
                if (style) {
                  try {
                    result = await synthesize('', 1);
                  } catch (retryErr) {
                    if (!this.ctx.isModerationError(retryErr)) throw retryErr;
                  }
                }
                if (!result) {
                  console.warn(`[DubAI] İçerik filtresi nedeniyle atlandı (${grp.segmentIds.join(',')}): ${text}`);
                  completed++;
                  const pctSkip = 6 + Math.round((completed / groups.length) * 72);
                  this.ctx.emitProgress(
                    'dub',
                    `Dublaj (${completed}/${groups.length}) — 1 konuşma filtre nedeniyle atlandı`,
                    pctSkip
                  );
                  continue;
                }
              } else {
                throw err;
              }
            }
            prepared = result;
            outFile = result.filePath;
            if (outFile === exactFile) {
              textIndex[textKey] = path.basename(outFile);
              saveTextIndex();
            }
            if (paceDelayMs > 0 && cursor < groups.length) {
              await this.ctx.sleepCancellable(paceDelayMs, signal);
            }
          } else if (!textIndex[textKey]) {
            textIndex[textKey] = path.basename(outFile);
            saveTextIndex();
          }

          const { rawDurationSec, fallbackUsed, wordTimings, appliedTtsSpeed, trace } = prepared;
          synthesizedGroups.push({ ...grp, ...prepared });
          if (continuitySchedule) {
            const clip = continuitySchedule(index, outFile, rawDurationSec, wordTimings, appliedTtsSpeed, trace);
            continuityClips.push(clip);
            if (effectiveMaxRefs > 1 && rawDurationSec > 0) {
              await this.rememberCleanDubReference(
                lastCleanTrDubRef, speakerKey, outFile, text, fallbackUsed, clip, workDir, temporaryClips, signal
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

      if (signal.aborted) {
        throw new Error('İşlem kullanıcı tarafından iptal edildi.');
      }

      synthesizedGroups.sort((a, b) => a.start - b.start || a.end - b.end);

      // 3. Waveform-aware zero-overlap scheduling, natural tempo fitting & background speech ducking
      this.ctx.emitProgress('dub', 'Konuşmalar hizalanıyor ve arka plan konuşmaları dengeleniyor...', 81);
      const rawScheduledClips = continuityClips;
      if (!continuitySchedule) {
        const { schedule } = this.createClipScheduler(synthesizedGroups, origPeaks, totalDuration, speechThreshold, studio);
        for (const [index, group] of synthesizedGroups.entries()) {
          rawScheduledClips.push(
            schedule(index, group.filePath, group.rawDurationSec, group.wordTimings, group.appliedTtsSpeed, group.trace)
          );
        }
      }
      const groupByFirstId = new Map(synthesizedGroups.map((g) => [g.segmentIds[0], g]));
      const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;
      const scheduledClips: ScheduledClip[] = [];
      for (const clip of rawScheduledClips) {
        const grp = groupByFirstId.get(clip.segmentIds[0]);
        const splits =
          grp && grp.segments && grp.segments.length >= 2 && !clip.isBackground && grp.wordTimings?.length
            ? planGroupedClipSplits({
                segments: grp.segments,
                rawDurationSec: grp.rawDurationSec,
                wordTimings: grp.wordTimings,
                groupStartSec: clip.startMs / 1000,
                hardCeilingSec: clip.hardCeilingSec ?? (clip.startMs / 1000 + Math.max(grp.end - grp.start, grp.rawDurationSec) + 0.5),
                maxTtsSpeed: studio.dubbing.maxTtsSpeed,
                appliedTtsSpeed: grp.appliedTtsSpeed,
                adjacentFadeSec
              })
            : undefined;
        if (splits) {
          for (const part of splits) {
            scheduledClips.push({
              segmentIds: [part.segmentId],
              startMs: Math.max(0, Math.round(part.startSec * 1000)),
              filePath: clip.filePath,
              sourceStartSec: part.sourceStartSec,
              sourceEndSec: part.sourceEndSec,
              tempo: part.tempo,
              maxDurationSec: part.maxDurationSec,
              effectiveDurationSec: part.effectiveDurationSec,
              fadeInSec: part.fadeInSec,
              fadeOutSec: part.fadeOutSec,
              volume: clip.volume,
              isBackground: clip.isBackground,
              fit: part.fit,
              trace: withTailRetentionTrace(grp?.trace, part.fit)
            });
          }
        } else {
          scheduledClips.push(clip);
        }
      }
      scheduledClips.sort((a, b) => a.startMs - b.startMs);
      const backgroundDuckCount = scheduledClips.filter(
        (c) => c.isBackground || c.volume < 0.95
      ).length;
      const fitBySegmentId: Record<string, DubFitInfo> = {};
      for (const clip of scheduledClips) {
        for (const sid of clip.segmentIds) {
          const snapDelta = snapResult.deltasById.get(sid);
          fitBySegmentId[sid] = {
            ...clip.fit,
            ...(snapDelta ? snapDelta : {})
          };
        }
      }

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
      const preparedClips = await this.prepareMixClips(scheduledClips, workDir, temporaryClips, signal);
      await this.mixSegmentsIntoTrack(preparedClips, dubTrackPath, workDir, signal);
      this.writeMixManifest(dubTrackPath, preparedClips);

      this.ctx.emitProgress('dub', 'Dublaj kanalı hazır.', 100);
      return {
        dubTrackPath,
        synthesizedIds: synthesizedGroups.flatMap((g) => g.segmentIds),
        groupCount: synthesizedGroups.length,
        backgroundDuckCount,
        snappedCount: snapResult.snappedCount,
        fitBySegmentId
      };
    } finally {
      await asrVerifier?.close();
      camWorker?.dispose();
      this.removeTemporaryClips(temporaryClips);
      this.ctx.endJob(controller);
    }
  }

  async synthesizePartialDub(req: PartialDubRequest): Promise<PartialDubResult> {
    const requestedIds = new Set(req.targetSegmentIds || []);
    const targetIdSet = new Set(requestedIds);
    const workDir = this.ctx.getProjectSubDir(req.projectId, 'dubs');
    const existingTrack = req.existingDubTrackPath;
    const baseTrack = existingTrack && fs.existsSync(existingTrack) && fs.statSync(existingTrack).size > 1024
      ? existingTrack
      : undefined;
    const previousGroups = baseTrack ? this.readMixManifest(workDir, baseTrack) : [];
    for (const group of previousGroups) {
      if (group.segmentIds.some((id) => requestedIds.has(id))) {
        for (const id of group.segmentIds) targetIdSet.add(id);
      }
    }
    const uvrVocalPath = this.deps.findCachedUvrVocalPath(req.projectId);
    const cleanVocalPath = uvrVocalPath && fs.existsSync(uvrVocalPath) ? uvrVocalPath : undefined;
    const hasKeepOriginal = req.segments.some((seg) => isKeepOriginalText(seg.translatedText));
    const vocalDur = cleanVocalPath && hasKeepOriginal ? await this.ctx.probeAudioDuration(cleanVocalPath) : 0;
    const keepOrigRanges = mergeKeepOriginalSegments(req.segments, vocalDur);
    const allSorted = req.segments
      .filter((s) => s.translatedText.trim().length > 0 && !isKeepOriginalText(s.translatedText))
      .sort((a, b) => a.start - b.start || a.end - b.end);

    // A patch mutes a playback window. Restore every clip that shares it, including
    // all members of both the previous manifest groups and the new original ranges.
    const overlapOnlyIds = new Set<string>();
    const originalIds = new Set(keepOrigRanges.flatMap((range) => range.segmentIds));
    const patchableSegments = cleanVocalPath
      ? [...allSorted, ...req.segments.filter(({ id }) => originalIds.has(id))]
      : allSorted;
    const linkedGroups = [...previousGroups, ...keepOrigRanges];
    let previousSize: number;
    do {
      previousSize = targetIdSet.size;
      for (const group of linkedGroups) {
        if (!group.segmentIds.some((id) => targetIdSet.has(id))) continue;
        for (const id of group.segmentIds) {
          if (targetIdSet.has(id)) continue;
          targetIdSet.add(id);
          overlapOnlyIds.add(id);
        }
      }
      if (baseTrack) {
        for (const id of collectOverlappingPartialDubIds(patchableSegments, targetIdSet)) {
          targetIdSet.add(id);
          overlapOnlyIds.add(id);
        }
      }
    } while (targetIdSet.size > previousSize);
    const expandedReplacedGroups = previousGroups.filter((group) =>
      group.segmentIds.some((id) => targetIdSet.has(id))
    );
    const expandedRecordedIds = new Set(expandedReplacedGroups.flatMap((group) => group.segmentIds));

    const targets = allSorted.filter((s) => targetIdSet.has(s.id));
    const keepOrigTargets = keepOrigRanges.filter((range) => range.segmentIds.some((id) => targetIdSet.has(id)));
    if (targets.length === 0 && keepOrigTargets.length === 0) {
      throw new Error('Kısmi dublaj için çevrilmiş en az bir segment seçilmelidir.');
    }

    const controller = this.ctx.beginJob();
    const { signal } = controller;
    this.ctx.gptService.setActiveUsageContext({
      projectId: req.projectId,
      projectName: req.projectName,
      ttsOpOverride: 'tts'
    });
    const cacheDir = this.ctx.getSharedTtsCacheDir();
    const studio = ConfigService.getStudioSettings();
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
          onProgress: (label) => this.ctx.emitProgress('dub', label, 2)
        })
      : undefined;
    const speakerRefMap =
      effectiveMaxRefs > 0 && !signal.aborted
        ? await this.deps.prepareSpeakerReferenceClips(
            req.projectId,
            refSourcePath,
            req.segments,
            effectiveMaxRefs,
            separatedSegmentClips
          )
        : new Map<string, string[]>();
    const forceRegenerate = req.forceRegenerate !== false;
    const lastCleanTrDubRef = new Map<string, CleanDubReference>();
    const temporaryClips = new Set<string>();

    const indexPath = path.join(cacheDir, 'text_index.json');
    let textIndex: Record<string, string> = {};
    try {
      if (fs.existsSync(indexPath)) {
        textIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, string>;
      }
    } catch {
      textIndex = {};
    }

    const scheduledClips: Array<ScheduledClip & {
      muteStartSec: number;
      muteEndSec: number;
    }> = [];

    const camWorker = studio.dubbing.voiceConsistencyCheck
      ? new PersistentCamVoiceWorker(this.ctx.getSpeakerModelsDir())
      : null;
    const voiceConsistencyTracker = new VoiceConsistencyTracker();
    const asrVerifier = this.createJobAsrVerifier(studio.dubbing, workDir, signal, req.targetLang);

    try {
      const totalDuration = Math.max(
        req.duration || 0,
        allSorted[allSorted.length - 1]?.end || 0
      );

      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        const seg = targets[i];
        const text = seg.translatedText.trim();
        const style = (seg.speakingStyle || '').trim();
        const forceInst = seg.forceInstructions;
        const voice = (seg.voice || 'nova').trim();
        const speakerKey = (seg.speaker || 'konuşmacı 1').trim().toLowerCase();
        const refResult = await this.deps.resolveSegmentReferences({
          projectId: req.projectId, sourceFilePath: refSourcePath, timeline: req.segments,
          group: { segmentIds: [seg.id], start: seg.start, end: seg.end },
          speakerKey, fixedRefs: speakerRefMap.get(speakerKey) || [], separatedSegmentClips,
          previousDub: lastCleanTrDubRef.get(speakerKey), maxRefs: effectiveMaxRefs,
          settings: studio.dubbing, forceInstructions: forceInst
        });
        const { refs, refHash } = refResult;
        const effectiveForceInst =
          forceInst === true || (forceInst !== false && Boolean(refResult.autoForceInstructions));

        const pct = Math.round(10 + (i / targets.length) * 65);
        this.ctx.emitProgress(
          'dub',
          targets.length === 1
            ? `Seçili replik dublajlanıyor (${seg.speaker || 'Konuşmacı'})...`
            : `Seçili replikler dublajlanıyor (${i + 1}/${targets.length})...`,
          pct
        );

        const allIdx = allSorted.findIndex((s) => s.id === seg.id);
        const nextSeg = allIdx >= 0 && allIdx + 1 < allSorted.length ? allSorted[allIdx + 1] : null;
        const slotDur = Math.max(0.4, seg.end - seg.start);
        const hardSlotDur = nextSeg
          ? Math.max(slotDur, Math.min(slotDur + 1.1, nextSeg.start - seg.start - 0.06))
          : Math.max(slotDur, Math.min(slotDur + 1.5, totalDuration - seg.start + 1.0));

        const cleanText = stripInlineAudioTags(text).trim();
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
          return { effectiveDur, tempo, maxDurationSec, totalEffectiveTempo: Math.round(tempo * ttsFactor * 100) / 100 };
        };
        const asrCheck: ClipAsrCheck | undefined = asrVerifier && {
          verifier: asrVerifier,
          mode: studio.dubbing.asrVerification,
          estimateTempo: (clip) => fitTiming(clip).totalEffectiveTempo
        };
        const ttsSpeed = estimateTtsSpeed(
          cleanText,
          studio.translation.charsPerSecTarget,
          hardSlotDur,
          refCap.supportsSpeed,
          studio.dubbing.maxTtsSpeed
        );
        const textKey = this.getTtsCacheKey(cacheSalt, studio.dubbing.ttsRefMode, refHash, voice, style, effectiveForceInst, studio.dubbing.maxTtsSpeed, text, ttsSpeed, refCap.supportsWordTimings);
        const exactFile = path.join(cacheDir, `clip_${textKey}.mp3`);
        let outFile = exactFile;
        const shouldForceRegen = forceRegenerate && !overlapOnlyIds.has(seg.id);
        let prepared = !shouldForceRegen && fs.existsSync(exactFile) && fs.statSync(exactFile).size > 0
          ? await this.readCachedTtsClip(exactFile, cleanText, ttsSpeed, { refHash, refMode: studio.dubbing.ttsRefMode }, asrCheck)
          : undefined;

        if (!prepared) {
          const synthesize = (instructions: string, retryCount = 0) => this.synthesizeTtsClip(
            exactFile, temporaryClips, retryCount === 0,
            {
              cleanText, signal, ttsSpeed, supportsSpeed: refCap.supportsSpeed, refs,
              refHash, refMode: studio.dubbing.ttsRefMode, retryCount, asrCheck,
              fixedRef: speakerRefMap.get(speakerKey)?.[0],
              ...(camWorker ? { voiceConsistency: { speakerKey, worker: camWorker, tracker: voiceConsistencyTracker } } : {})
            },
            (stagedFile, attemptRefs, options) => this.ctx.runWithRateLimitRetry(
              () => this.ctx.gptService.synthesizeSpeech(text, voice, stagedFile, signal, instructions, attemptRefs, effectiveForceInst, options),
              'dub', pct, signal
            )
          );
          try {
            prepared = await synthesize(style);
          } catch (err) {
            if (this.ctx.isModerationError(err) && style) {
              prepared = await synthesize('', 1);
            } else {
              throw err;
            }
          }

          outFile = prepared.filePath;
          if (outFile === exactFile) {
            textIndex[textKey] = path.basename(outFile);
            try {
              fs.writeFileSync(indexPath, JSON.stringify(textIndex), 'utf-8');
            } catch {
              // ignore
            }
          }

          if (isFreeModel && i + 1 < targets.length) {
            await this.ctx.sleepCancellable(2200, signal);
          }
        }

        const { rawDurationSec, fallbackUsed, wordTimings, trace } = prepared;
        const { effectiveDur, tempo, maxDurationSec, totalEffectiveTempo } = fitTiming(prepared);
        const adjacentFadeSec = studio.dubbing.adjacentFadeMs / 1000;

        const fittedDur = maxDurationSec ?? effectiveDur / tempo;
        const segVolume =
          typeof seg.volume === 'number' && Number.isFinite(seg.volume)
            ? Math.min(1.5, Math.max(0.15, seg.volume))
            : 1.0;
        const tightNext = Boolean(nextSeg && nextSeg.start - (seg.start + fittedDur) < 0.16);
        const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;
        const trimmedSec = maxDurationSec
          ? Math.max(0, Math.round((effectiveDur / tempo - maxDurationSec) * 100) / 100)
          : undefined;
        const fit = fitWordTimings(wordTimings, tempo, rawDurationSec, maxDurationSec, totalEffectiveTempo, trimmedSec);

        const muteStartSec = Math.max(0, seg.start - 0.03);
        const muteEndSec = Math.max(
          seg.end + 0.04,
          Math.min(
            nextSeg ? Math.max(seg.end, nextSeg.start - 0.04) : seg.start + fittedDur + 0.08,
            seg.start + Math.max(slotDur, fittedDur) + 0.04
          )
        );

        scheduledClips.push({
          segmentIds: [seg.id],
          startMs: Math.max(0, Math.round(seg.start * 1000)),
          muteStartSec,
          muteEndSec,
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
        });
        if (studio.dubbing.ttsRefMode === 'continuity-3ref' && effectiveMaxRefs > 1) {
          await this.rememberCleanDubReference(
            lastCleanTrDubRef, speakerKey, outFile, text, fallbackUsed,
            { tempo, maxDurationSec, effectiveDurationSec: fittedDur, fit, rawDurationSec, isShortLine },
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
      this.writeMixManifest(
        dubTrackPath,
        preparedClips,
        previousGroups.filter((group) => !expandedReplacedGroups.includes(group))
      );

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
      await asrVerifier?.close();
      camWorker?.dispose();
      this.removeTemporaryClips(temporaryClips);
      this.ctx.endJob(controller);
    }
  }

  private getTtsCacheKey(
    providerSignature: string,
    refMode: StudioSettings['dubbing']['ttsRefMode'],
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

  private async verifyAsrClip(clip: TtsClip, cleanText: string, check?: ClipAsrCheck): Promise<AsrAnomalyReason | undefined> {
    if (!check || !shouldRunAsrCheckForClip({
      cleanText, hasWordTimings: Boolean(clip.wordTimings?.length), tempo: check.estimateTempo(clip), mode: check.mode
    })) return undefined;
    const verdict = await check.verifier.verify(clip.filePath, cleanText);
    if (!verdict) return undefined;
    clip.trace = { ...clip.trace, asrCoverage: verdict.coverage, asrReason: verdict.reason };
    return verdict.reason;
  }

  private getTtsCacheStamp(filePath: string): string {
    const { ino, size, mtimeMs } = fs.statSync(filePath);
    return JSON.stringify([ino, size, mtimeMs]);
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
      fixedRef?: string;
      refHash: string;
      refMode: string;
      retryCount: number;
      asrCheck?: ClipAsrCheck;
      voiceConsistency?: {
        speakerKey: string;
        worker: PersistentCamVoiceWorker;
        tracker: VoiceConsistencyTracker;
      };
    },
    synthesize: (filePath: string, refs: TtsReferenceEntry[], options: TtsOptions) => Promise<TtsSynthesisResult>
  ): Promise<TtsClip> {
    const { cleanText, signal, ttsSpeed, supportsSpeed, refs, fixedRef, voiceConsistency } = request;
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
    // Keep retries with a changed reference out of the original reference's cache.
    const switchRef = Boolean(fixedRef && (refs.length > 1 || refs.some((ref) =>
      (typeof ref === 'string' ? ref : ref.path) !== fixedRef
    )));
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
    let bestAnomalous: { clip: TtsClip; cosine: number; sample?: VoiceEmbeddingSample | null } | undefined;
    // Allow 1 fallback retry when a clip exhibits abrupt Early-EOS truncation (e.g. ep10 #1),
    // CAM++ voice/gender drift (e.g. ep10 #177 Hitogami), or severe word-coverage drop (ep9 #274).
    const maxAttempts = isShort ? 3 : 2;
    let retryCount = request.retryCount;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      signal.throwIfAborted();
      if (attempt > 0) retryCount++;
      const filePath = stage();
      const useFixed = attempt > 0 && switchRef;
      const speed = attempt > 0 && isShort && supportsSpeed ? 1.05 : ttsSpeed;
      let result: TtsSynthesisResult;
      try {
        result = await synthesize(filePath, useFixed ? [fixedRef!] : refs, {
          speed,
          requestWordTimings: true
        });
      } catch (error) {
        if (attempt === 0 || signal.aborted) throw error;
        continue;
      }
      let clip: TtsClip = {
        ...result, filePath,
        rawDurationSec: await this.ctx.probeAudioDuration(filePath),
        fallbackUsed: result.fallbackUsed || useFixed,
        appliedTtsSpeed: supportsSpeed ? speed : undefined,
        trace: {
          refHash: useFixed
            ? crypto.createHash('sha256').update(path.basename(fixedRef!)).digest('hex')
            : request.refHash,
          refMode: result.fallbackUsed ? 'provider-fallback' : useFixed ? 'fixed' : refs.length ? request.refMode : 'none'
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
      if (!Number.isFinite(clip.rawDurationSec) || clip.rawDurationSec < 0.15) continue;
      let sample: VoiceEmbeddingSample | null = null;
      let voiceDrift = false;
      let cosine = 1;
      if (voiceConsistency && clip.rawDurationSec >= 0.9) {
        sample = await voiceConsistency.worker.embedFile(clip.filePath);
        const verdict = voiceConsistency.tracker.evaluate(voiceConsistency.speakerKey, sample);
        voiceDrift = !verdict.consistent;
        cosine = verdict.cosine;
        if (sample?.embedding.length && voiceConsistency.tracker.getAnchor(voiceConsistency.speakerKey)) {
          clip.trace = { ...clip.trace, camCosine: cosine };
        }
      }
      const asrReason = await this.verifyAsrClip(clip, cleanText, request.asrCheck);
      if (!anomaly(clip, abruptTail, voiceDrift) && !asrReason) {
        if (!bestValid || clip.rawDurationSec < bestValid.clip.rawDurationSec) {
          bestValid = { clip, speed, sample };
        }
        if (attempt === 0) break;
        continue;
      }
      if (
        !bestAnomalous ||
        (voiceDrift && cosine > bestAnomalous.cosine) ||
        (!voiceDrift && clip.rawDurationSec < bestAnomalous.clip.rawDurationSec)
      ) {
        bestAnomalous = { clip, cosine, sample };
      }
    }

    if (bestValid) {
      const { clip, speed, sample } = bestValid;
      clip.trace = { ...clip.trace, retryCount, acceptReason: retryCount > 0 ? 'retry_clean' : 'clean' };
      if (voiceConsistency && sample) {
        voiceConsistency.tracker.recordCleanSample(voiceConsistency.speakerKey, sample);
      }
      if (!cacheResult || clip.fallbackUsed || speed !== ttsSpeed) return clip;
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
    signal: AbortSignal
  ): Promise<void> {
    if (!passesContinuityDriftGuard(
      fallbackUsed, clip.maxDurationSec !== undefined || clip.fit?.status === 'clipped',
      clip.tempo, clip.effectiveDurationSec ?? 0
    )) return;

    const [prepared] = await this.prepareMixClips(
      [{ ...clip, startMs: 0, filePath }], workDir, temporaryClips, signal
    );
    if (prepared.durationSec < 1.2) {
      this.removeTemporaryClips(new Set([prepared.filePath]));
      return;
    }
    const hash = crypto.createHash('sha256').update(await fs.promises.readFile(prepared.filePath)).digest('hex');
    const previous = references.get(speakerKey);
    references.set(speakerKey, { path: prepared.filePath, text, hash });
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

  private readMixManifest(workDir: string, trackPath: string): DubMixGroup[] {
    try {
      const manifestPath = path.join(workDir, `${path.basename(trackPath)}.mix-manifest.json`);
      const groups = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (!Array.isArray(groups)) return [];
      return groups.filter((group): group is DubMixGroup =>
        group && typeof group.groupId === 'string' && Array.isArray(group.segmentIds) &&
        group.segmentIds.length > 0 && group.segmentIds.every((id: unknown) => typeof id === 'string') &&
        Number.isFinite(group.playStart) && group.playStart >= 0 &&
        Number.isFinite(group.playEnd) && group.playEnd > group.playStart
      );
    } catch {
      return [];
    }
  }

  private writeMixManifest(
    trackPath: string,
    clips: Array<{ segmentIds: string[]; startMs: number; durationSec: number; trace?: DubMixTrace }>,
    retainedGroups: DubMixGroup[] = []
  ): void {
    const groups: DubMixGroup[] = clips.map((clip) => ({
      groupId: clip.segmentIds[0],
      segmentIds: clip.segmentIds,
      playStart: clip.startMs / 1000,
      playEnd: clip.startMs / 1000 + clip.durationSec,
      trace: clip.trace
    }));
    fs.writeFileSync(`${trackPath}.mix-manifest.json`, JSON.stringify([...retainedGroups, ...groups]), 'utf-8');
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
    timeline = segments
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

      const speakerKey = (seg.speaker || '').trim().toLowerCase();
      const clusterId = seg.voiceCluster || seg.clusterId;
      const style = (seg.speakingStyle || '').trim();
      const prev = groups[groups.length - 1];

      let canMerge = false;
      if (prev && adjacent) {
        const sameVoice = prev.voice === seg.voice;
        const isGenericSpeaker = !speakerKey || isGenericSpeakerLabel(speakerKey);
        const clustersDisagree = prev.clusterId && clusterId && prev.clusterId !== clusterId;
        const sameIdentifiedSpeaker = !isGenericSpeaker && prev.speakerKey === speakerKey;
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
        const classicSpeakerAllows =
          sameIdentifiedSpeaker || (isGenericSpeaker && !clustersDisagree && prev.speakerKey === speakerKey && !prevEndsSentence);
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

        if (
          sameVoice &&
          !startsWithDialogueDash &&
          gap >= -0.05 &&
          combinedLength <= 280 &&
          (classicCandidate || shortNeighborCandidate)
        ) {
          // Classic path blocks >=300ms silence; DUB-40 short-neighbor path allows natural 300-450ms breath pauses
          // (which word_timings splitting re-times cleanly) while still blocking dead silence >=500ms.
          const minSilenceSec = shortNeighborCandidate && !classicCandidate ? 0.5 : 0.3;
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
          speaker: (seg.speaker || '').trim(),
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
        if (next.start >= grp.end - 0.5 || lead >= Math.min(1, duration * 0.45) ||
            (wordCounts[prevIndex] < 4 && duration < 1.5)) break;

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

    const schedule = (
      i: number, filePath: string, rawDurationSec: number,
      wordTimings?: TtsWordTiming[], appliedTtsSpeed?: number, trace?: DubMixTrace, preview = false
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
        const bgFinalDur = maxDurationSec ?? effectiveTtsDur / tempo;
        const bgTrimmed = maxDurationSec
          ? Math.max(0, Math.round((effectiveTtsDur / tempo - maxDurationSec) * 100) / 100)
          : undefined;
        const bgTotalTempo = Math.round(tempo * ttsFactor * 100) / 100;
        const fit = fitWordTimings(wordTimings, tempo, rawDurationSec, maxDurationSec, bgTotalTempo, bgTrimmed);
        return {
          segmentIds: grp.segmentIds,
          startMs: Math.max(0, Math.round(grp.start * 1000)),
          filePath,
          tempo,
          maxDurationSec,
          effectiveDurationSec: bgFinalDur,
          rawDurationSec,
          isShortLine,
          fadeInSec: 0.025,
          fadeOutSec: maxDurationSec ? adjacentFadeSec : 0.06,
          volume: bgVol,
          isBackground: true,
          fit,
          trace: withTailRetentionTrace(trace, fit)
        };
      }

      // Find next foreground group so background murmurs don't artificially constrain the main speaker
      const nextFgGrp = nextForeground(i);

      // Never start before the previous foreground dubbed clip has finished (+ 50ms breathing room)
      const startSec = Math.max(grp.start, prevForegroundEndSec > 0 ? prevForegroundEndSec + 0.05 : 0);

      // Hard ceiling before the next foreground group starts (leave 70ms clean separation)
      const hardCeilingSec = nextFgGrp
        ? Math.max(startSec + 0.3, nextFgGrp.start - 0.07)
        : Math.max(totalDuration + 2, startSec + effectiveTtsDur);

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
      let finalDur = effectiveTtsDur;
      const softMaxTempo = softMaxAtempo;
      const softSlotFactor = Math.min(1.35 / ttsFactor, maxAtempo);

      if (effectiveTtsDur <= preferredSlotDur) {
        tempo = 1;
        finalDur = effectiveTtsDur;
      } else if (effectiveTtsDur <= hardSlotDur * softSlotFactor) {
        const targetDur = Math.min(hardSlotDur, Math.max(preferredSlotDur, effectiveTtsDur / 1.18));
        tempo = Math.min(softMaxTempo, Math.max(1.02, effectiveTtsDur / targetDur));
        finalDur = effectiveTtsDur / tempo;
      } else {
        tempo = maxAtempo;
        finalDur = Math.min(hardSlotDur, effectiveTtsDur / tempo);
        if (effectiveTtsDur / tempo > hardSlotDur + 0.04) {
          maxDurationSec = hardSlotDur;
        }
      }

      const tightPrev = prevForegroundEndSec > 0 && startSec - prevForegroundEndSec < 0.15;
      const tightNext = Boolean(nextFgGrp && nextFgGrp.start - (startSec + finalDur) < 0.16);
      const fadeInSec = tightPrev ? 0.025 : 0.018;
      const fadeOutSec = maxDurationSec || tightNext ? adjacentFadeSec : 0.045;
      const finalVol =
        grp.explicitVolume !== undefined ? grp.explicitVolume : cueBackground ? 0.68 : 1.0;
      const trimmedSec = maxDurationSec
        ? Math.max(0, Math.round((effectiveTtsDur / tempo - maxDurationSec) * 100) / 100)
        : undefined;
      const totalEffectiveTempo = Math.round(tempo * ttsFactor * 100) / 100;
      const fit = fitWordTimings(wordTimings, tempo, rawDurationSec, maxDurationSec, totalEffectiveTempo, trimmedSec);

      if (!preview) prevForegroundEndSec = startSec + finalDur;
      return {
        segmentIds: grp.segmentIds,
        startMs: Math.max(0, Math.round(startSec * 1000)),
        hardCeilingSec,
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
    return { schedule, estimateHardSlot };
  }

  async exportDubbedVideo(req: ExportVideoRequest): Promise<string | null> {
    if (!req.sourceFilePath || !fs.existsSync(req.sourceFilePath)) {
      throw new Error('Kaynak video dosyası bulunamadı.');
    }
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
