import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { SPEAKER_EMBED_PY } from '../../services/speaker-embed-script';

export interface VoiceEmbeddingSample {
  embedding: number[];
  pitchHz: number;
}

export interface VoiceAnchor {
  embedding: number[];
  pitchHz: number;
  samples: number;
  golden?: true;
}

export interface VoiceConsistencyVerdict {
  consistent: boolean;
  cosine: number;
  pitchJumpHz: number;
  reason?: 'low-cosine' | 'gender-pitch-jump';
}

export const VOICE_CONSISTENCY_MIN_COSINE = 0.43;
export const VOICE_CONSISTENCY_PITCH_GUARD_COSINE = 0.52;
export const VOICE_CONSISTENCY_PITCH_JUMP_HZ = 95;

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 1;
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

export function blendNormalizedEmbedding(
  anchor: VoiceAnchor,
  sample: VoiceEmbeddingSample,
  maxSamples = 5
): VoiceAnchor {
  if (anchor.samples >= maxSamples || anchor.embedding.length !== sample.embedding.length) {
    return anchor;
  }
  const total = anchor.samples + 1;
  const blended = anchor.embedding.map(
    (v, i) => (v * anchor.samples + sample.embedding[i]) / total
  );
  const norm = Math.sqrt(blended.reduce((s, x) => s + x * x, 0)) || 1;
  const pitchHz =
    anchor.pitchHz > 0 && sample.pitchHz > 0
      ? (anchor.pitchHz * anchor.samples + sample.pitchHz) / total
      : anchor.pitchHz || sample.pitchHz;
  return {
    embedding: blended.map((x) => x / norm),
    pitchHz,
    samples: total
  };
}

/**
 * Evaluates whether a newly synthesized TTS clip matches the speaker's established dub voice anchor.
 * Catches both timbre/age shifts (cosine < 0.43) and male<->female gender flips (cosine < 0.52 with >= 95 Hz jump).
 */
export function evaluateVoiceConsistency(
  anchor: VoiceAnchor | undefined,
  sample: VoiceEmbeddingSample | null | undefined
): VoiceConsistencyVerdict {
  if (!anchor || !sample || !sample.embedding.length) {
    return { consistent: true, cosine: 1, pitchJumpHz: 0 };
  }
  const cosine = cosineSimilarity(anchor.embedding, sample.embedding);
  const pitchJumpHz =
    anchor.pitchHz > 0 && sample.pitchHz > 0 ? Math.abs(sample.pitchHz - anchor.pitchHz) : 0;

  if (cosine < VOICE_CONSISTENCY_MIN_COSINE) {
    return { consistent: false, cosine, pitchJumpHz, reason: 'low-cosine' };
  }
  if (cosine < VOICE_CONSISTENCY_PITCH_GUARD_COSINE && pitchJumpHz >= VOICE_CONSISTENCY_PITCH_JUMP_HZ) {
    return { consistent: false, cosine, pitchJumpHz, reason: 'gender-pitch-jump' };
  }
  return { consistent: true, cosine, pitchJumpHz };
}

export class VoiceConsistencyTracker {
  private readonly anchors = new Map<string, VoiceAnchor>();
  private readonly goldenSeeds = new Map<string, Promise<void>>();

  // Parallel groups for the same identity must evaluate their first clips against the same reference.
  async seedAnchorFromGoldenRef(speakerKey: string, load: () => Promise<VoiceEmbeddingSample | null>): Promise<void> {
    if (this.anchors.has(speakerKey)) return;
    const pending = this.goldenSeeds.get(speakerKey);
    if (pending) return pending;
    const seed = Promise.resolve().then(load).catch(() => null).then((sample) => {
      if (!sample || this.anchors.has(speakerKey)) return;
      const norm = Math.hypot(...sample.embedding);
      if (!Number.isFinite(norm) || norm < 1e-8) return;
      this.anchors.set(speakerKey, {
        embedding: sample.embedding.map((value) => value / norm),
        pitchHz: Number.isFinite(sample.pitchHz) ? sample.pitchHz : 0,
        samples: 1, golden: true
      });
    });
    this.goldenSeeds.set(speakerKey, seed);
    return seed;
  }

  getAnchor(speakerKey: string): VoiceAnchor | undefined {
    return this.anchors.get(speakerKey);
  }

  evaluate(speakerKey: string, sample: VoiceEmbeddingSample | null | undefined): VoiceConsistencyVerdict {
    return evaluateVoiceConsistency(this.anchors.get(speakerKey), sample);
  }

  recordCleanSample(speakerKey: string, sample: VoiceEmbeddingSample | null | undefined): void {
    if (!sample || !sample.embedding.length) return;
    const prev = this.anchors.get(speakerKey);
    if (prev?.golden) return;
    if (!prev) {
      this.anchors.set(speakerKey, {
        embedding: [...sample.embedding],
        pitchHz: sample.pitchHz,
        samples: 1
      });
      return;
    }
    this.anchors.set(speakerKey, blendNormalizedEmbedding(prev, sample));
  }
}

