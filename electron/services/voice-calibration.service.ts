import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ConfigService } from './config.service';
import { GptService, RateLimitError } from './gpt.service';
import { SPEAKER_EMBED_PY } from './speaker-embed-script';
import {
  CALIBRATION_EMOTION_PROMPTS,
  CalibrationEmotion,
  VoiceCatalogEntry,
  VoiceGender,
  VoiceProviderGroup,
  getCatalogForProvider,
  getVoiceEntry
} from './voice-catalog';

export interface CalibratedVoiceProfile {
  voiceId: string;
  provider: VoiceProviderGroup;
  gender: VoiceGender;
  centroid: number[];
  emotionEmbeddings: Partial<Record<CalibrationEmotion, number[]>>;
  pitchMin: number;
  pitchMax: number;
  pitchMedian: number;
  spread: number;
  updatedAt: number;
}

export interface VoiceCatalogStatus {
  providerGroup: VoiceProviderGroup;
  totalVoices: number;
  calibratedCount: number;
  calibratedVoiceIds: string[];
  voices: VoiceCatalogEntry[];
}

export interface ClusterMatchInput {
  clusterId: string;
  centroid: number[];
  pitchHz?: number;
  count: number;
  gender: VoiceGender;
}

export interface ClusterVoiceMatch {
  voice: string;
  score: number;
  calibrated: boolean;
}

export interface ClusterMatchResult {
  assignments: Record<string, ClusterVoiceMatch>;
  usedCalibration: boolean;
  calibratedCount: number;
  totalVoices: number;
  providerGroup: VoiceProviderGroup;
}

function dotCosine(a: number[], b: number[]): number {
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
}

function l2Normalize(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm <= 1e-8) return vec;
  return vec.map((v) => Math.round((v / norm) * 1e6) / 1e6);
}

/**
 * Exact Hungarian (Munkres) algorithm for maximizing a rectangular score matrix (rows <= cols).
 * Returns column index assigned to each row.
 */
function solveMaxWeightAssignment(scoreMatrix: number[][]): number[] {
  const n = scoreMatrix.length;
  if (n === 0) return [];
  const m = scoreMatrix[0].length;
  if (m === 0) return new Array(n).fill(-1);

  // Convert maximization to minimization over positive costs
  let maxVal = -Infinity;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      if (scoreMatrix[i][j] > maxVal) maxVal = scoreMatrix[i][j];
    }
  }
  const cost: number[][] = Array.from({ length: n + 1 }, (_, i) =>
    Array.from({ length: m + 1 }, (_, j) =>
      i === 0 || j === 0 ? 0 : maxVal - scoreMatrix[i - 1][j - 1]
    )
  );

  const u = new Array(n + 1).fill(0);
  const v = new Array(m + 1).fill(0);
  const p = new Array(m + 1).fill(0);
  const way = new Array(m + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(m + 1).fill(Infinity);
    const used = new Array(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    if (p[j] > 0 && p[j] <= n) {
      assignment[p[j] - 1] = j - 1;
    }
  }
  return assignment;
}

export class VoiceCalibrationService {
  private readonly pendingPreviews = new Map<string, Promise<string>>();

  constructor(
    private readonly gptService: GptService,
    private readonly getBaseWorkRoot: () => string,
    private readonly getSpeakerModelsDir: () => string
  ) {}

  getActiveProviderGroup(): VoiceProviderGroup {
    const ttsProvider = ConfigService.get('ttsProvider') || ConfigService.get('aiProvider') || 'openai';
    if (ttsProvider === 'openrouter') {
      const model = (ConfigService.get('openRouterTtsModel') || '').toLowerCase();
      if (model.includes('gemini')) {
        return 'gemini';
      }
    }
    return 'openai';
  }

