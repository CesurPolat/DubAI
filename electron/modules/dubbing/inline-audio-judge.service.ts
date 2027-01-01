import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripInlineAudioTags } from '../../../shared/inline-audio-tags';
import type { AudioJudgeMode } from '../../../shared/studio-presets';
import { buildAudioStatePart, readNoulAnswer, requestOpenRouterDecision } from '../ai/decision-client.service';
import {
  CALIBRATED_DECISION_AUDIO_THRESHOLDS, DECISION_AUDIO_QUESTIONS, evaluateDecisionAudioScreening,
  judgeClipWithAudioLlm, judgeClipWithDecisionModel, planAudioJudgeRepairs, rejectsDecisionAudio,
  type AudioJudgeAdvice, type AudioJudgeCandidate, type ClipJudgeOptions
} from './audio-judge.service';
import type { DubMixTrace } from './audio-mix.service';
import {
  execFilePromise, isKeepOriginalText, type DubFitInfo, type DubSegmentUpdate, type InlineAudioJudgeSummary,
  type SynthesizeDubRequest
} from './dubbing.types';
import { pcm16leToWavBuffer } from './prosody-emotion.service';

type DubLine = SynthesizeDubRequest['segments'][number];
type JudgeFit = { fit: DubFitInfo; trace?: DubMixTrace };
type JudgeClip = JudgeFit & { segmentIds: string[]; startMs: number; slotDurationSec?: number };
type JudgeContext = Pick<ClipJudgeOptions, 'projectId' | 'projectName' | 'targetLang' | 'signal'>;

function localReasons({ fit, trace }: JudgeFit): AudioJudgeCandidate['reasons'] {
  const belowThreshold = (ratio = 1) => ratio < 0.78;
  const reasons: AudioJudgeCandidate['reasons'] = [];
  if (fit.status === 'clipped') reasons.push('clipped');
  if (fit.tempo > 1.25) reasons.push('high-tempo');
  if ((fit.trimmedSec ?? 0) > 0.05) reasons.push('trimmed');
  if (belowThreshold(fit.tailWordRetentionRatio) || belowThreshold(trace?.tailWordRetentionRatio)) {
    reasons.push('low-tail-word-retention');
  }
  if (fit.needsReview) reasons.push('needs-review');
  if (trace?.voiceIdentityDrift || fit.reviewReason === 'voice-identity-drift') reasons.push('voice-identity-drift');
  if (trace?.asrReason === 'foreign-language-leak' || fit.reviewReason === 'foreign-language-leak') {
    reasons.push('foreign-language-leak');
  }
  if (trace?.acceptReason === 'fallback_anomalous' || fit.reviewReason === 'fallback_anomalous') {
    reasons.push('fallback_anomalous');
  }
  if (belowThreshold(trace?.asrCoverage)) reasons.push('low-asr-coverage');
  return reasons;
}

export function shouldInlineJudgeClip(options: JudgeFit & {
  audioJudgeMode: AudioJudgeMode;
  translatedText: string;
  slotDurationSec: number;
  continuityAnchor?: boolean;
}): boolean {
  const { audioJudgeMode, translatedText, continuityAnchor } = options;
  if (audioJudgeMode === 'off' || isKeepOriginalText(translatedText)) return false;
  return audioJudgeMode === 'decision-full-scan' || continuityAnchor === true || localReasons(options).length > 0;
}

type InlineVerdict =
  | { action: 'accept'; judgeAccepted: true }
  | { action: 'change_ref_retry' }
  | { action: 'shorten_retry' | 'adjust_style'; advice: AudioJudgeAdvice }
  | { action: 'needs_human'; reason: string }
  | { unsupportedAudio: true };

