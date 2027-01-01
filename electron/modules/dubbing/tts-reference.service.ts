import { execFileSync } from 'node:child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { TtsReferenceEntry } from '../ai/ai.types';
import { ConfigService, type StudioSettings } from '../../services/config.service';
import { writeTextAtomically } from '../atomic-file';
import type { DubbingContext } from './dubbing-context';
import type { SeparatedSegmentClip } from './overlap-separation.service';
import { execFilePromise, isKeepOriginalText, type PreviewSpeakerRefsRequest, type SynthesizeDubRequest } from './dubbing.types';
import { isHighIntensityEmotion, resolveVoiceIdentityKey } from './scene-emotion.service';
import { isVoiceprintName } from './speaker-labels';
import { cosineSimilarity } from './voice-consistency.service';

const REF_LOUDNESS_FILTER = 'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11';
const REFERENCE_PCM_ARGS = ['-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le'];
const MIN_PEAK_DB = -16;

export type RefEmotionBucket = 'neutral' | 'intense' | 'soft';

export interface SpeakerReferenceEntry {
  path: string;
  bucket: RefEmotionBucket;
  qualityScore: number;
  durationSec: number;
  meanDb: number;
  maxDb: number;
  camCosine?: number;
  inheritedFromSeries?: boolean;
  segmentId?: string;
  sampleText?: string;
  startSec?: number;
  endSec?: number;
}

export interface PromoteSeriesGoldenRefRequest {
  seriesId: string;
  projectId?: string;
  speakerName: string;
  sourcePath: string;
  bucket?: RefEmotionBucket;
  sampleText?: string;
  pinned?: boolean;
}

export interface SeriesGoldenRefEntry {
  speakerKey: string;
  speakerName: string;
  projectId?: string;
  path: string;
  bucket: RefEmotionBucket;
  sampleText?: string;
  pinned: boolean;
  qualityScore?: number;
}

export interface SpeakerReferenceBankSnapshot {
  speakerKey: string;
  displayName: string;
  primaryPath: string;
  overridden: boolean;
  candidates: SpeakerReferenceEntry[];
}

type ReferenceProvenance = Pick<SpeakerReferenceEntry, 'segmentId' | 'sampleText' | 'startSec' | 'endSec'>;
type ReferenceAudioMetrics = Pick<SpeakerReferenceEntry, 'durationSec' | 'meanDb' | 'maxDb'>;
type CachedReferenceCandidate = ReferenceAudioMetrics & ReferenceProvenance & { bucket: RefEmotionBucket; textLen: number };
type ReferenceSegment = Omit<SynthesizeDubRequest['segments'][number], 'id' | 'voice'> & { id?: string };
type ReferenceBankOptions = {
  seriesId?: string;
  settings?: StudioSettings['dubbing'];
  allowSeriesPromotion?: boolean;
  speakerKeys?: ReadonlySet<string>;
  signal?: AbortSignal;
  embedFile?: (filePath: string) => Promise<{ embedding: number[]; pitchHz?: number } | null>;
};

function speakerReferenceHash(speakerKey: string): string {
  return crypto.createHash('md5').update(speakerKey).digest('hex').slice(0, 10);
}

export function classifyRefEmotionBucket(speakingStyle?: string, text?: string, audioEmotion?: string): RefEmotionBucket {
  const cues = [speakingStyle, audioEmotion, ...(text?.match(/\[[^\]]+\]/g) ?? [])].join(' ').toLowerCase()
    .normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
  if (isHighIntensityEmotion(speakingStyle, text) ||
      /\b(?:angry|furious|shout|yell|scream|panic|excited|intense|ofke|bagir)\w*\b/.test(cues)) return 'intense';
  if (/\b(?:whisper|soft|gentle|quiet|sad|cry|tearful|intimate|breathy|hesitant|fisilti|yumusak|uzgun)\w*\b/.test(cues)) {
    return 'soft';
  }
  return 'neutral';
}

export function scoreReferenceCandidate({
  durationSec, textLen, bucket, meanDb, maxDb, camCosineToCentroid
}: {
  durationSec: number;
  textLen: number;
  bucket: RefEmotionBucket;
  meanDb?: number;
  maxDb?: number;
  camCosineToCentroid?: number;
}): number {
  const distanceFromIdeal = Math.max(0, 2.5 - durationSec, durationSec - 6);
  let score = Math.max(0, 5 - distanceFromIdeal * 2) + Math.min(Math.max(0, textLen) / 20, 2);
  if (bucket === 'neutral') score += 2.5;
  if (bucket === 'soft') score -= 1.5;
  if (meanDb !== undefined && meanDb >= -26) score += 1.5;
  if (maxDb !== undefined && maxDb >= -14) score += 1.5;
  if (camCosineToCentroid !== undefined) {
    if (camCosineToCentroid >= 0.65) score += 3;
    if (camCosineToCentroid < 0.45) score -= 15;
  }
  return score;
}

export function filterOutlierReferenceEmbeddings(
  candidates: ReadonlyArray<{ id: string; embedding?: number[] }>, minCosine = 0.45
): { keptIds: Set<string>; cosineById: Map<string, number> } {
  const keptIds = new Set(candidates.map(({ id }) => id));
  const cosineById = new Map<string, number>();
  const byDimension = new Map<number, Array<{ id: string; unit: number[] }>>();
  for (const { id, embedding } of candidates) {
    if (!embedding?.length) continue;
    const norm = Math.hypot(...embedding);
    if (!Number.isFinite(norm) || norm === 0) continue;
    const group = byDimension.get(embedding.length) ?? [];
    group.push({ id, unit: embedding.map((value) => value / norm) });
    byDimension.set(embedding.length, group);
  }
  const valid = [...byDimension.values()].sort((a, b) => b.length - a.length)[0];
  if (!valid || valid.length < 3) return { keptIds, cosineById };

  const centroid = valid[0].unit.map((_, index) =>
    valid.reduce((sum, { unit }) => sum + unit[index], 0) / valid.length
  );
  const norm = Math.hypot(...centroid);
  const normalizedCentroid = norm > 0 ? centroid.map((value) => value / norm) : centroid;
  let bestId = valid[0].id;
  let bestCosine = -Infinity;
  for (const { id, unit } of valid) {
    const cosine = cosineSimilarity(unit, normalizedCentroid);
    cosineById.set(id, cosine);
    if (cosine < minCosine) keptIds.delete(id);
    if (cosine > bestCosine) {
      bestId = id;
      bestCosine = cosine;
    }
  }
  keptIds.add(bestId);
  return { keptIds, cosineById };
}