  async previewVoice(voice: string): Promise<string> {
    const validVoice = typeof voice === 'string' && getVoiceEntry(voice);
    if (!validVoice) throw new Error('Unknown studio voice');

    const sample = CALIBRATION_EMOTION_PROMPTS.find(({ emotion }) => emotion === 'neutral')!;
    const signature = this.gptService.getActiveTtsSignature().cacheSalt;
    const key = createHash('sha256').update(JSON.stringify([signature, validVoice.id, sample])).digest('hex').slice(0, 24);
    const dir = path.join(this.getCalibrationDir(), 'previews');
    const clipPath = path.join(dir, key + '.mp3');
    if (fs.statSync(clipPath, { throwIfNoEntry: false })?.size) return clipPath;
    const pending = this.pendingPreviews.get(clipPath);
    if (pending) return pending;

    fs.mkdirSync(dir, { recursive: true });
    const tempPath = path.join(dir, randomUUID() + '.mp3');
    const preview = this.gptService.synthesizeSpeech(
      sample.text, validVoice.id, tempPath, AbortSignal.timeout(30_000), sample.instructions
    ).then(() => {
      fs.renameSync(tempPath, clipPath);
      return clipPath;
    }).finally(() => {
      this.pendingPreviews.delete(clipPath);
      fs.rmSync(tempPath, { force: true });
    });
    this.pendingPreviews.set(clipPath, preview);
    return preview;
  }

