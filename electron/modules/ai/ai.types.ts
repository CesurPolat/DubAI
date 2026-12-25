import type { EpisodeBrief } from '../dubbing/episode-recon.service';
import type { LlmTraceRagInfo } from '../../services/llm-trace.service';
import type {
  EpisodeSharedContext,
  SeriesAnimeTranslationContext
} from '../../services/series-brain.service';

export interface TranslationInputItem {
  id: string;
  text: string;
  start: number;
  end: number;
  spokenDurationSec?: number;
  speaker?: string;
  speakingStyle?: string;
  prosodyHint?: string;
  audioEmotion?: string;
  continuesNext?: boolean;
}

export function findTranslationBatchEnd(
  items: ReadonlyArray<Pick<TranslationInputItem, 'continuesNext'>>,
  start: number,
  batchSize: number
): number {
  const preferredEnd = Math.min(start + batchSize, items.length);
  let end = preferredEnd;
  const extensionLimit = Math.min(preferredEnd + 6, items.length);
  while (end < extensionLimit && items[end - 1].continuesNext) end++;
  if (end === items.length || !items[end - 1].continuesNext) return end;

  end = preferredEnd;
  while (end > start && items[end - 1].continuesNext) end--;
  if (end > start) return end;

  // An oversized chain at the head of the batch must be sent intact.
  end = extensionLimit;
  while (end < items.length && items[end - 1].continuesNext) end++;
  return end;
}

export interface TranslationContextWindow {
  episodeBriefPrompt?: string;
  speakerRefresh?: Array<{ id: string; previousSpeaker: string; previousTranslation: string }>;
  previous?: Array<{ id?: string; speaker?: string; delivery?: string; original: string; translated: string }>;
  next?: Array<{ id?: string; speaker?: string; delivery?: string; original: string }>;
  qualityRetry?: Array<{
    id: string;
    translatedText: string;
    issues: readonly string[];
    previousId?: string;
    nextId?: string;
  }>;
  seriesContext?: SeriesAnimeTranslationContext | null;
  seriesNotes?: string;
  episodeContext?: EpisodeSharedContext | null;
  ragTrace?: LlmTraceRagInfo | null;
}

export interface SeriesCastHint {
  name: string;
  aliases: string[];
  gender: 'female' | 'male' | 'unknown';
  ageGroup: string;
  personality?: string;
  speechStyle?: string;
  preferredVoice?: string;
}

export interface CombinedBatchItem extends CharacterAnalysisItem {
  spokenDurationSec?: number;
  continuesNext?: boolean;
}

export interface CombinedBatchContext {
  episodeBrief: EpisodeBrief;
  userFeedbackNotes?: readonly string[];
  previousLines?: ReadonlyArray<{ id: string; speaker: string; voice: string; original: string; translated: string }>;
  seriesCast?: readonly SeriesCastHint[];
  seriesNotes?: string;
  sourceLang: string;
  targetLang: string;
}

export interface CombinedLineResult extends AnalyzedLineResult {
  speakerReason: string;
  translatedText: string;
}

export type EnergyHint = 'quiet' | 'normal' | 'loud';

export interface CharacterAnalysisItem {
  id: string;
  text: string;
  start: number;
  end: number;
  loudnessDb?: number;
  energyHint?: EnergyHint;
  needsStyle?: boolean;
  pitchHz?: number;
  audioGenderHint?: 'female' | 'male' | 'uncertain';
  clusterId?: string;
  matchedSpeaker?: string;
  prosodyHint?: string;
  audioEmotion?: string;
}

export interface CharacterProfile {
  name: string;
  voice: string;
  gender?: 'female' | 'male';
}

export interface AnalyzedLineResult {
  id: string;
  speaker: string;
  voice: string;
  speakingStyle: string;
  speakerReason?: string;
  prosodyHint?: string;
  audioEmotion?: string;
  volume?: number;
  forceInstructions?: boolean;
}

export const KEEP_ORIGINAL_MARKER = '[ORİJİNAL]';

export function isKeepOriginalText(text: string | undefined | null): boolean {
  if (!text) return false;
  return /^\[(orijinal|orİjİnal|original|skip|ses_koru)\]$/i.test(text.trim());
}

