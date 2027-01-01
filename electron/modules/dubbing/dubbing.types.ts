import type { TtsWordTiming } from '../ai/ai.types';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import type { StudioUvrSettings } from '../../services/config.service';
import type { PricingSource } from '../../services/usage-ledger.service';
import type { NonDialogueMetaFields } from './non-dialogue-meta';

export {
  KEEP_ORIGINAL_MARKER,
  isKeepOriginalText,
  isNonVerbalVocalization
} from '../../services/gpt.service';

export const execFilePromise = promisify(execFile);

export function getMinSafeSnapDuration(
  seg: { originalText?: string; translatedText?: string },
  rawDur: number,
  settings: StudioUvrSettings
): number {
  const textLen = (seg.originalText?.trim() || stripInlineAudioTags(seg.translatedText ?? '')).length;
  return Math.max(settings.snapMinSafeDurationSec, Math.min(rawDur, textLen / settings.snapMinCharsPerSec));
}

export interface EmbeddedSubtitleTrack {
  streamIndex: number;
  codec: string;
  language: string;
  title: string;
  isTextBased: boolean;
}

export interface MediaProbeResult {
  filePath: string;
  fileName: string;
  fileSize: number;
  duration: number;
  resolution: string;
  videoCodec: string;
  audioCodec: string;
  hasVideo: boolean;
  hasAudio: boolean;
  subtitleTracks: EmbeddedSubtitleTrack[];
}

export interface SubtitleSegmentDTO {
  id: string;
  start: number;
  end: number;
  speaker: string;
  originalText: string;
  translatedText: string;
  voice: string;
  speakingStyle?: string;
  prosodyHint?: string;
  audioEmotion?: string;
  forceInstructions?: boolean;
  status: 'draft' | 'translated' | 'dubbed';
}

export interface AnalyzeCharactersRequest {
  projectId?: string;
  projectName?: string;
  sourceFilePath?: string;
  vocalPath?: string;
  seriesId?: string;
  episodeKey?: string;
  volumeTag?: string;
  segments: Array<{
    id: string;
    text: string;
    start: number;
    end: number;
    prosodyHint?: string;
    audioEmotion?: string;
  } & NonDialogueMetaFields>;
}

export interface TranslateRequest {
  projectId?: string;
  projectName?: string;
  sourceFilePath?: string;
  seriesId?: string;
  episodeKey?: string;
  volumeTag?: string;
  segments: Array<{
    id: string;
    originalText: string;
    start: number;
    end: number;
    speaker?: string;
    speakingStyle?: string;
    prosodyHint?: string;
    audioEmotion?: string;
  }>;
  sourceLang: string;
  targetLang: string;
}

export interface TranslatedSegmentDTO {
  id: string;
  translatedText: string;
}

export interface DubFitInfo {
  /** Seconds from the start of the fitted audio clip. */
  wordTimings?: TtsWordTiming[];
  status: 'fit' | 'sped' | 'clipped';
  tempo: number;
  trimmedSec?: number;
  tailWordRetentionRatio?: number;
  needsReview?: boolean;
  judgeAccepted?: boolean;
  reviewReason?: string;
  snappedStartDelta?: number;
  snappedEndDelta?: number;
}

export interface SynthesizeDubRequest {
  seriesId?: string;
  existingDubTrackPath?: string;
  projectId: string;
  projectName?: string;
  sourceFilePath?: string;
  vocalPath?: string;
  instrumentalPath?: string;
  targetLang?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    speaker?: string;
    speakerReason?: string;
    isInnerMonologue?: boolean;
    voiceCluster?: string;
    clusterId?: string;
    originalText?: string;
    translatedText: string;
    voice: string;
    speakingStyle?: string;
    prosodyHint?: string;
    audioEmotion?: string;
    forceInstructions?: boolean;
    volume?: number;
  }>;
  duration: number;
}

export interface PreviewSpeakerRefsRequest {
  seriesId?: string;
  speakerKeys?: string[];
  projectId: string;
  sourceFilePath?: string;
  vocalPath?: string;
  segments: Array<Omit<SynthesizeDubRequest['segments'][number], 'voice'>>;
}

export interface DubSegmentUpdate {
  id: string;
  translatedText?: string;
  speakingStyle?: string;
  volume?: number;
}

export interface InlineAudioJudgeSummary {
  screenedCount: number;
  fastAcceptedCount: number;
  repairedCount: number;
  overlapIslandsChecked: number;
  overlapIslandsAdjusted: number;
  skippedUnsupportedAudio?: boolean;
}

export interface SynthesizeDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
  groupCount?: number;
  backgroundDuckCount?: number;
  snappedCount?: number;
  fitBySegmentId?: Record<string, DubFitInfo>;
  segmentUpdates?: DubSegmentUpdate[];
  inlineJudgeSummary?: InlineAudioJudgeSummary;
}

export interface PartialDubRequest {
  seriesId?: string;
  projectId: string;
  projectName?: string;
  sourceFilePath?: string;
  targetLang?: string;
  existingDubTrackPath?: string;
  targetSegmentIds?: string[];
  includeReviewFlagged?: boolean;
  forceRegenerate?: boolean;
  segments: SynthesizeDubRequest['segments'];
  duration: number;
}