  private getCalibrationDir(): string {
    const dir = path.join(this.getBaseWorkRoot(), '_voice_calibration_cache');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getProfilesPath(providerGroup: VoiceProviderGroup): string {
    return path.join(this.getCalibrationDir(), `profiles_${providerGroup}_v1.json`);
  }

  private getSpeakerModelPath(): string {
    return path.join(this.getSpeakerModelsDir(), 'voxceleb_CAM++.onnx');
  }

  loadProfiles(providerGroup?: VoiceProviderGroup): Record<string, CalibratedVoiceProfile> {
    const group = providerGroup ?? this.getActiveProviderGroup();
    const filePath = this.getProfilesPath(group);
    try {
      if (!fs.existsSync(filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
        profiles?: Record<string, CalibratedVoiceProfile>;
      };
      return parsed?.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {};
    } catch {
      return {};
    }
  }

  private saveProfiles(
    providerGroup: VoiceProviderGroup,
    profiles: Record<string, CalibratedVoiceProfile>
  ): void {
    const filePath = this.getProfilesPath(providerGroup);
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, providerGroup, updatedAt: Date.now(), profiles }),
      'utf-8'
    );
  }

  getCatalogStatus(): VoiceCatalogStatus {
    const providerGroup = this.getActiveProviderGroup();
    const voices = getCatalogForProvider(providerGroup);
    const profiles = this.loadProfiles(providerGroup);
    const calibratedVoiceIds = voices
      .filter((v) => profiles[v.id]?.centroid?.length)
      .map((v) => v.id);

    return {
      providerGroup,
      totalVoices: voices.length,
      calibratedCount: calibratedVoiceIds.length,
      calibratedVoiceIds,
      voices
    };
  }

  private async runBatchEmbed(
    files: Array<{ id: string; path: string }>,
    signal?: AbortSignal
  ): Promise<Record<string, { embedding: number[]; pitchHz: number }>> {
    const scriptPath = path.join(this.getCalibrationDir(), 'speaker_embed_cal.py');
    fs.writeFileSync(scriptPath, SPEAKER_EMBED_PY, 'utf-8');

    const payload = JSON.stringify({
      mode: 'embed_files',
      modelPath: this.getSpeakerModelPath(),
      files
    });

    const runWithPython = (pyCmd: string) =>
      new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(pyCmd, [scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });

        const onAbort = () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            resolve({ ok: false, stdout: '', stderr: 'Kalibrasyon iptal edildi.' });
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf-8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf-8');
        });

        child.on('error', (err) => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ ok: false, stdout: '', stderr: err.message });
        });

        child.on('close', (code) => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ ok: code === 0 && stdout.trim().length > 0, stdout, stderr });
        });

        child.stdin.write(payload);
        child.stdin.end();
      });

    let res = await runWithPython('py');
    if (!res.ok) {
      if (signal?.aborted) throw new Error('Kalibrasyon iptal edildi.');
      res = await runWithPython('python');
    }
    if (!res.ok) {
      throw new Error(`CAM++ kalibrasyon hatası: ${res.stderr.slice(-300)}`);
    }
    try {
      const parsed = JSON.parse(res.stdout) as {
        embeddings?: Record<string, { embedding: number[]; pitchHz: number }>;
      };
      return parsed?.embeddings ?? {};
    } catch (err) {
      throw new Error(`CAM++ JSON çıktısı okunamadı: ${(err as Error).message}`);
    }
  }

  async calibrateActiveProvider(options?: {
    force?: boolean;
    signal?: AbortSignal;
    onProgress?: (message: string, percent: number) => void;
  }): Promise<VoiceCatalogStatus> {
    const providerGroup = this.getActiveProviderGroup();
    const voices = getCatalogForProvider(providerGroup);
    const existingProfiles = options?.force ? {} : this.loadProfiles(providerGroup);
    const samplesDir = path.join(this.getCalibrationDir(), providerGroup);
    fs.mkdirSync(samplesDir, { recursive: true });

    const { isFreeModel } = this.gptService.getActiveTtsSignature();
    const emotions = CALIBRATION_EMOTION_PROMPTS;
    const totalClips = voices.length * emotions.length;
    let completedClips = 0;

    const filesToEmbed: Array<{ id: string; path: string; voiceId: string; emotion: CalibrationEmotion }> = [];
    const voicesNeedingCalibration = voices.filter(
      (v) => options?.force || !existingProfiles[v.id]?.centroid?.length
    );

    if (voicesNeedingCalibration.length === 0) {
      options?.onProgress?.(
        `Tüm ${voices.length} ${providerGroup.toUpperCase()} sesi zaten 4 duygu ile kalibre edilmiş.`,
        100
      );
      return this.getCatalogStatus();
    }

    const totalToGenerate = voicesNeedingCalibration.length * emotions.length;
    options?.onProgress?.(
      `${voicesNeedingCalibration.length} ses × ${emotions.length} duygu durumu sentezleniyor...`,
      5
    );

    for (const voice of voicesNeedingCalibration) {
      for (const ep of emotions) {
        if (options?.signal?.aborted) {
          throw new Error('Ses kalibrasyonu iptal edildi.');
        }
        const clipPath = path.join(samplesDir, `${voice.id}_${ep.emotion}.mp3`);
        const clipId = `${voice.id}__${ep.emotion}`;

        const needsSynth =
          options?.force || !fs.existsSync(clipPath) || fs.statSync(clipPath).size < 1024;

        if (needsSynth) {
          let attempt = 0;
          while (attempt < 3) {
            attempt++;
            try {
              await this.gptService.synthesizeSpeech(
                ep.text,
                voice.id,
                clipPath,
                options?.signal,
                ep.instructions
              );
              break;
            } catch (err) {
              if (err instanceof RateLimitError && attempt < 3) {
                const waitMs = Math.min(err.retryAfterMs, 20_000);
                options?.onProgress?.(
                  `Hız sınırı bekleniyor (${Math.ceil(waitMs / 1000)}s)...`,
                  Math.round(5 + (completedClips / Math.max(1, totalToGenerate)) * 75)
                );
                await new Promise((r) => setTimeout(r, waitMs));
                continue;
              }
              if (attempt >= 3) {
                console.warn(`Calibration synth failed for ${clipId}:`, err);
              }
            }
          }
          if (isFreeModel) {
            await new Promise((r) => setTimeout(r, 900));
          }
        }

        if (fs.existsSync(clipPath) && fs.statSync(clipPath).size >= 1024) {
          filesToEmbed.push({ id: clipId, path: clipPath, voiceId: voice.id, emotion: ep.emotion });
        }

        completedClips++;
        const pct = Math.min(82, Math.round(5 + (completedClips / Math.max(1, totalToGenerate)) * 75));
        options?.onProgress?.(
          `Ses örneği hazırlandı: ${voice.id} (${ep.emotion}) [${completedClips}/${totalToGenerate}]`,
          pct
        );
      }
    }

    if (filesToEmbed.length === 0) {
      throw new Error(
        `Hiçbir kalibrasyon ses örneği üretilemedi (${totalClips} hedef). API anahtarınızı ve TTS modelinizi kontrol edin.`
      );
    }

    options?.onProgress?.(
      `${filesToEmbed.length} duygusal ses örneğinden CAM++ 512D vektörleri çıkarılıyor...`,
      86
    );

    const embedded = await this.runBatchEmbed(
      filesToEmbed.map((f) => ({ id: f.id, path: f.path })),
      options?.signal
    );

    const updatedProfiles: Record<string, CalibratedVoiceProfile> = { ...existingProfiles };

    for (const voice of voicesNeedingCalibration) {
      const emotionEmbeddings: Partial<Record<CalibrationEmotion, number[]>> = {};
      const vecs: number[][] = [];
      const pitches: number[] = [];

      for (const ep of emotions) {
        const clipId = `${voice.id}__${ep.emotion}`;
        const res = embedded[clipId];
        if (res?.embedding?.length) {
          emotionEmbeddings[ep.emotion] = res.embedding;
          vecs.push(res.embedding);
          if (res.pitchHz > 50 && res.pitchHz < 450) {
            pitches.push(res.pitchHz);
          }
        }
      }

      if (vecs.length === 0) continue;

      const dim = vecs[0].length;
      const sum = new Array<number>(dim).fill(0);
      for (const v of vecs) {
        for (let i = 0; i < dim; i++) sum[i] += v[i];
      }
      const centroid = l2Normalize(sum.map((s) => s / vecs.length));

      // Spread = mean cosine distance of emotional states from centroid
      const spread =
        vecs.reduce((acc, v) => acc + (1 - dotCosine(centroid, v)), 0) / vecs.length;

      const sortedPitches = [...pitches].sort((a, b) => a - b);
      const pitchMin = sortedPitches[0] ?? Math.max(70, voice.estimatedPitchHz - 25);
      const pitchMax =
        sortedPitches[sortedPitches.length - 1] ?? Math.min(350, voice.estimatedPitchHz + 35);
      const pitchMedian =
        sortedPitches.length > 0
          ? sortedPitches[Math.floor(sortedPitches.length / 2)]
          : voice.estimatedPitchHz;

      updatedProfiles[voice.id] = {
        voiceId: voice.id,
        provider: providerGroup,
        gender: voice.gender,
        centroid,
        emotionEmbeddings,
        pitchMin: Math.round(pitchMin * 10) / 10,
        pitchMax: Math.round(pitchMax * 10) / 10,
        pitchMedian: Math.round(pitchMedian * 10) / 10,
        spread: Math.round(spread * 1000) / 1000,
        updatedAt: Date.now()
      };
    }

    this.saveProfiles(providerGroup, updatedProfiles);
    const status = this.getCatalogStatus();
    options?.onProgress?.(
      `Kalibrasyon tamamlandı: ${status.calibratedCount}/${status.totalVoices} ses (4 duygu vektörü hazır).`,
      100
    );
    return status;
  }

  /**
   * Computes similarity between a speaker cluster and a catalog voice using:
   * - Multi-prototype 512D CAM++ similarity (0.60 centroid + 0.40 best emotional state match)
   * - Emotional pitch-envelope compatibility [pitchMin..pitchMax] so angry/high-pitch speech
   *   stays anchored inside the voice's natural dynamic range.
   */
  private scoreClusterToVoice(
    cluster: ClusterMatchInput,
    voice: VoiceCatalogEntry,
    profile?: CalibratedVoiceProfile
  ): { score: number; calibrated: boolean } {
    const cPitch = cluster.pitchHz && cluster.pitchHz > 50 ? cluster.pitchHz : 0;

    if (profile && profile.centroid?.length && cluster.centroid?.length) {
      const centroidSim = dotCosine(cluster.centroid, profile.centroid);
      const emotionVecs = Object.values(profile.emotionEmbeddings || {}).filter(
        (v): v is number[] => Array.isArray(v) && v.length === cluster.centroid.length
      );
      let bestEmotionSim = centroidSim;
      for (const ev of emotionVecs) {
        const s = dotCosine(cluster.centroid, ev);
        if (s > bestEmotionSim) bestEmotionSim = s;
      }

      // Multi-prototype vector score in [-1, 1], mostly [0, 1]
      const vecScore = 0.6 * centroidSim + 0.4 * bestEmotionSim;

      if (cPitch > 0) {
        const envMin = profile.pitchMin - 12;
        const envMax = profile.pitchMax + 12;
        let pitchScore: number;
        if (cPitch >= envMin && cPitch <= envMax) {
          const span = Math.max(30, profile.pitchMax - profile.pitchMin);
          pitchScore = 1.0 - 0.25 * Math.min(1, Math.abs(cPitch - profile.pitchMedian) / span);
        } else {
          const distOut = cPitch < envMin ? envMin - cPitch : cPitch - envMax;
          pitchScore = Math.exp(-distOut / 45);
        }
        return { score: 0.78 * vecScore + 0.22 * pitchScore, calibrated: true };
      }

      return { score: vecScore, calibrated: true };
    }

    // Uncalibrated fallback: use estimatedPitchHz closeness
    if (cPitch > 0) {
      const diff = Math.abs(cPitch - voice.estimatedPitchHz);
      return { score: Math.exp(-diff / 55), calibrated: false };
    }

    return { score: 0.5, calibrated: false };
  }

  /**
   * Globally optimal 1-to-1 voice assignment per gender using Hungarian algorithm.
   * Lead clusters (highest line count) get priority when cluster count exceeds voice catalog size.
   */
  matchClustersToVoices(
    clusters: ClusterMatchInput[],
    providerGroupOverride?: VoiceProviderGroup
  ): ClusterMatchResult {
    const providerGroup = providerGroupOverride ?? this.getActiveProviderGroup();
    const catalog = getCatalogForProvider(providerGroup);
    const profiles = this.loadProfiles(providerGroup);
    const calibratedCount = catalog.filter((v) => profiles[v.id]?.centroid?.length).length;
    const usedCalibration = calibratedCount > 0;

    const assignments: Record<string, ClusterVoiceMatch> = {};

    for (const gender of ['female', 'male'] as VoiceGender[]) {
      const genderClusters = clusters
        .filter((c) => c.gender === gender)
        .sort((a, b) => b.count - a.count);
      const genderVoices = catalog.filter((v) => v.gender === gender);
      if (genderClusters.length === 0 || genderVoices.length === 0) continue;

      const primaryCount = Math.min(genderClusters.length, genderVoices.length);
      const primaryClusters = genderClusters.slice(0, primaryCount);
      const overflowClusters = genderClusters.slice(primaryCount);

      // Build score matrix for primary clusters (rows <= cols)
      const scoreMatrix: number[][] = primaryClusters.map((cluster) =>
        genderVoices.map((voice) => this.scoreClusterToVoice(cluster, voice, profiles[voice.id]).score)
      );

      const assignedCols = solveMaxWeightAssignment(scoreMatrix);
      for (let i = 0; i < primaryClusters.length; i++) {
        const colIdx = assignedCols[i];
        const voice = genderVoices[colIdx >= 0 ? colIdx : i % genderVoices.length];
        const res = this.scoreClusterToVoice(primaryClusters[i], voice, profiles[voice.id]);
        assignments[primaryClusters[i].clusterId] = {
          voice: voice.id,
          score: Math.round(res.score * 1000) / 1000,
          calibrated: res.calibrated
        };
      }

      // Overflow minor clusters get their individually best-matching voice
      for (const cluster of overflowClusters) {
        let bestVoice = genderVoices[0];
        let bestRes = this.scoreClusterToVoice(cluster, bestVoice, profiles[bestVoice.id]);
        for (let j = 1; j < genderVoices.length; j++) {
          const candidate = this.scoreClusterToVoice(
            cluster,
            genderVoices[j],
            profiles[genderVoices[j].id]
          );
          if (candidate.score > bestRes.score) {
            bestRes = candidate;
            bestVoice = genderVoices[j];
          }
        }
        assignments[cluster.clusterId] = {
          voice: bestVoice.id,
          score: Math.round(bestRes.score * 1000) / 1000,
          calibrated: bestRes.calibrated
        };
      }
    }

    return {
      assignments,
      usedCalibration,
      calibratedCount,
      totalVoices: catalog.length,
      providerGroup
    };
  }
}