export interface CleanDubReference {
  path: string;
  text: string;
  hash: string;
}

interface SegmentReferenceRequest {
  projectId: string;
  seriesId?: string;
  sourceFilePath?: string;
  separatedSegmentClips?: ReadonlyMap<string, SeparatedSegmentClip>;
  timeline: SynthesizeDubRequest['segments'];
  group: { segmentIds: string[]; start: number; end: number };
  speakerKey: string;
  isolateOwnLine?: boolean;
  fixedRefs: string[];
  fallbackRefs?: string[];
  previousDub?: CleanDubReference;
  maxRefs: number;
  settings: StudioSettings['dubbing'];
  forceInstructions?: boolean;
  speakingStyle?: string;
  text?: string;
}

export function shouldPinIdentityReference(
  speakingStyle: string | undefined,
  text: string | undefined,
  settings: Pick<StudioSettings['dubbing'], 'ttsRefMode'>
): boolean {
  return settings.ttsRefMode === 'per-line' && isHighIntensityEmotion(speakingStyle, text);
}

function extractOpeningToken(text?: string): string {
  if (!text) return '';
  const cleaned = text
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/^[\s"'“”‘’«»(\[—–\-.,!?…:;]+/, '')
    .trim();
  const first = cleaned.split(/[\s.,!?…:;—–\-"'“”‘’()\[\]]+/)[0] || '';
  return first
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Returns true when the translated line opens with the same word/proper noun as the original line
 * (e.g. "Lohman is... dead." -> "Lohman... öldü." or "Ruijerd began..." -> "Ruijerd bana...").
 * Feeding the segment's own original Japanese clip as a per-line reference in this case frequently
 * causes autoregressive voice-cloning models to echo the original Japanese continuation instead of Turkish.
 */
export function hasSharedOpeningToken(originalText?: string, translatedText?: string): boolean {
  const orig = extractOpeningToken(originalText);
  const tr = extractOpeningToken(translatedText);
  if (orig.length < 3 || tr.length < 3) return false;
  if (orig === tr) return true;
  const minPrefix = Math.min(orig.length, tr.length);
  return minPrefix >= 4 && (orig.startsWith(tr) || tr.startsWith(orig));
}

export function passesContinuityDriftGuard(
  fallbackUsed: boolean,
  clipped: boolean,
  tempo: number,
  effectiveDurationSec: number
): boolean {
  return !fallbackUsed && !clipped && tempo <= 1.15 && effectiveDurationSec >= 1.2;
}

export class TtsReferenceService {
  private readonly durationByPath = new Map<string, { stamp: string; duration: Promise<number | null> }>();
  private referenceBankBySpeaker = new Map<string, SpeakerReferenceEntry[]>();
  constructor(private readonly ctx: Pick<DubbingContext, 'getProjectSubDir' | 'probeAudioDuration'> &
    Partial<Pick<DubbingContext, 'getVideosRoot'>>) {}

  private seriesRefsDirectory(seriesId: string): string {
    if (typeof seriesId !== 'string' || !/^[a-z0-9_-]+$/i.test(seriesId)) throw new Error('Invalid series ID');
    const root = this.ctx.getVideosRoot?.() ?? ConfigService.getVideosDirectory();
    if (!root) throw new Error('Videos directory is unavailable');
    return path.join(root, 'series-refs', seriesId);
  }

  private readSeriesRefs(dir: string): SeriesGoldenRefEntry[] {
    let stored: unknown;
    try {
      stored = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((entry: SeriesGoldenRefEntry | null) => {
      if (!entry || !isVoiceprintName(entry.speakerName) ||
          entry.speakerKey !== resolveVoiceIdentityKey(entry.speakerName) ||
          typeof entry.path !== 'string' || !/^ref_[a-f0-9-]{36}[.]wav$/.test(entry.path)) return [];
      const clipPath = path.join(dir, entry.path);
      return fs.lstatSync(clipPath, { throwIfNoEntry: false })?.isFile() ? [{ ...entry, path: clipPath }] : [];
    });
  }

  private writeSeriesRefs(dir: string, refs: SeriesGoldenRefEntry[]): void {
    const entries = refs.map((entry) => ({ ...entry, path: path.basename(entry.path) }));
    writeTextAtomically(path.join(dir, 'manifest.json'), JSON.stringify(entries, null, 2));
  }

  public listSeriesGoldenRefs(seriesId: string): SeriesGoldenRefEntry[] {
    return this.readSeriesRefs(this.seriesRefsDirectory(seriesId));
  }

  private saveSeriesRef(dir: string, entry: SeriesGoldenRefEntry, auto = false): SeriesGoldenRefEntry {
    const entries = this.readSeriesRefs(dir);
    const previous = entries.find((candidate) => candidate.speakerKey === entry.speakerKey);
    if (auto && previous && (previous.pinned || (previous.qualityScore ?? -Infinity) >= (entry.qualityScore ?? 0))) {
      fs.rmSync(entry.path, { force: true });
      return previous;
    }
    this.writeSeriesRefs(dir, [...entries.filter(({ speakerKey }) => speakerKey !== entry.speakerKey), entry]);
    if (previous) this.removeSeriesRefFile(previous.path);
    return entry;
  }

  private removeSeriesRefFile(filePath: string): void {
    try {
      fs.rmSync(filePath, { force: true });
    } catch (error) {
      console.warn('[Dubbing] Could not remove series reference audio', error);
    }
  }

  private seriesRefEntry(dir: string, req: PromoteSeriesGoldenRefRequest): SeriesGoldenRefEntry {
    const speakerName = req.speakerName?.trim();
    if (!isVoiceprintName(speakerName)) throw new Error('Series references require a named speaker');
    return {
      speakerKey: resolveVoiceIdentityKey(speakerName), speakerName,
      path: path.join(dir, 'ref_' + crypto.randomUUID() + '.wav'),
      bucket: req.bucket ?? 'neutral', pinned: req.pinned ?? true,
      ...(req.projectId ? { projectId: req.projectId } : {}),
      ...(req.sampleText?.trim() ? { sampleText: req.sampleText.trim().slice(0, 160) } : {})
    };
  }

  public promoteSeriesGoldenRef(req: PromoteSeriesGoldenRefRequest): SeriesGoldenRefEntry {
    const dir = this.seriesRefsDirectory(req.seriesId);
    const entry = this.seriesRefEntry(dir, req);
    if (typeof req.sourcePath !== 'string' || !fs.statSync(req.sourcePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Series reference source must be an audio file');
    }
    fs.mkdirSync(dir, { recursive: true });
    try {
      execFileSync('ffmpeg', this.normalizeSeriesRefArgs(req.sourcePath, entry.path), { stdio: 'pipe', timeout: 30_000 });
      if (fs.statSync(entry.path).size <= 78) throw new Error('Series reference source contains no audio');
      return this.saveSeriesRef(dir, entry);
    } catch (error) {
      this.removeSeriesRefFile(entry.path);
      throw error;
    }
  }

  public deleteSeriesGoldenRef(seriesId: string, speakerKey: string): boolean {
    const dir = this.seriesRefsDirectory(seriesId);
    const entries = this.readSeriesRefs(dir);
    const entry = entries.find((candidate) => candidate.speakerKey === speakerKey);
    if (!entry) return false;
    this.writeSeriesRefs(dir, entries.filter((candidate) => candidate !== entry));
    this.removeSeriesRefFile(entry.path);
    return true;
  }

  private normalizeSeriesRefArgs(sourcePath: string, targetPath: string): string[] {
    return ['-nostdin', '-y', '-i', path.resolve(sourcePath), '-map', '0:a:0', '-vn', '-t', '9', '-af', REF_LOUDNESS_FILTER,
      ...REFERENCE_PCM_ARGS, targetPath];
  }

  private async autoPromoteSeriesRef(
    seriesId: string, projectId: string, speakerName: string, candidate: SpeakerReferenceEntry, signal?: AbortSignal
  ): Promise<SeriesGoldenRefEntry | undefined> {
    const dir = this.seriesRefsDirectory(seriesId);
    const entry = {
      ...this.seriesRefEntry(dir, { seriesId, projectId, speakerName, sourcePath: candidate.path,
        sampleText: candidate.sampleText, pinned: false }),
      qualityScore: candidate.qualityScore
    };
    try {
      signal?.throwIfAborted();
      fs.mkdirSync(dir, { recursive: true });
      await execFilePromise('ffmpeg', this.normalizeSeriesRefArgs(candidate.path, entry.path), { signal, timeout: 30_000 });
      signal?.throwIfAborted();
      return this.saveSeriesRef(dir, entry, true);
    } catch (error) {
      this.removeSeriesRefFile(entry.path);
      signal?.throwIfAborted();
      console.warn('[Dubbing] Could not store series reference audio', error);
      return undefined;
    }
  }

  public getSpeakerReferenceBank(speakerKey: string): SpeakerReferenceEntry[] {
    return (this.referenceBankBySpeaker.get(speakerKey) ?? []).map((entry) => ({ ...entry }));
  }

  public readSpeakerRefOverrides(projectId: string): Record<string, string> {
    const file = path.join(this.ctx.getProjectSubDir(projectId, 'refs'), 'speaker-ref-overrides.json');
    const overrides: Record<string, string> = Object.create(null);
    try {
      const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        for (const [key, value] of Object.entries(stored)) {
          if (typeof value === 'string') overrides[key] = value;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return overrides;
  }

  public setSpeakerRefOverride(projectId: string, speakerKey: string, clipPath: string | null): void {
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const overrides = this.readSpeakerRefOverrides(projectId);
    if (clipPath === null) {
      delete overrides[speakerKey];
    } else {
      const validPath = this.validSpeakerOverride(refsDir, speakerKey, clipPath);
      if (!validPath) throw new Error('Invalid speaker reference clip');
      overrides[speakerKey] = validPath;
    }
    writeTextAtomically(path.join(refsDir, 'speaker-ref-overrides.json'), JSON.stringify(overrides, null, 2));
  }

  private validSpeakerOverride(refsDir: string, speakerKey: string, clipPath?: string): string | undefined {
    if (!clipPath || !fs.existsSync(clipPath)) return undefined;
    const name = path.basename(clipPath);
    const match = /^ref_([0-9a-f]{10})_[0-9a-f]{8}[.]wav$/.exec(name);
    if (match?.[1] !== speakerReferenceHash(speakerKey) || path.relative(refsDir, clipPath) !== name ||
        !fs.lstatSync(clipPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    return path.join(refsDir, name);
  }

  public async previewSpeakerReferenceBank(
    req: PreviewSpeakerRefsRequest,
    options?: ReferenceBankOptions
  ): Promise<SpeakerReferenceBankSnapshot[]> {
    const source = req.vocalPath && fs.existsSync(req.vocalPath) ? req.vocalPath : req.sourceFilePath;
    const speakerKeys = req.speakerKeys ? new Set(req.speakerKeys) : undefined;
    const { bank, overridden } = await this.buildSpeakerReferenceBank(req.projectId, source, req.segments, 3, undefined,
      { ...options, seriesId: req.seriesId, allowSeriesPromotion: false, speakerKeys });
    const names = new Map<string, string>();
    for (const seg of req.segments) {
      const speaker = seg.speaker?.trim() || 'konuşmacı 1';
      const key = resolveVoiceIdentityKey(speaker, seg);
      if ((!speakerKeys || speakerKeys.has(key)) && !names.has(key)) {
        names.set(key, key === resolveVoiceIdentityKey(speaker) ? speaker : key);
      }
    }
    return [...names].map(([speakerKey, displayName]) => {
      const candidates = bank.get(speakerKey) ?? [];
      return {
        speakerKey, displayName, candidates, primaryPath: candidates[0]?.path ?? '',
        overridden: overridden.has(speakerKey)
      };
    });
  }

  public async resolveSegmentReferences(
    request: SegmentReferenceRequest
  ): Promise<{
    refs: TtsReferenceEntry[];
    refHash: string;
    shortestRefSec: number | null;
    fellBackFromPerLine: boolean;
    autoForceInstructions: boolean;
  }> {
    const { maxRefs, settings, previousDub } = request;
    let { fixedRefs } = request;
    const selected: Array<string | CleanDubReference> = [];
    let usedOwnLineRef = false;
    const firstSegId = request.group.segmentIds[0];
    const firstSeg = firstSegId ? request.timeline.find((s) => s.id === firstSegId) : undefined;
    const bucket = classifyRefEmotionBucket(
      request.speakingStyle ?? firstSeg?.speakingStyle, request.text ?? firstSeg?.translatedText, firstSeg?.audioEmotion
    );
    const seriesId = settings.ttsRefScope === 'series' && maxRefs > 0 && !request.isolateOwnLine
      ? request.seriesId : undefined;
    if (request.seriesId && fixedRefs.length) {
      const seriesDir = this.seriesRefsDirectory(request.seriesId);
      fixedRefs = fixedRefs.filter((ref) => path.dirname(ref) !== seriesDir);
    }
    const golden = seriesId && isVoiceprintName(request.speakerKey)
      ? this.listSeriesGoldenRefs(seriesId).find(({ speakerKey }) => speakerKey === request.speakerKey)
      : undefined;
    if (golden) {
      const refsDir = this.ctx.getProjectSubDir(request.projectId, 'refs');
      const override = this.validSpeakerOverride(refsDir, request.speakerKey,
        this.readSpeakerRefOverrides(request.projectId)[request.speakerKey]);
      const local = fixedRefs;
      fixedRefs = [...new Set([
        ...(override ? [override] : []),
        ...(golden.pinned || golden.bucket === 'neutral' ? [golden.path, ...local] : [...local, golden.path])
      ])];
    }
    const emotionalRef = bucket === 'neutral' ? undefined : this.referenceBankBySpeaker.get(request.speakerKey)
      ?.find((entry) => entry.bucket === bucket && entry.qualityScore >= 5 && fixedRefs.indexOf(entry.path) > 0)?.path;
    const identity = (emotionalRef
      ? [fixedRefs[0], emotionalRef, ...fixedRefs.slice(1).filter((ref) => ref !== emotionalRef)]
      : fixedRefs).slice(0, maxRefs);
    const matchingRef = emotionalRef && identity[1] === emotionalRef ? emotionalRef : undefined;
    const pinIdentity = identity.length > 0 && shouldPinIdentityReference(
      request.speakingStyle ?? firstSeg?.speakingStyle,
      request.text ?? firstSeg?.translatedText,
      settings
    );
    const skipOwnLineForEcho = Boolean(
      firstSeg && hasSharedOpeningToken(firstSeg.originalText, firstSeg.translatedText)
    );
    if (maxRefs > 0) {
      if (request.isolateOwnLine) {
        const own = await this.prepareSegmentReference(request, 800_000);
        usedOwnLineRef = Boolean(own);
        if (own) selected.push(own);
        else if (request.fallbackRefs?.[0]) selected.push(request.fallbackRefs[0]);
      } else if (settings.ttsRefMode === 'fixed') {
        selected.push(...identity);
      } else if (settings.ttsRefMode === 'per-line' || maxRefs === 1) {
        if (pinIdentity || matchingRef || golden?.pinned) selected.push(identity[0]);
        if (matchingRef) selected.push(matchingRef);
        const own = skipOwnLineForEcho || selected.length >= maxRefs
          ? undefined : await this.prepareSegmentReference(request, 2_000_000);
        usedOwnLineRef = Boolean(own);
        if (own) selected.push(own);
        else if (selected.length === 0) selected.push(...identity.slice(0, 1));
      } else {
        selected.push(...identity.slice(0, 1));
        if (matchingRef) selected.push(matchingRef);
        if (selected.length < maxRefs && previousDub && fs.existsSync(previousDub.path)) selected.push(previousDub);
        if (selected.length < maxRefs && !skipOwnLineForEcho) {
          const own = await this.prepareSegmentReference(request, 1_200_000);
          if (own) selected.push(own);
        }
      }
    }

    const selectedRefs = selected.map((ref) => ref === golden?.path && golden.sampleText
      ? { path: golden.path, text: golden.sampleText, hash: path.basename(golden.path) } : ref);
    const refs = selectedRefs.map((ref) => typeof ref === 'string' ? ref : {
      path: ref.path,
      ...(settings.sendRefTranscriptText && ref.text ? { text: ref.text } : {})
    });
    const durations = await Promise.all(refs.map((ref) => this.getReferenceDuration(typeof ref === 'string' ? ref : ref.path)));
    const knownDurations = durations.filter((duration): duration is number => duration !== null);
    const shortestRefSec = knownDurations.length ? Math.min(...knownDurations) : null;
    const fellBackFromPerLine = (request.isolateOwnLine || settings.ttsRefMode === 'per-line' || maxRefs === 1) &&
      !usedOwnLineRef && selected.length > 0;
    const autoForceInstructions =
      request.forceInstructions !== false &&
      ((pinIdentity && maxRefs === 1) || (settings.autoForceInstructionsShortRef &&
        ((shortestRefSec !== null && shortestRefSec < 2) || fellBackFromPerLine)));
    const signatures = selectedRefs.map((ref) => typeof ref === 'string'
      ? [path.basename(ref)]
      : [ref.hash, settings.sendRefTranscriptText ? ref.text : '']);
    const effectiveSendInstructions =
      request.forceInstructions === false
        ? Boolean(settings.sendInstructionsWithRef)
        : Boolean(settings.sendInstructionsWithRef || request.forceInstructions || autoForceInstructions);
    const refHash = crypto.createHash('sha256')
      .update(JSON.stringify([
        request.speakerKey, signatures, settings.ttsRefSource, settings.ttsRefClipCount,
        settings.normalizeRefLufs, settings.sendRefTranscriptText,
        effectiveSendInstructions,
        ...(request.isolateOwnLine ? ['isolated-per-line'] : [])
      ]))
      .digest('hex');
    return { refs, refHash, shortestRefSec, fellBackFromPerLine, autoForceInstructions };
  }

  private async getReferenceDuration(filePath: string): Promise<number | null> {
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) return null;
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const cached = this.durationByPath.get(filePath);
    if (cached?.stamp === stamp) return cached.duration;
    const duration = this.readPcmWavDuration(filePath, stat.size)
      .catch(() => null)
      .then(async (wavDuration) => {
        if (wavDuration !== null) return wavDuration;
        const probed = await this.ctx.probeAudioDuration(filePath).catch(() => 0);
        return Number.isFinite(probed) && probed > 0 ? probed : null;
      });
    this.durationByPath.set(filePath, { stamp, duration });
    if (await duration === null && this.durationByPath.get(filePath)?.duration === duration) {
      this.durationByPath.delete(filePath);
    }
    return duration;
  }

  private async readPcmWavDuration(filePath: string, size: number): Promise<number | null> {
    if (path.extname(filePath).toLowerCase() !== '.wav') return null;
    const file = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;

      let isExpectedPcm = false;
      // FFmpeg may put metadata chunks between the format and audio data headers.
      for (let offset = 12; offset + 8 <= bytesRead;) {
        const tag = buffer.toString('ascii', offset, offset + 4);
        const length = buffer.readUInt32LE(offset + 4);
        const data = offset + 8;
        if (tag === 'fmt ' && length >= 16 && data + 16 <= bytesRead) {
          isExpectedPcm = buffer.readUInt16LE(data) === 1 && buffer.readUInt16LE(data + 2) === 1 &&
            buffer.readUInt32LE(data + 4) === 24000 && buffer.readUInt16LE(data + 14) === 16;
        }
        if (tag === 'data') {
          return isExpectedPcm && length > 0 && data + length <= size ? length / 48000 : null;
        }
        offset = data + length + (length % 2);
      }
      return null;
    } finally {
      await file.close();
    }
  }

  private async prepareSegmentReference(
    { projectId, sourceFilePath, timeline, group, settings, separatedSegmentClips }: SegmentReferenceRequest,
    minDurationUs: number
  ): Promise<CleanDubReference | undefined> {
    const separated = group.segmentIds.length === 1 ? separatedSegmentClips?.get(group.segmentIds[0]) : undefined;
    const clip = separated && fs.existsSync(separated.clipPath) ? separated : undefined;
    const inputPath = clip?.clipPath ?? sourceFilePath;
    if (!inputPath || !fs.existsSync(inputPath)) return undefined;

    const memberIds = new Set(group.segmentIds);
    const members = timeline.filter((seg) => memberIds.has(seg.id)).sort((a, b) => a.start - b.start);
    if (members.length === 0) return undefined;
    const identities = new Set(members.map((seg) => resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg)));
    if (identities.size > 1) return undefined;

    // Stay within the original subtitle bounds even if alignment extended the group.
    const firstStart = members[0].start;
    const lastEnd = Math.max(...members.map((seg) => seg.end));
    let start = Math.max(0, group.start, firstStart);
    let end = Math.min(group.end, lastEnd);
    if (!clip) {
      for (const seg of timeline) {
        if (memberIds.has(seg.id) || !Number.isFinite(seg.start) ||
            !Number.isFinite(seg.end) || seg.end <= seg.start) continue;
        if (seg.start <= firstStart) start = Math.max(start, seg.end);
        else end = Math.min(end, seg.start);
      }
    }
    const startUs = clip ? Math.round(Math.max(0, clip.start) * 1_000_000) : Math.ceil(start * 1_000_000);
    const endUs = clip ? Math.round(clip.end * 1_000_000) : Math.floor(end * 1_000_000);
    const durationUs = endUs - startUs;
    if (!Number.isFinite(durationUs) || durationUs < minDurationUs) return undefined;

    const originalTexts = members.map((seg) => seg.originalText?.trim());
    const text = settings.sendRefTranscriptText && (clip || (start === firstStart && end === lastEnd)) &&
      originalTexts.every(Boolean) ? originalTexts.join(' ').replace(/\s+/g, ' ') : '';
    const minMeanDb = Math.max(-31, settings.refMinVolumeDb);
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const tempId = crypto.randomUUID();
    const raw = path.join(refsDir, `tmp_seg_raw_${tempId}.wav`);
    const normalized = path.join(refsDir, `tmp_seg_norm_${tempId}.wav`);
    try {
      const sourceStat = fs.statSync(inputPath);
      const hash = crypto.createHash('sha256').update(JSON.stringify([
        'segment-v1', inputPath, sourceStat.size, sourceStat.mtimeMs, startUs, durationUs,
        minDurationUs, minMeanDb, settings.normalizeRefLufs
      ])).digest('hex').slice(0, 24);
      const clipPath = path.join(refsDir, `seg_${hash}.wav`);
      if (fs.existsSync(clipPath)) return { path: clipPath, text, hash };

      const pcmArgs = ['-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le'];
      await execFilePromise('ffmpeg', [
        '-y', '-ss', (startUs / 1_000_000).toFixed(6), '-i', inputPath,
        '-t', (durationUs / 1_000_000).toFixed(6), '-map', '0:a:0', '-vn', ...pcmArgs, raw
      ]);
      const actualDuration = await this.ctx.probeAudioDuration(raw);
      if (!(actualDuration >= minDurationUs / 1_000_000)) return undefined;
      const vol = await this.probeAudioVolumeDb(raw);
      if (!vol || vol.meanDb < minMeanDb || vol.maxDb < MIN_PEAK_DB) return undefined;

      if (settings.normalizeRefLufs) {
        await execFilePromise('ffmpeg', ['-y', '-i', raw, '-af', REF_LOUDNESS_FILTER, ...pcmArgs, normalized]);
      }
      fs.renameSync(settings.normalizeRefLufs ? normalized : raw, clipPath);
      return { path: clipPath, text, hash };
    } catch {
      return undefined;
    } finally {
      for (const temporaryPath of [raw, normalized]) {
        try { fs.rmSync(temporaryPath, { force: true }); } catch {}
      }
    }
  }

  public async prepareSpeakerReferenceClips(
    projectId: string,
    sourceFilePath: string | undefined,
    segments: ReadonlyArray<ReferenceSegment>,
    maxRefsPerSpeaker: number,
    separatedSegmentClips?: ReadonlyMap<string, SeparatedSegmentClip>,
    options?: ReferenceBankOptions
  ): Promise<Map<string, string[]>> {
    const { bank } = await this.buildSpeakerReferenceBank(
      projectId, sourceFilePath, segments, maxRefsPerSpeaker, separatedSegmentClips, options
    );
    this.referenceBankBySpeaker = bank;
    return new Map([...bank].map(([key, entries]) => [key, entries.map(({ path }) => path)]));
  }

  private async buildSpeakerReferenceBank(
    projectId: string,
    sourceFilePath: string | undefined,
    segments: ReadonlyArray<ReferenceSegment>,
    maxRefsPerSpeaker: number,
    separatedSegmentClips?: ReadonlyMap<string, SeparatedSegmentClip>,
    options?: ReferenceBankOptions
  ): Promise<{ bank: Map<string, SpeakerReferenceEntry[]>; overridden: Set<string> }> {
    const bank = new Map<string, SpeakerReferenceEntry[]>();
    const overridden = new Set<string>();
    if (maxRefsPerSpeaker <= 0) return { bank, overridden };
    const originalPath = sourceFilePath && fs.existsSync(sourceFilePath) ? sourceFilePath : undefined;

    const MIN_REF_US = 1_200_000;
    const MIN_SHORT_REF_US = 800_000;
    const refsDir = this.ctx.getProjectSubDir(projectId, 'refs');
    const overrides = this.readSpeakerRefOverrides(projectId);
    const dubSettings = options?.settings ?? ConfigService.getStudioSettings().dubbing;
    const seriesId = dubSettings.ttsRefScope === 'series' ? options?.seriesId : undefined;
    const seriesRefs = new Map(seriesId ? this.listSeriesGoldenRefs(seriesId).map((ref) => [ref.speakerKey, ref]) : []);
    const names = new Map<string, string>();
    const bySpeaker = new Map<string, Array<{
      inputPath: string; startUs: number; durationUs: number; bucket: RefEmotionBucket; textLen: number; score: number;
      provenance: ReferenceProvenance;
    }>>();
    const timeline = segments
      .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let previousEnd = 0;
    for (const [index, seg] of timeline.entries()) {
      let startUs = Math.ceil(Math.max(0, seg.start, previousEnd) * 1_000_000);
      const endUs = Math.floor(Math.min(seg.end, timeline[index + 1]?.start ?? seg.end) * 1_000_000);
      previousEnd = Math.max(previousEnd, seg.end);
      let durationUs = Math.min(9_000_000, endUs - startUs);
      let inputPath = originalPath;
      if (durationUs < MIN_REF_US || !inputPath) {
        const clip = seg.id ? separatedSegmentClips?.get(seg.id) : undefined;
        if (clip && fs.existsSync(clip.clipPath)) {
          const separatedStartUs = Math.round(Math.max(0, clip.start) * 1_000_000);
          const separatedDurationUs = Math.min(9_000_000, Math.round(clip.end * 1_000_000) - separatedStartUs);
          if (separatedDurationUs >= MIN_SHORT_REF_US) {
            inputPath = clip.clipPath;
            startUs = separatedStartUs;
            durationUs = separatedDurationUs;
          }
        }
      }
      const key = resolveVoiceIdentityKey(seg.speaker?.trim() || 'konuşmacı 1', seg);
      if (options?.speakerKeys && !options.speakerKeys.has(key)) continue;
      const name = seg.speaker?.trim();
      if (seriesId && isVoiceprintName(name) && isVoiceprintName(key) && !names.has(key)) {
        names.set(key, resolveVoiceIdentityKey(name) === key ? name : key);
      }
      const arr = bySpeaker.get(key) ?? [];
      bySpeaker.set(key, arr);
      if (!inputPath || durationUs < MIN_SHORT_REF_US || isKeepOriginalText(seg.translatedText)) continue;

      const transcript = (seg.originalText || seg.translatedText || '').trim();
      const textLen = transcript.length;
      const bucket = classifyRefEmotionBucket(seg.speakingStyle, seg.translatedText, seg.audioEmotion);
      const score = scoreReferenceCandidate({ durationSec: durationUs / 1_000_000, textLen, bucket });
      const sourceStartSec = inputPath === originalPath ? startUs / 1_000_000 : seg.start;
      const provenance = {
        segmentId: seg.id, sampleText: transcript.length > 160 ? transcript.slice(0, 159) + '…' : transcript,
        startSec: sourceStartSec, endSec: Math.min(seg.end, sourceStartSec + durationUs / 1_000_000)
      };
      arr.push({ inputPath, startUs, durationUs, bucket, textLen, score, provenance });
    }

    const MIN_CLEAN_MEAN_DB = dubSettings.refMinVolumeDb;
    const normalizeRefLufs = dubSettings.normalizeRefLufs;
    const sourceSignatures = new Map<string, string>();

    for (const [speakerKey, segs] of bySpeaker.entries()) {
      segs.sort((a, b) => b.score - a.score);
      // Give each bucket a chance before filling the bounded candidate pool.
      const bucketLeaders = (['neutral', 'intense', 'soft'] as const)
        .flatMap((bucket) => segs.find((seg) => seg.bucket === bucket) ?? []);
      const ordered = [...new Set([...bucketLeaders, ...segs])];
      const speakerHash = speakerReferenceHash(speakerKey);
      const overridePath = this.validSpeakerOverride(refsDir, speakerKey, overrides[speakerKey]);
      const candidates = new Map<string, CachedReferenceCandidate>();

      const preferredAttempts = Math.max(maxRefsPerSpeaker * 4, 8);
      for (const [attempt, { inputPath, startUs, durationUs, bucket, textLen, provenance }] of ordered.entries()) {
        if (attempt >= preferredAttempts && candidates.size >= Math.min(3, maxRefsPerSpeaker) &&
            (!options?.embedFile || candidates.size >= 3)) break;
        let sourceSignature = sourceSignatures.get(inputPath);
        if (!sourceSignature) {
          try {
            const stat = fs.statSync(inputPath);
            sourceSignature = JSON.stringify(['v4', inputPath, stat.size, stat.mtimeMs, normalizeRefLufs, MIN_CLEAN_MEAN_DB]);
            sourceSignatures.set(inputPath, sourceSignature);
          } catch {
            continue;
          }
        }

        // 24 kHz, 16-bit mono PCM, plus the minimum WAV header.
        const minWavBytes = (durationUs >= MIN_REF_US ? MIN_REF_US : MIN_SHORT_REF_US) * 48_000 / 1_000_000 + 44;
        const clipHash = crypto
          .createHash('md5')
          .update(JSON.stringify([sourceSignature, startUs, durationUs]))
          .digest('hex')
          .slice(0, 8);
        const outWav = path.join(refsDir, `ref_${speakerHash}_${clipHash}.wav`);
        if (candidates.has(outWav)) continue;
        const metadataPath = `${outWav}.json`;
        try {
          const cached = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as ReferenceAudioMetrics;
          if (fs.statSync(outWav).size >= minWavBytes && Number.isFinite(cached.durationSec) &&
              cached.meanDb >= MIN_CLEAN_MEAN_DB && cached.maxDb >= MIN_PEAK_DB) {
            candidates.set(outWav, { ...cached, ...provenance, bucket, textLen });
            continue;
          }
        } catch {
          // Regenerate missing or incomplete cache entries from the source.
        }

        const tempId = crypto.randomUUID();
        const rawTmpWav = path.join(refsDir, `tmp_raw_${tempId}.wav`);
        const normalizedTmpWav = path.join(refsDir, `tmp_norm_${tempId}.wav`);
        try {
          await execFilePromise(
            'ffmpeg',
            [
              '-y',
              '-ss',
              (startUs / 1_000_000).toFixed(6),
              '-i',
              inputPath,
              '-t',
              (durationUs / 1_000_000).toFixed(6),
              '-map',
              '0:a:0',
              '-vn',
              '-ar',
              '24000',
              '-ac',
              '1',
              '-c:a',
              'pcm_s16le',
              rawTmpWav
            ],
            { maxBuffer: 10 * 1024 * 1024 }
          );
          const { size } = fs.statSync(rawTmpWav);
          if (size < minWavBytes) continue;
          const durationSec = await this.readPcmWavDuration(rawTmpWav, size);
          if (durationSec === null || durationSec < (durationUs >= MIN_REF_US ? MIN_REF_US : MIN_SHORT_REF_US) / 1_000_000) continue;
          const vol = await this.probeAudioVolumeDb(rawTmpWav);
          if (!vol || vol.meanDb < MIN_CLEAN_MEAN_DB || vol.maxDb < MIN_PEAK_DB) continue;

          let readyWav = rawTmpWav;
          if (normalizeRefLufs) {
            try {
              await execFilePromise(
                'ffmpeg',
                [
                  '-y',
                  '-i',
                  rawTmpWav,
                  '-af',
                  REF_LOUDNESS_FILTER,
                  '-ar',
                  '24000',
                  '-ac',
                  '1',
                  '-c:a',
                  'pcm_s16le',
                  normalizedTmpWav
                ],
                { maxBuffer: 10 * 1024 * 1024 }
              );
              if (fs.statSync(normalizedTmpWav).size >= minWavBytes) readyWav = normalizedTmpWav;
            } catch {
              // The clean raw clip is still usable if normalization fails.
            }
          }
          fs.renameSync(readyWav, outWav);
          const metrics = { durationSec, ...vol };
          const candidate = { ...metrics, ...provenance, bucket, textLen };
          candidates.set(outWav, candidate);
          writeTextAtomically(metadataPath, JSON.stringify(candidate));
        } catch {
          continue;
        } finally {
          try { fs.rmSync(rawTmpWav, { force: true }); } catch {}
          try { fs.rmSync(normalizedTmpWav, { force: true }); } catch {}
        }
      }

      const embeddings: Array<{ id: string; embedding?: number[] }> = [];
      if (candidates.size >= 3 && options?.embedFile) {
        for (const id of candidates.keys()) {
          try {
            embeddings.push({ id, embedding: (await options.embedFile(id))?.embedding });
          } catch {
            // Keep candidates with unavailable embeddings.
            embeddings.push({ id });
          }
        }
      }
      const { keptIds, cosineById } = filterOutlierReferenceEmbeddings(embeddings);
      const ranked = [...candidates].flatMap(([refPath, { textLen, ...metrics }]): SpeakerReferenceEntry[] => {
        if (embeddings.length && !keptIds.has(refPath) && refPath !== overridePath) return [];
        const camCosine = cosineById.get(refPath);
        const qualityScore = scoreReferenceCandidate({ ...metrics, textLen, camCosineToCentroid: camCosine });
        return [{ path: refPath, ...metrics, qualityScore, ...(camCosine !== undefined ? { camCosine } : {}) }];
      }).sort((a, b) => b.qualityScore - a.qualityScore);
      const pinned = overridePath
        ? ranked.find((entry) => entry.path === overridePath) ?? await this.readPinnedReference(overridePath)
        : undefined;
      const speakerName = names.get(speakerKey);
      let golden = speakerName ? seriesRefs.get(speakerKey) : undefined;
      if (seriesId && speakerName && options?.allowSeriesPromotion !== false && !golden?.pinned) {
        const clean = ranked.find((entry) => entry.bucket === 'neutral' && entry.durationSec >= 2.5 &&
          entry.durationSec <= 6 && !!entry.sampleText && entry.meanDb >= -26 && entry.maxDb >= -14 &&
          (entry.camCosine === undefined || entry.camCosine >= 0.65));
        if (clean && clean.qualityScore > (golden?.qualityScore ?? -Infinity)) {
          golden = await this.autoPromoteSeriesRef(seriesId, projectId, speakerName, clean, options?.signal) ?? golden;
        }
      }
      const inherited = golden ? {
        ...await this.readPinnedReference(golden.path), bucket: golden.bucket, sampleText: golden.sampleText,
        qualityScore: golden.qualityScore ?? 5, inheritedFromSeries: true
      } : undefined;
      const preferred = golden?.pinned || golden?.bucket === 'neutral' ? inherited : undefined;
      const core = ranked.find((entry) => entry.bucket === 'neutral') ?? ranked[0];
      const otherBuckets = (['intense', 'soft'] as const).filter((bucket) => bucket !== core?.bucket)
        .flatMap((bucket) => ranked.find((entry) => entry.bucket === bucket) ?? [])
        .sort((a, b) => b.qualityScore - a.qualityScore);
      const selected = [...new Set([
        ...(pinned ? [pinned] : []), ...(preferred ? [preferred] : []), ...(core ? [core] : []),
        ...otherBuckets, ...ranked, ...(inherited ? [inherited] : [])
      ])].slice(0, maxRefsPerSpeaker);
      if (selected.length) bank.set(speakerKey, selected);
      if (pinned) overridden.add(speakerKey);
    }

    return { bank, overridden };
  }

  private async readPinnedReference(clipPath: string): Promise<SpeakerReferenceEntry> {
    let cached: Partial<CachedReferenceCandidate> = {};
    try {
      cached = JSON.parse(fs.readFileSync(`${clipPath}.json`, 'utf8')) ?? {};
    } catch {
      // Some clips have no metadata sidecar.
    }
    const { bucket = 'neutral', segmentId, sampleText, startSec, endSec } = cached;
    const durationSec = cached.durationSec ?? await this.getReferenceDuration(clipPath) ?? 0;
    const volume = cached.meanDb === undefined || cached.maxDb === undefined
      ? await this.probeAudioVolumeDb(clipPath) : undefined;
    const meanDb = cached.meanDb ?? volume?.meanDb;
    const maxDb = cached.maxDb ?? volume?.maxDb;
    return {
      path: clipPath, bucket, durationSec, meanDb: meanDb ?? -Infinity, maxDb: maxDb ?? -Infinity,
      qualityScore: scoreReferenceCandidate({ durationSec, bucket, meanDb, maxDb, textLen: cached.textLen ?? 0 }),
      segmentId, sampleText, startSec, endSec
    };
  }

  private async probeAudioVolumeDb(
    audioPath: string
  ): Promise<{ meanDb: number; maxDb: number } | null> {
    try {
      const { stderr } = await execFilePromise(
        'ffmpeg',
        ['-hide_banner', '-i', audioPath, '-af', 'volumedetect', '-f', 'null', '-'],
        { maxBuffer: 4 * 1024 * 1024 }
      );
      const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
      const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
      if (!meanMatch || !maxMatch) return null;
      const meanDb = Number(meanMatch[1]);
      const maxDb = Number(maxMatch[1]);
      if (!Number.isFinite(meanDb) || !Number.isFinite(maxDb)) return null;
      return { meanDb, maxDb };
    } catch {
      return null;
    }
  }
}