export interface EstimatePartialRebuildRequest extends PartialDubRequest {
  avgSecPerGroup?: number;
  usdPer1kChars?: number;
}

export interface SmartPartialRebuildEstimate {
  totalAffectedGroups: number;
  cachedGroups: number;
  groupsToSynthesize: number;
  estimatedChars: number;
  estimatedDurationSec: number;
  estimatedCostUsd: number;
}

export interface PartialDubResult {
  dubTrackPath: string;
  synthesizedIds: string[];
  patchedExisting: boolean;
  fitBySegmentId?: Record<string, DubFitInfo>;
}

export interface SeparateVocalsRequest {
  projectId: string;
  sourceFilePath: string;
  sourceLang?: string;
  segments?: Array<{ id: string; start: number; end: number; originalText?: string; speaker?: string }>;
  speechRanges?: Array<{ start: number; end: number }>;
  songRanges?: Array<{ start: number; end: number }>;
}

export interface SeparateVocalsResult {
  instrumentalPath: string;
  vocalPath?: string;
  backingVocalPath?: string;
  cleanBackgroundPath?: string;
  selectiveMode?: boolean;
  processedPct?: number;
  cached?: boolean;
  segmentTimingUpdates?: SegmentTimingUpdate[];
  tailRecoveryApplied?: number;
}

export interface SegmentTimingUpdate {
  id: string;
  start: number;
  end: number;
  recoveredTailSec?: number;
}

export interface SnapSegmentsToVocalRequest {
  projectId: string;
  vocalPath?: string;
  sourceFilePath?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText?: string;
    translatedText?: string;
  }>;
}

export interface SnapSegmentsToVocalResult {
  snappedCount: number;
  savedSilenceSec: number;
  usedVocalTrack: boolean;
  updates: Array<{
    id: string;
    start: number;
    end: number;
    startDelta: number;
    endDelta: number;
  }>;
}

export interface ExportVideoRequest {
  projectId: string;
  sourceFilePath: string;
  dubTrackPath: string;
  instrumentalPath?: string;
  vocalPath?: string;
  mixMode: 'original' | 'vocal' | 'instrumental' | 'mix' | 'dubbed';
  defaultFileName: string;
}

export interface ExportSrtRequest {
  projectId?: string;
  content: string;
  defaultFileName: string;
}

export interface ShortenClippedRequest {
  projectId?: string;
  projectName?: string;
  targetLang: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText: string;
    translatedText: string;
    speaker?: string;
    trimmedSec?: number;
    tempo?: number;
  }>;
}

export interface EstimateStudioActionRequest {
  mode: 'translate' | 'analyze' | 'dub';
  projectId: string;
  hasSeriesContext?: boolean;
  seriesId?: string;
  episodeKey?: string;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    originalText: string;
    translatedText: string;
    speaker?: string;
    voice?: string;
    speakingStyle?: string;
  }>;
}

export interface StudioActionCostEstimate {
  mode: 'translate' | 'analyze' | 'dub';
  provider: string;
  model: string;
  isFree: boolean;
  totalSegments: number;
  billableSegments: number;
  cachedSegments: number;
  skippedSegments: number;
  billableChars: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedCostUsd: number;
  costPerUnitUsd: number;
  priceSource: PricingSource;
  priceDetail: string;
  priceDetails?: {
    pricePerMillionChars?: number;
    promptPricePerMillionTokens?: number;
    completionPricePerMillionTokens?: number;
    historicalSampleCount?: number;
  };
  episodeContextTokens?: number;
  remainingCreditsUsd: number | null;
  insufficientCredits: boolean;
  isReasoningRisk: boolean;
  warning?: string;
}

export interface PipelineProgressEvent {
  stage: string;
  label: string;
  progress: number;
  paused?: boolean;
}

export interface VoiceVectorRequest {
  projectId: string;
  projectName?: string;
  seriesId?: string;
  episodeKey?: string;
  sourceFilePath: string;
  segments: Array<{ id: string; start: number; end: number } & NonDialogueMetaFields>;
  distanceThreshold?: number;
  forceRefresh?: boolean;
}

export interface VoiceVectorPoint {
  segmentId: string;
  clusterId: string;
  x: number;
  y: number;
  pitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  centroidSim: number;
  nearest: Array<{ id: string; sim: number }>;
  matchedSpeaker: string | null;
}

export interface VoiceVectorCluster {
  clusterId: string;
  count: number;
  x: number;
  y: number;
  medianPitchHz: number | null;
  genderHint: 'female' | 'male' | 'uncertain';
  similarities: Record<string, number>;
  matchedSpeaker: string | null;
  matchedVoice: string | null;
  matchScore: number | null;
  centroid?: number[];
}

export interface VoiceVectorMapResult {
  points: VoiceVectorPoint[];
  clusters: VoiceVectorCluster[];
  totalSegments: number;
  embeddedSegments: number;
  cached: boolean;
}

export const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text'
]);

export const BROWSER_FRIENDLY_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);

export const BROWSER_FRIENDLY_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