export async function evaluateInlineDubClip(
  options: ClipJudgeOptions, onFastAccept?: () => void, reserveFlashEscalation?: () => boolean
): Promise<InlineVerdict> {
  try {
    const screening = await judgeClipWithDecisionModel({ ...options, throwOnUnsupportedAudio: true });
    const { verdict, escalateReason = evaluateDecisionAudioScreening(
      screening, CALIBRATED_DECISION_AUDIO_THRESHOLDS
    ) } = screening;
    if (!escalateReason) {
      if (verdict === 'accept') {
        onFastAccept?.();
        return { action: 'accept', judgeAccepted: true };
      }
      if (verdict === 'change_ref_retry') return { action: 'change_ref_retry' };
      if (verdict === 'keep_original') {
        return { action: 'needs_human', reason: 'Decision 2 orijinal sesi önerdi. İnsan onayı gerekiyor.' };
      }
    }
    if (options.dubAudio?.data.length && reserveFlashEscalation?.() === false) {
      return { action: 'needs_human', reason: 'Bölümün ses hakemi çağrı sınırına ulaşıldı.' };
    }
    const advice = await judgeClipWithAudioLlm({
      ...options, decisionHint: { ...screening, escalateReason: escalateReason ?? 'Decision 2 did not identify a clear action.' }
    });
    switch (advice.verdict) {
      case 'accept': return { action: 'accept', judgeAccepted: true };
      case 'change_ref_retry': return advice.confidence >= 0.75
        ? { action: 'change_ref_retry' } : { action: 'needs_human', reason: advice.reason };
      case 'shorten_retry':
      case 'adjust_style': return { action: advice.verdict, advice };
      default: return { action: 'needs_human', reason: advice.reason };
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (rejectsDecisionAudio(error)) return { unsupportedAudio: true };
    throw error;
  }
}

async function readJudgeWav(filePath: string, signal?: AbortSignal, start?: number, end?: number) {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    const { stdout } = await execFilePromise('ffmpeg', [
      '-v', 'error', ...(start !== undefined ? ['-ss', start.toFixed(4)] : []), '-i', filePath,
      ...(start !== undefined && end !== undefined ? ['-t', (end - start).toFixed(4)] : []),
      '-map', '0:a:0', '-vn', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'
    ], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, signal, windowsHide: true });
    return stdout.length ? { data: pcm16leToWavBuffer(stdout), format: 'wav' as const } : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

export interface InlineRepair {
  fixedRef: boolean;
  updates: DubSegmentUpdate[];
}

interface ClipInspection {
  clip: JudgeClip;
  verdict: Exclude<InlineVerdict, { unsupportedAudio: true }>;
}

interface InspectGroup<TClip extends JudgeClip> {
  clips: TClip[];
  lines: DubLine[];
  anchorClipCount?: number;
  render: (clip: TClip) => Promise<{ filePath: string; durationSec: number }>;
}

export class InlineAudioJudgeJob {
  readonly summary: InlineAudioJudgeSummary = {
    screenedCount: 0, fastAcceptedCount: 0, repairedCount: 0, overlapIslandsChecked: 0, overlapIslandsAdjusted: 0
  };
  private readonly updates = new Map<string, DubSegmentUpdate>();
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private readonly queue: Array<() => void> = [];
  private readonly pending = new Set<Promise<ClipInspection[]>>();
  private readonly maxFlashEscalations: number;
  private flashEscalations = 0;
  private running = 0;

  constructor(private readonly options: JudgeContext & {
    audioJudgeMode: AudioJudgeMode;
    vocalPath?: string;
    maxFlashEscalations?: number;
  }) {
    this.maxFlashEscalations = options.maxFlashEscalations ?? 20;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.controller.signal]) : this.controller.signal;
  }

  private reserveFlashEscalation(): boolean {
    if (this.flashEscalations >= this.maxFlashEscalations) return false;
    this.flashEscalations++;
    return true;
  }

  get segmentUpdates(): DubSegmentUpdate[] {
    return [...this.updates.values()];
  }

  private recordUpdate(update: DubSegmentUpdate): void {
    this.updates.set(update.id, { ...this.updates.get(update.id), ...update });
  }

  enqueue<TClip extends JudgeClip>(group: InspectGroup<TClip>, recheck = false): Promise<ClipInspection[]> {
    const result = new Promise<ClipInspection[]>((resolve, reject) => {
      this.queue.push(() => {
        this.running++;
        void this.inspect(group, recheck).then(resolve, reject).finally(() => {
          this.running--;
          this.startNext();
        });
      });
      this.startNext();
    });
    this.pending.add(result);
    const done = () => { this.pending.delete(result); };
    void result.then(done, done);
    return result;
  }

  private startNext(): void {
    if (this.running < 3) this.queue.shift()?.();
  }

  async close(): Promise<void> {
    this.controller.abort();
    await Promise.allSettled(this.pending);
  }

  private async inspect<TClip extends JudgeClip>(group: InspectGroup<TClip>, recheck: boolean): Promise<ClipInspection[]> {
    const { audioJudgeMode, vocalPath } = this.options;
    if (audioJudgeMode === 'off') return [];
    const results: ClipInspection[] = [];
    for (const [index, clip] of group.clips.entries()) {
      if (this.signal.aborted) break;
      const lines = group.lines.filter((line) => clip.segmentIds.includes(line.id));
      const translatedText = lines.map((line) => line.translatedText).join(' ');
      if (!recheck && !shouldInlineJudgeClip({
        ...clip, audioJudgeMode, translatedText, continuityAnchor: index < (group.anchorClipCount ?? 0),
        slotDurationSec: clip.slotDurationSec ?? 0
      })) continue;
      try {
        const rendered = await group.render(clip);
        const [dubAudio, sourceAudio] = await Promise.all([
          readJudgeWav(rendered.filePath, this.signal),
          vocalPath && lines.length ? readJudgeWav(
            vocalPath, this.signal, Math.min(...lines.map((line) => line.start)), Math.max(...lines.map((line) => line.end))
          ) : undefined
        ]);
        if (this.signal.aborted) break;
        const start = clip.startMs / 1000;
        const verdict = await evaluateInlineDubClip({
          ...this.options, signal: this.signal, dubAudio, sourceAudio,
          clip: { groupId: clip.segmentIds[0], segmentIds: clip.segmentIds, start, end: start + rendered.durationSec, reasons: localReasons(clip) },
          lines: lines.map(({ id, translatedText, originalText, speaker, speakingStyle }) =>
            ({ id, translatedText, originalText, speaker, speakingStyle }))
        }, recheck ? undefined : () => { this.summary.fastAcceptedCount++; }, () => this.reserveFlashEscalation());
        if (!recheck) this.summary.screenedCount++;
        if ('unsupportedAudio' in verdict) {
          this.summary.skippedUnsupportedAudio = true;
          this.controller.abort();
          break;
        }
        results.push({ clip, verdict });
      } catch (error) {
        this.options.signal?.throwIfAborted();
        if (this.signal.aborted) break;
        console.warn('[DubAI] Inline audio inspection failed:', error);
        results.push({ clip, verdict: { action: 'needs_human', reason: 'Ses hakemi klibi inceleyemedi.' } });
      }
    }
    return results;
  }

  async resolve<T, TClip extends JudgeClip>(
    group: InspectGroup<TClip>,
    inspections: Promise<ClipInspection[]>,
    retry: (repair: InlineRepair) => Promise<{ value: T; group: InspectGroup<TClip> }>
  ): Promise<T | undefined> {
    const results = await inspections;
    this.options.signal?.throwIfAborted();
    for (const { clip, verdict } of results) {
      clip.fit = verdict.action === 'accept'
        ? { ...clip.fit, judgeAccepted: true, needsReview: false, reviewReason: undefined }
        : {
            ...clip.fit, judgeAccepted: false, needsReview: true,
            reviewReason: verdict.action === 'needs_human' ? verdict.reason :
              'advice' in verdict ? verdict.advice.reason : 'Farklı bir ses referansı gerekiyor.'
          };
    }
    if (this.signal.aborted) return undefined;
    const repair = this.findRepair(group.lines, results);
    if (!repair) return undefined;
    try {
      const next = await retry(repair);
      const checked = await this.enqueue(next.group, true);
      if (checked.length !== next.group.clips.length || checked.some(({ verdict }) => verdict.action !== 'accept')) {
        return undefined;
      }
      for (const { clip } of checked) {
        clip.fit = { ...clip.fit, judgeAccepted: true, needsReview: false, reviewReason: undefined };
      }
      repair.updates.forEach((update) => this.recordUpdate(update));
      this.summary.repairedCount++;
      return next.value;
    } catch (error) {
      this.options.signal?.throwIfAborted();
      console.warn('[DubAI] Inline audio repair failed:', error);
      return undefined;
    }
  }

  private findRepair(lines: DubLine[], results: readonly ClipInspection[]): InlineRepair | undefined {
    for (const { verdict } of results) {
      if (verdict.action === 'change_ref_retry') return { fixedRef: true, updates: [] };
      if (!('advice' in verdict)) continue;
      const { advice } = verdict;
      if (verdict.action === 'adjust_style') {
        const [plan] = planAudioJudgeRepairs([advice], lines);
        if (!plan.updates.length) continue;
        // Grouped speech uses one TTS delivery cue for all its lines.
        return {
          fixedRef: false, updates: lines.map(({ id }) => ({ id, speakingStyle: plan.updates[0].speakingStyle }))
        };
      }
      const stripText = (text: string) => stripInlineAudioTags(text).trim();
      const updates = lines.flatMap((line) => {
        if (!advice.segmentIds.includes(line.id)) return [];
        const [plan] = planAudioJudgeRepairs([{
          ...advice, segmentIds: [line.id], suggestedText: advice.segmentIds.length === 1 ? advice.suggestedText : undefined
        }], [line]);
        const proposed = plan.updates[0]?.translatedText;
        return proposed && stripText(proposed).length < stripText(line.translatedText).length
          ? [{ id: line.id, translatedText: proposed }] : [];
      });
      if (updates.length) return { fixedRef: false, updates };
    }
    return undefined;
  }

  async verifyOverlapIslands(options: Omit<OverlapMixOptions, keyof JudgeContext | 'vocalPath'>): Promise<void> {
    if (this.signal.aborted) return;
    const result = await verifyOverlapIslandsWithTempMix({ ...this.options, ...options, signal: this.signal });
    this.summary.overlapIslandsChecked = result.overlapIslandsChecked;
    this.summary.overlapIslandsAdjusted = result.overlapIslandsAdjusted;
    if (result.skippedUnsupportedAudio) this.summary.skippedUnsupportedAudio = true;
    result.segmentUpdates.forEach((update) => this.recordUpdate(update));
  }
}

