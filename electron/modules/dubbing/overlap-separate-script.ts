export const OVERLAP_SEPARATE_PY = String.raw`import contextlib
import json
import os
import subprocess
import sys
import wave

SR = 16000


def decode_window(audio_path, start, end):
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", str(start), "-i", audio_path,
         "-t", str(end - start), "-map", "0:a:0", "-ac", "1", "-ar", str(SR),
         "-f", "f32le", "pipe:1"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True,
    )
    return np.frombuffer(proc.stdout, dtype="<f4")


def rms(samples):
    return float(np.sqrt(np.mean(np.square(samples, dtype=np.float64)))) if samples.size else 0.0


def measure_energies(stems, segments):
    result = []
    for index, seg in enumerate(segments):
        start, end = seg["samples"]
        start = max(0, min(start, stems.shape[1]))
        end = max(start, min(end, stems.shape[1]))
        exclusive = np.ones(end - start, dtype=bool)
        for other_index, other in enumerate(segments):
            if index == other_index:
                continue
            other_start, other_end = other["samples"]
            lo, hi = max(start, other_start), min(end, other_end)
            if hi > lo:
                exclusive[lo - start:hi - start] = False
        a, b = stems[:, start:end]
        result.append({
            "segmentId": seg["id"],
            "s1ExclusiveRms": rms(a[exclusive]), "s2ExclusiveRms": rms(b[exclusive]),
            "s1TotalRms": rms(a), "s2TotalRms": rms(b),
        })
    return result


def separate_window(model, audio_path, item):
    audio = decode_window(audio_path, item["windowStart"], item["windowEnd"])
    if not audio.size:
        raise ValueError("empty audio window")

    # ClearVoice's NumPy API accepts [batch, samples] and returns [speaker, batch, samples].
    output = np.asarray(model(audio[None, :], False), dtype=np.float32)
    if output.ndim != 3 or output.shape[:2] != (2, 1) or not output.shape[2] or not np.isfinite(output).all():
        raise ValueError("invalid MossFormer2 stems")
    stems = output[:, 0, :audio.size]
    pcm = np.rint(np.clip(stems, -1.0, 32767 / 32768) * 32768).astype("<i2")
    os.makedirs(item["directory"])
    for i in range(2):
        with wave.open(os.path.join(item["directory"], f"s{i + 1}.wav"), "wb") as wav:
            wav.setparams((1, 2, SR, 0, "NONE", "not compressed"))
            wav.writeframes(pcm[i].tobytes())

    with open(os.path.join(item["directory"], "meta.json"), "w", encoding="utf-8") as meta:
        json.dump({
            "windowStart": item["windowStart"],
            "segmentSignature": item["segmentSignature"],
            "energies": measure_energies(pcm.astype(np.float32) / 32768, item["segments"]),
        }, meta, allow_nan=False)


def main(req):
    global np
    try:
        from clearvoice import ClearVoice
        import numpy as np
    except ImportError:
        return {"available": False, "reason": "clearvoice_not_installed"}

    model = ClearVoice(task="speech_separation", model_names=["MossFormer2_SS_16K"])
    print("DUBAI_MOSS_READY", file=sys.stderr, flush=True)
    completed, failed = 0, 0
    for item in req["windows"]:
        try:
            separate_window(model, req["audioPath"], item)
            completed += 1
        except Exception as exc:
            print(f"MossFormer2 window failed: {exc}", file=sys.stderr)
            failed += 1
    return {"available": True, "completed": completed, "failed": failed}


if __name__ == "__main__":
    request = json.load(sys.stdin)
    with contextlib.redirect_stdout(sys.stderr):
        summary = main(request)
    print(json.dumps(summary))
`;
