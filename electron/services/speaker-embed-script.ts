export const SPEAKER_EMBED_PY = String.raw`import sys
import os
import json
import math
import subprocess
import urllib.request
import numpy as np

MODEL_URL = "https://huggingface.co/Wespeaker/wespeaker-voxceleb-campplus/resolve/main/voxceleb_CAM++.onnx"


def ensure_model(model_path: str) -> None:
    if os.path.exists(model_path) and os.path.getsize(model_path) > 1_000_000:
        return
    os.makedirs(os.path.dirname(model_path), exist_ok=True)
    tmp_path = model_path + ".downloading"
    urllib.request.urlretrieve(MODEL_URL, tmp_path)
    os.replace(tmp_path, model_path)


def decode_audio_16k(audio_path: str) -> np.ndarray:
    cmd = [
        "ffmpeg",
        "-v", "error",
        "-i", audio_path,
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-f", "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0 and len(proc.stdout) == 0:
        raise RuntimeError(proc.stderr.decode("utf-8", errors="ignore")[-300:])
    return np.frombuffer(proc.stdout, dtype=np.float32)


def compute_fbank_80(wav: np.ndarray, sr: int = 16000) -> np.ndarray:
    import librosa

    if len(wav) < 400:
        wav = np.pad(wav, (0, 400 - len(wav)))

    # Pre-emphasis (Kaldi/WeSpeaker standard)
    emphasized = np.empty_like(wav)
    emphasized[0] = wav[0]
    emphasized[1:] = wav[1:] - 0.97 * wav[:-1]

    mel = librosa.feature.melspectrogram(
        y=emphasized,
        sr=sr,
        n_fft=512,
        win_length=400,
        hop_length=160,
        window="hamming",
        center=False,
        power=2.0,
        n_mels=80,
        fmin=20.0,
        fmax=7600.0,
        htk=True,
    )
    log_mel = np.log(np.maximum(mel, 1e-6)).T.astype(np.float32)  # (T, 80)
    # Utterance-level Cepstral Mean Normalization (CMN)
    log_mel -= np.mean(log_mel, axis=0, keepdims=True)
    return log_mel


def estimate_pitch_hz(wav: np.ndarray, sr: int = 16000) -> float:
    if len(wav) < 1600:
        return 0.0
    # Downsample by 2 -> 8kHz for fast autocorrelation F0
    w = wav[::2]
    sr2 = sr // 2
    frame_size = 400  # 50ms
    min_lag = 22      # ~363 Hz
    max_lag = 95      # ~84 Hz
    voiced = []
    for start in range(0, len(w) - frame_size + 1, frame_size):
        frame = w[start:start + frame_size]
        rms = float(np.sqrt(np.mean(frame * frame)))
        if rms < 0.015:
            continue
        frame = frame - np.mean(frame)
        corr = np.correlate(frame, frame, mode="full")[frame_size - 1:]
        if corr[0] <= 1e-9:
            continue
        norm_corr = corr[min_lag:max_lag + 1] / corr[0]
        best_idx = int(np.argmax(norm_corr))
        if norm_corr[best_idx] >= 0.52:
            voiced.append(sr2 / (min_lag + best_idx))
    if len(voiced) < 2:
        return 0.0
    return float(np.median(voiced))


def gender_from_pitch(pitch_hz: float) -> str:
    if pitch_hz >= 175.0:
        return "female"
    if 65.0 <= pitch_hz <= 145.0:
        return "male"
    return "uncertain"


def main() -> None:
    req = json.loads(sys.stdin.read())
    audio_path = req["audioPath"]
    model_path = req["modelPath"]
    voiceprints_path = req.get("voiceprintsPath", "")
    segments = req.get("segments", [])

    ensure_model(model_path)

    import onnxruntime as ort
    from sklearn.cluster import AgglomerativeClustering

    # Suppress verbose ORT provider fallback warnings on stderr
    ort.set_default_logger_severity(3)
    sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name

    wav = decode_audio_16k(audio_path)
    sr = 16000
    total_samples = len(wav)

    seg_embs = []
    seg_valid_ids = []
    seg_pitches = {}

    for seg in segments:
        sid = seg["id"]
        s_idx = max(0, int(float(seg["start"]) * sr))
        e_idx = min(total_samples, int(float(seg["end"]) * sr))
        chunk = wav[s_idx:e_idx]
        if len(chunk) < int(0.25 * sr):
            seg_pitches[sid] = 0.0
            continue

        # Trim very quiet edges slightly so silence doesn't dilute the embedding
        abs_c = np.abs(chunk)
        peak = float(np.max(abs_c)) if len(abs_c) > 0 else 0.0
        if peak < 0.008:
            seg_pitches[sid] = 0.0
            continue

        pitch_hz = estimate_pitch_hz(chunk, sr)
        seg_pitches[sid] = pitch_hz

        if len(chunk) < int(0.45 * sr):
            # Too short for reliable speaker embedding, keep pitch only
            continue

        # Cap single embedding slice to 12 seconds for speed
        if len(chunk) > 12 * sr:
            chunk = chunk[:12 * sr]

        feats = compute_fbank_80(chunk, sr)
        if feats.shape[0] < 20:
            continue

        inp = feats[np.newaxis, :, :]  # (1, T, 80)
        emb = sess.run(None, {input_name: inp})[0][0].astype(np.float32)
        norm = float(np.linalg.norm(emb))
        if norm > 1e-8:
            emb = emb / norm
            seg_embs.append(emb)
            seg_valid_ids.append(sid)

    seg_results = {}
    clusters_out = []

    if len(seg_embs) == 1:
        labels = np.array([0])
    elif len(seg_embs) > 1:
        emb_mat = np.stack(seg_embs, axis=0)
        clustering = AgglomerativeClustering(
            n_clusters=None,
            metric="cosine",
            linkage="average",
            distance_threshold=0.46,
        )
        labels = clustering.fit_predict(emb_mat)
    else:
        labels = np.array([], dtype=np.int32)

    # Load saved cross-episode voiceprints if present
    saved_voiceprints = []
    if voiceprints_path and os.path.exists(voiceprints_path):
        try:
            with open(voiceprints_path, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, list):
                    saved_voiceprints = data
        except Exception:
            saved_voiceprints = []

    if len(labels) > 0:
        by_label = {}
        for idx, lbl in enumerate(labels):
            by_label.setdefault(int(lbl), []).append(idx)

        # Sort clusters by frequency descending so SPK_1 is the lead speaker
        ordered_labels = sorted(by_label.keys(), key=lambda l: len(by_label[l]), reverse=True)
        label_to_spk = {}

        for rank, lbl in enumerate(ordered_labels, start=1):
            spk_id = f"SPK_{rank}"
            label_to_spk[lbl] = spk_id
            member_indices = by_label[lbl]
            member_embs = np.stack([seg_embs[i] for i in member_indices], axis=0)
            centroid = np.mean(member_embs, axis=0)
            c_norm = float(np.linalg.norm(centroid))
            if c_norm > 1e-8:
                centroid = centroid / c_norm

            member_pitches = [
                seg_pitches.get(seg_valid_ids[i], 0.0)
                for i in member_indices
                if seg_pitches.get(seg_valid_ids[i], 0.0) > 0.0
            ]
            med_pitch = float(np.median(member_pitches)) if member_pitches else 0.0
            g_hint = gender_from_pitch(med_pitch)

            # Match against saved cross-episode voiceprints (cosine similarity >= 0.62)
            matched_speaker = None
            matched_voice = None
            matched_gender = None
            best_sim = 0.0
            for vp in saved_voiceprints:
                vec = vp.get("embedding")
                if not isinstance(vec, list) or len(vec) != len(centroid):
                    continue
                vp_arr = np.asarray(vec, dtype=np.float32)
                vp_norm = float(np.linalg.norm(vp_arr))
                if vp_norm <= 1e-8:
                    continue
                sim = float(np.dot(centroid, vp_arr / vp_norm))
                if sim > best_sim:
                    best_sim = sim
                    if sim >= 0.62:
                        matched_speaker = vp.get("name")
                        matched_voice = vp.get("voice")
                        matched_gender = vp.get("gender")

            clusters_out.append({
                "clusterId": spk_id,
                "count": len(member_indices),
                "medianPitchHz": round(med_pitch, 1) if med_pitch > 0 else None,
                "genderHint": g_hint,
                "centroid": [round(float(x), 5) for x in centroid.tolist()],
                "matchedSpeaker": matched_speaker,
                "matchedVoice": matched_voice,
                "matchedGender": matched_gender,
                "matchScore": round(best_sim, 3) if matched_speaker else None,
            })

            for i in member_indices:
                sid = seg_valid_ids[i]
                p = seg_pitches.get(sid, 0.0)
                seg_results[sid] = {
                    "clusterId": spk_id,
                    "pitchHz": round(p, 1) if p > 0 else (round(med_pitch, 1) if med_pitch > 0 else None),
                    "genderHint": g_hint if g_hint != "uncertain" else gender_from_pitch(p),
                    "matchedSpeaker": matched_speaker,
                    "matchedVoice": matched_voice,
                }

    # Add pitch-only info for short segments that didn't get clustered
    for seg in segments:
        sid = seg["id"]
        if sid not in seg_results:
            p = seg_pitches.get(sid, 0.0)
            seg_results[sid] = {
                "clusterId": None,
                "pitchHz": round(p, 1) if p > 0 else None,
                "genderHint": gender_from_pitch(p),
                "matchedSpeaker": None,
                "matchedVoice": None,
            }

    sys.stdout.write(json.dumps({"segments": seg_results, "clusters": clusters_out}))


if __name__ == "__main__":
    main()
`;