interface OverlapClip {
  playStart: number;
  playEnd: number;
  speaker: string;
  isKeepOriginal?: boolean;
  translatedText?: string;
}

export function findOverlapIslands<T extends OverlapClip>(clips: readonly T[], minOverlapSec = 0.25): T[][] {
  const active = clips.filter((clip) => !clip.isKeepOriginal && !isKeepOriginalText(clip.translatedText))
    .sort((a, b) => a.playStart - b.playStart);
  const speakers = active.map((clip) => clip.speaker.trim().toLowerCase());
  const edges = active.map((): number[] => []);
  for (const [i, a] of active.entries()) {
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      if (a.playEnd - b.playStart + 1e-9 < minOverlapSec) break;
      if (speakers[i] === speakers[j] || Math.min(a.playEnd, b.playEnd) - b.playStart + 1e-9 < minOverlapSec) continue;
      edges[i].push(j);
      edges[j].push(i);
    }
  }
  const islands: T[][] = [];
  const assigned = new Set<number>();
  for (let i = 0; i < active.length && islands.length < 12; i++) {
    if (assigned.has(i) || !edges[i].length) continue;
    const members = new Set([i]);
    for (const member of members) {
      for (const neighbor of edges[member]) {
        if (members.size === 5) break;
        if (!assigned.has(neighbor)) members.add(neighbor);
      }
      if (members.size === 5) break;
    }
    // Preserve the bridge overlap when a capped island leaves a single adjacent clip.
    if (members.size === 1) members.add(edges[i][0]);
    for (const member of members) assigned.add(member);
    islands.push([...members].map((index) => active[index]));
  }
  return islands;
}

