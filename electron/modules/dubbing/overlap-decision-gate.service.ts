import { isKeepOriginalText, type CombinedLineResult } from '../ai/ai.types';
import { readChoiceAnswer, requestOpenRouterDecision } from '../ai/decision-client.service';
import { isNonDialogueMetaLine, type NonDialogueMetaFields } from './non-dialogue-meta';

type OverlapSegment = { id: string; start: number; end: number; text: string } & NonDialogueMetaFields;
type TimedDialogue = Pick<CombinedLineResult, 'id' | 'speaker' | 'translatedText' | 'speakingStyle' | 'speakerReason'> &
  Pick<OverlapSegment, 'start' | 'end' | 'text'>;

const MAX_PAIRS = 24;
const criteria = {
  duck_a: 'Line A is secondary (inner monologue, brief reaction, background aside, or trailing comment). Duck A beneath foreground dialogue B.',
  duck_b: 'Line B is secondary (inner monologue, brief reaction, background aside, or trailing comment). Duck B beneath foreground dialogue A.',
  equal: 'Both lines are equally important foreground dialogue. Keep the standard ducking and levels.'
};

export function findOverlappingDialoguePairs(
  lines: readonly CombinedLineResult[], segments: readonly OverlapSegment[], minOverlapSec = 0.35
) {
  const segmentsById = new Map(segments.map((segment) => [segment.id, segment]));
  const dialogue = lines.flatMap((line): TimedDialogue[] => {
    const { id, speaker, translatedText, speakingStyle, speakerReason } = line;
    const segment = segmentsById.get(id);
    if (!segment || !speaker.trim() || !Number.isFinite(segment.start) || !Number.isFinite(segment.end) ||
        segment.end <= segment.start || isNonDialogueMetaLine(line) ||
        isNonDialogueMetaLine(segment) || [translatedText, segment.text, segment.originalText].some(isKeepOriginalText)) return [];
    const { start, end, text } = segment;
    return [{ id, speaker, start, end, text, translatedText, speakingStyle, speakerReason }];
  }).sort((a, b) => a.start - b.start || a.end - b.end);

  const threshold = Math.max(0, minOverlapSec);
  const pairs: Array<{ a: TimedDialogue; b: TimedDialogue; overlapSec: number }> = [];
  for (const [i, a] of dialogue.entries()) {
    const speakerA = a.speaker.trim().toLowerCase();
    for (let j = i + 1; j < dialogue.length; j++) {
      const b = dialogue[j];
      if (b.start >= a.end || a.end - b.start < threshold - 1e-9) break;
      if (a.id === b.id || speakerA === b.speaker.trim().toLowerCase()) continue;
      const overlapSec = Math.min(a.end, b.end) - b.start;
      if (overlapSec > 0 && overlapSec >= threshold - 1e-9) pairs.push({ a, b, overlapSec });
    }
  }
  return pairs.sort((a, b) => b.overlapSec - a.overlapSec).slice(0, MAX_PAIRS);
}

interface OverlapDecisionOptions {
  lines: CombinedLineResult[];
  segments: readonly OverlapSegment[];
  overlapDuckLevel: number;
  episodeSummary: string;
  decisionModel?: string;
  projectId?: string;
  projectName?: string;
  signal?: AbortSignal;
}

interface OverlapDecisionDeps {
  requestDecision?: typeof requestOpenRouterDecision;
}

export async function applyOverlapDecisionGate(options: OverlapDecisionOptions, deps: OverlapDecisionDeps = {}) {
  const { lines, segments, signal } = options;
  const unchanged = { lines, evaluatedPairs: 0, adjustedIds: [] as string[] };
  signal?.throwIfAborted();
  const pairs = findOverlappingDialoguePairs(lines, segments).map((pair, index) => ({ ...pair, id: `pair_${index}` }));
  if (!pairs.length) return unchanged;

  const questions = Object.fromEntries(pairs.map(({ id }) => [id, {
    type: 'choice' as const, criteria,
    instructions: `For ${id}, choose which line should sit below the foreground. Use the dialogue, speaking style, speaker reason, and episode context. An inner monologue beneath an active exchange is usually secondary.`
  }]));
  try {
    const response = await (deps.requestDecision ?? requestOpenRouterDecision)({
      model: options.decisionModel, signal, questions,
      state: JSON.stringify({ episodeSummary: options.episodeSummary, pairs }),
      projectId: options.projectId, projectName: options.projectName,
      segmentIds: [...new Set(pairs.flatMap(({ a, b }) => [a.id, b.id]))]
    });
    signal?.throwIfAborted();
    if (response.truncated || pairs.some(({ id }) => response.answers[id]?.type === 'refusal')) return unchanged;

    const ducked = new Set<string>();
    const foreground = new Set<string>();
    for (const { id, a, b } of pairs) {
      const answer = readChoiceAnswer(response.answers, id, Object.keys(criteria));
      if (!answer || (answer.confidence ?? 0) < 0.55 || answer.choice === 'equal') continue;
      const [secondary, primary] = answer.choice === 'duck_a' ? [a, b] : [b, a];
      ducked.add(secondary.id);
      foreground.add(primary.id);
    }

    const clampVolume = (volume: number) => Math.max(0.15, Math.min(1, volume));
    const duckLevel = clampVolume(Number.isFinite(options.overlapDuckLevel) ? options.overlapDuckLevel : 1);
    const adjustedIds: string[] = [];
    const adjusted = lines.map((line) => {
      const current = line.volume ?? 1;
      let volume = line.volume;
      if (ducked.has(line.id)) {
        volume = clampVolume(Math.min(Number.isFinite(current) ? current : 1, duckLevel));
      } else if (foreground.has(line.id) && current === duckLevel) {
        // Only lift the level assigned by the deterministic ducking pass.
        volume = 1;
      }
      if (Object.is(volume, line.volume)) return line;
      adjustedIds.push(line.id);
      return { ...line, volume };
    });
    return { lines: adjustedIds.length ? adjusted : lines, evaluatedPairs: pairs.length, adjustedIds };
  } catch {
    signal?.throwIfAborted();
    return unchanged;
  }
}