/**
 * Detects pure non-verbal vocalizations, grunts, gasps, laughs, sighs, or sound tags
 * (e.g. "Huh?", "Hmph!", "Ugh...", "Haha", "[sighs]", "(gasps)") that sound unnatural
 * when synthesized by AI TTS and should preserve the original actor's authentic audio.
 */
export function isNonVerbalVocalization(rawText: string | undefined | null): boolean {
  if (!rawText) return false;
  const cleaned = rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\\[^}]+\}/g, ' ')
    .trim();
  if (!cleaned) return true;

  // Strip explicit music spans and recognized stage cues before checking what remains.
  const soundCue =
    /^(?:(?:soft|loud|quiet|gentle|dramatic|upbeat|background|distant|heavy|deep|nervous|crowd) ){0,2}(?:sfx|sound effects?|music|(?:theme|opening|ending) song|instrumental|singing|humming|laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|giggl(?:e|es|ing)|sigh(?:s|ing)?|gasp(?:s|ing)?|groan(?:s|ing)?|grunt(?:s|ing)?|sob(?:s|bing)?|crying|sniffl(?:e|es|ing)|panting|breathing|cough(?:s|ing)?|sneez(?:e|es|ing)|yawn(?:s|ing)?|scream(?:s|ing)?|cheer(?:s|ing)?|applause|clapping|footsteps|knock(?:s|ing)?|door (?:opens|closes|slams)|thunder|explosion)[.!…]*$/i;
  const dialogue = cleaned
    .replace(/♪[^♪]*♪/g, ' ')
    .replace(/\[([^\[\]]+)\]|\(([^()]+)\)/g, (tag, bracketed, parenthesized) => {
      const cue = (bracketed ?? parenthesized).trim().replace(/\s+/g, ' ');
      return soundCue.test(cue) ? ' ' : tag;
    });

  // Strip surrounding punctuation/whitespace and test pure vocalization tokens
  const stripped = dialogue.replace(/[?!.,…\-~–—"'«»()\[\]♪]+/g, ' ').trim();
  if (!stripped) return true;

  const tokens = stripped.split(/\s+/);
  if (tokens.length > 3) return false;

  const nonVerbalToken =
    /^(h+u+h+|e+h+|u+h+|u+m+|h+m+|h+m+p+h+|t+c+h+|t+s+k+|u+g+h+|a+g+h+|a+r+g+h+|o+o+f+|o+w+|o+u+c+h+|w+h*o+a+h*|m+m+|a+h+|o+h+|o+o+h+|e+e+k+|p+f+f+t+|p+s+s+t+|s+h+h+|g+a+s+p+|s+i+g+h+|g+r+r+|h+e+h+|h+a+h+a+|h+e+h+e+|h+i+h+i+|h+u+h+u+|u+h-?h+u+h+|m+m-?h+m+|u+h-?o+h+|n+g+h+|k+h+|y+a+w+n+|h+ı+h+|h+a+|h+ı+)$/i;

  return tokens.every((t) => nonVerbalToken.test(t));
}

export class RateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export const LANG_NAMES: Record<string, string> = {
  en: 'English',
  tr: 'Turkish',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  ja: 'Japanese'
};

export interface GptUsageContext {
  projectId?: string;
  projectName?: string;
  ttsOpOverride?: 'tts' | 'calibrate';
}

export interface ChatCompletionUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export interface ShortenInputItem {
  id: string;
  originalText: string;
  currentText: string;
  durationSec: number;
  trimmedSec: number;
  tempo: number;
  targetMaxChars: number;
  speaker?: string;
}

export interface CharacterAnalysisContext {
  ragPassages?: Array<{ docTitle: string; text: string }>;
  previousLines?: Array<{ speaker: string; text: string }>;
  episodeContext?: EpisodeSharedContext | null;
  ragTrace?: LlmTraceRagInfo | null;
  skipSpeakingStyle?: boolean;
  includeSpeakerReason?: boolean;
  seriesNotes?: string;
  camMode?: 'full' | 'hint-only' | 'off';
}

export interface TtsWordTiming {
  word: string;
  start: number;
  end: number;
}

export interface TtsOptions {
  speed?: number;
  requestWordTimings?: boolean;
}

export interface TtsSynthesisResult {
  fallbackUsed: boolean;
  wordTimings?: TtsWordTiming[];
}

export type TtsReferenceEntry = string | { path: string; text?: string };