interface OverlapMixClip extends OverlapClip {
  segmentIds: string[];
  filePath: string;
  volume: number;
  isBackground?: boolean;
  isInnerMonologue?: boolean;
  fit: DubFitInfo;
}

interface OverlapMixOptions extends JudgeContext {
  clips: readonly OverlapMixClip[];
  workDir: string;
  instrumentalPath?: string;
  vocalPath?: string;
  mixFilters?: (clip: OverlapMixClip, delayMs: number) => string[];
}

const OVERLAP_QUESTIONS = {
  has_overlap_clash: DECISION_AUDIO_QUESTIONS.has_overlap_clash,
  has_cut_ending: DECISION_AUDIO_QUESTIONS.has_cut_ending,
  has_foreign_leak: DECISION_AUDIO_QUESTIONS.has_foreign_leak,
  voice_match: DECISION_AUDIO_QUESTIONS.voice_match
};

export async function verifyOverlapIslandsWithTempMix(options: OverlapMixOptions) {
  const { clips, workDir, instrumentalPath, vocalPath, signal } = options;
  const result = {
    overlapIslandsChecked: 0, overlapIslandsAdjusted: 0, skippedUnsupportedAudio: false,
    segmentUpdates: [] as DubSegmentUpdate[]
  };
  const islands = findOverlapIslands(clips);
  if (!islands.length) return result;
  const instrumental = instrumentalPath && existsSync(instrumentalPath) ? instrumentalPath : undefined;
  const threshold = CALIBRATED_DECISION_AUDIO_THRESHOLDS.overlapClashMax;
  for (const island of islands) {
    signal?.throwIfAborted();
    const start = Math.max(0, Math.min(...island.map((clip) => clip.playStart)) - 0.15);
    const end = Math.min(start + 14, Math.max(...island.map((clip) => clip.playEnd)) + 0.15);
    const duration = (end - start).toFixed(4);
    const tempPath = join(workDir, `temp_overlap_island_${randomUUID()}.wav`);
    const audible = island.filter((clip) => clip.playStart < end);
    if (audible.length < 2) continue;
    const segmentIds = audible.flatMap((clip) => clip.segmentIds);
    const source = vocalPath ? await readJudgeWav(vocalPath, signal, start, end) : undefined;
    const listen = async (): Promise<number | undefined> => {
      const args = ['-v', 'error', '-y', ...audible.flatMap((clip) => ['-i', clip.filePath])];
      const chains = audible.map((clip, i) => {
        const delay = Math.max(0, Math.round((clip.playStart - start) * 1000));
        const filters = options.mixFilters?.(clip, delay) ?? [`volume=${clip.volume}`, `adelay=${delay}:all=1`];
        return `[${i}:a]aformat=sample_rates=16000:channel_layouts=mono${filters.length ? ',' + filters.join(',') : ''}[a${i}]`;
      });
      if (instrumental) {
        args.push('-ss', start.toFixed(4), '-t', duration, '-i', instrumental);
        chains.push(`[${audible.length}:a]asetpts=PTS-STARTPTS,aformat=sample_rates=16000:channel_layouts=mono,volume=0.85[a${audible.length}]`);
      }
      const inputs = chains.map((_, i) => `[a${i}]`).join('');
      chains.push(`${inputs}amix=inputs=${chains.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${duration}[out]`);
      await execFilePromise('ffmpeg', [
        ...args, '-filter_complex', chains.join(';'), '-map', '[out]', '-t', duration, '-ar', '16000', '-ac', '1',
        '-c:a', 'pcm_s16le', tempPath
      ], { signal, windowsHide: true });
      const dub = await readFile(tempPath, { signal });
      const { answers, truncated } = await requestOpenRouterDecision({
        state: [
          `Audio 1 is a temporary mix with overlapping ${options.targetLang || 'Turkish'} dub lines. Ignore the window boundaries.`,
          buildAudioStatePart(dub, 'wav'),
          ...(source ? ['Audio 2 is the original vocal for comparison.', buildAudioStatePart(source.data, source.format)] : [])
        ],
        questions: OVERLAP_QUESTIONS, usageOp: 'audio-judge', unitLabel: 'ses', segmentIds,
        projectId: options.projectId, projectName: options.projectName, signal
      });
      return truncated ? undefined : readNoulAnswer(answers, 'has_overlap_clash')?.probability;
    };
    try {
      const probability = await listen();
      result.overlapIslandsChecked++;
      if (probability === undefined || probability < threshold) continue;
      const ranked = [...audible].sort((a, b) =>
        a.volume - b.volume || Number(Boolean(b.isInnerMonologue)) - Number(Boolean(a.isInnerMonologue)) ||
        Number(Boolean(b.isBackground)) - Number(Boolean(a.isBackground)) ||
        (a.playEnd - a.playStart) - (b.playEnd - b.playStart)
      );
      const secondary = ranked[0];
      const originalFit = secondary.fit;
      const lowerVolume = Math.max(0.22, Number((secondary.volume * 0.72).toFixed(2)));
      // Keep the dominant voice at its current mix level. Never raise an already quieter voice to the floor.
      let stillClashing = true;
      if (lowerVolume < secondary.volume) {
        secondary.volume = lowerVolume;
        result.overlapIslandsAdjusted++;
        result.segmentUpdates.push(...secondary.segmentIds.map((id) => ({ id, volume: lowerVolume })));
        secondary.fit = { ...secondary.fit, judgeAccepted: false, needsReview: true, reviewReason: 'overlap-clash' };
        const recheck = await listen();
        stillClashing = recheck === undefined || recheck >= threshold;
        if (!stillClashing) secondary.fit = { ...originalFit, needsReview: originalFit.needsReview ?? false };
      }
      if (stillClashing) {
        secondary.fit = { ...secondary.fit, judgeAccepted: false, needsReview: true, reviewReason: 'overlap-clash' };
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (rejectsDecisionAudio(error)) {
        result.skippedUnsupportedAudio = true;
        break;
      }
      console.warn('[DubAI] Temporary overlap mix verification failed:', error);
    } finally {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
  return result;
}