const PERSISTENT_CAM_WORKER_PY = String.raw`import sys
import os
import json
import numpy as np

script_dir = os.path.dirname(os.path.abspath(__file__))
if script_dir not in sys.path:
    sys.path.insert(0, script_dir)

import speaker_embed as se
import onnxruntime as ort

def main():
    model_path = sys.argv[1]
    se.ensure_model(model_path)
    sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                break
            fpath = req.get("path", "")
            if not fpath or not os.path.exists(fpath):
                sys.stdout.write(json.dumps({"ok": False}) + "\n")
                sys.stdout.flush()
                continue
            wav = se.decode_audio_16k(fpath)
            if len(wav) < 3200:
                sys.stdout.write(json.dumps({"ok": False}) + "\n")
                sys.stdout.flush()
                continue
            fbank = se.compute_fbank_80(wav, 16000)
            out = sess.run(None, {input_name: fbank[np.newaxis, :, :]})[0]
            emb = out[0].astype(np.float32)
            norm = float(np.linalg.norm(emb))
            if norm > 1e-8:
                emb = emb / norm
            pitch = se.estimate_pitch_hz(wav, 16000)
            sys.stdout.write(json.dumps({
                "ok": True,
                "embedding": [round(float(x), 5) for x in emb.tolist()],
                "pitchHz": round(float(pitch), 1)
            }) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)[:180]}) + "\n")
            sys.stdout.flush()

if __name__ == "__main__":
    main()
`;

/**
 * Keeps a single local CAM++ ONNX Python process alive during a dubbing pass so each synthesized
 * clip can be embedded in ~30ms with zero API cost. Gracefully degrades to no-op if Python/ONNX is unavailable.
 */
export class PersistentCamVoiceWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private queue: Promise<void> = Promise.resolve();
  private disabled = false;

  constructor(private readonly modelsDir: string) {}

  private async ensureStarted(): Promise<boolean> {
    if (this.disabled) return false;
    if (this.child && !this.child.killed && this.child.exitCode === null) return true;

    const modelPath = path.join(this.modelsDir, 'voxceleb_CAM++.onnx');
    const baseScript = path.join(this.modelsDir, 'speaker_embed.py');
    const workerScript = path.join(this.modelsDir, 'speaker_embed_worker.py');
    try {
      fs.mkdirSync(this.modelsDir, { recursive: true });
      fs.writeFileSync(baseScript, SPEAKER_EMBED_PY, 'utf-8');
      fs.writeFileSync(workerScript, PERSISTENT_CAM_WORKER_PY, 'utf-8');
    } catch {
      this.disabled = true;
      return false;
    }

    for (const pyCmd of ['py', 'python']) {
      const ok = await this.trySpawn(pyCmd, workerScript, modelPath);
      if (ok) return true;
    }
    this.disabled = true;
    return false;
  }

  private trySpawn(pyCmd: string, workerScript: string, modelPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      try {
        const child = spawn(pyCmd, [workerScript, modelPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
        child.stdin.on('error', (error) => {
          console.warn('[Dubbing] Voice consistency worker stopped accepting input', error.message);
          if (!child.killed) child.kill();
        });
        const rl = readline.createInterface({ input: child.stdout });
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          done(false);
        }, 12_000);

        rl.once('line', (line) => {
          clearTimeout(timer);
          try {
            const msg = JSON.parse(line) as { ready?: boolean };
            if (msg.ready) {
              this.child = child;
              this.rl = rl;
              child.once('exit', () => {
                if (this.child === child) {
                  this.child = null;
                  this.rl = null;
                }
              });
              done(true);
              return;
            }
          } catch {
            // fall through
          }
          try { child.kill(); } catch { /* ignore */ }
          done(false);
        });

        child.once('error', () => {
          clearTimeout(timer);
          done(false);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          done(false);
        });
      } catch {
        done(false);
      }
    });
  }

  async embedFile(filePath: string): Promise<VoiceEmbeddingSample | null> {
    let result: VoiceEmbeddingSample | null = null;
    this.queue = this.queue.then(async () => {
      if (!(await this.ensureStarted()) || !this.child || !this.rl) return;
      result = await new Promise<VoiceEmbeddingSample | null>((resolve) => {
        const child = this.child;
        const rl = this.rl;
        if (!child || !rl || child.killed || child.exitCode !== null) {
          resolve(null);
          return;
        }
        const timer = setTimeout(() => resolve(null), 8_000);
        rl.once('line', (line) => {
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(line) as { ok?: boolean; embedding?: number[]; pitchHz?: number };
            if (parsed.ok && Array.isArray(parsed.embedding) && parsed.embedding.length > 0) {
              resolve({ embedding: parsed.embedding, pitchHz: parsed.pitchHz || 0 });
              return;
            }
          } catch {
            // ignore
          }
          resolve(null);
        });
        try {
          child.stdin.write(JSON.stringify({ path: filePath }) + '\n');
        } catch {
          clearTimeout(timer);
          resolve(null);
        }
      });
    });
    await this.queue;
    return result;
  }

  dispose(): void {
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    if (child && !child.killed) {
      try {
        child.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
        child.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        try { if (!child.killed) child.kill(); } catch { /* ignore */ }
      }, 500);
    }
  }
}
