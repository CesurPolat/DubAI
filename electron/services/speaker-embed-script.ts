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
    # Do not infer gender from raw F0 pitch (children and young male characters often have high pitch)
    return "uncertain"


def project_to_2d(emb_mat: np.ndarray, centroid_mat: np.ndarray):
    n = emb_mat.shape[0]
    m = centroid_mat.shape[0] if centroid_mat is not None and len(centroid_mat) > 0 else 0
    if n == 0:
        return np.zeros((0, 2), dtype=np.float32), np.zeros((m, 2), dtype=np.float32)
    if n == 1:
        return np.zeros((1, 2), dtype=np.float32), np.zeros((m, 2), dtype=np.float32)
    if n == 2:
        seg_2d = np.array([[-0.7, 0.0], [0.7, 0.0]], dtype=np.float32)
        if m == 0:
            return seg_2d, np.zeros((0, 2), dtype=np.float32)
        # Project centroids along the vector between the 2 points
        axis = emb_mat[1] - emb_mat[0]
        norm = float(np.linalg.norm(axis))
        if norm > 1e-8:
            axis = axis / norm
            mid = 0.5 * (emb_mat[0] + emb_mat[1])
            cx = ((centroid_mat - mid) @ axis)
            max_c = max(float(np.max(np.abs(cx))), 1e-6)
            cent_2d = np.stack([cx / max_c * 0.7, np.zeros(m, dtype=np.float32)], axis=1)
        else:
            cent_2d = np.zeros((m, 2), dtype=np.float32)
        return seg_2d, cent_2d

    mu = np.mean(emb_mat, axis=0, keepdims=True)
    centered = emb_mat - mu
    _, _, vt = np.linalg.svd(centered, full_matrices=False)
    basis = vt[:2].T  # (D, 2)
    seg_2d = centered @ basis
    cent_2d = (centroid_mat - mu) @ basis if m > 0 else np.zeros((0, 2), dtype=np.float32)

    all_pts = np.concatenate([seg_2d, cent_2d], axis=0) if m > 0 else seg_2d
    max_abs = float(np.max(np.abs(all_pts))) if all_pts.size > 0 else 1.0
    if max_abs < 1e-6:
        max_abs = 1.0
    return (seg_2d / max_abs).astype(np.float32), (cent_2d / max_abs).astype(np.float32)


def main() -> None:
    req = json.loads(sys.stdin.read())
    mode = req.get("mode", "cluster")
    model_path = req["modelPath"]

    ensure_model(model_path)

    import onnxruntime as ort

    # Suppress verbose ORT provider fallback warnings on stderr
    ort.set_default_logger_severity(3)
    sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name

    if mode == "embed_files":
        files = req.get("files", [])
        results = {}
        sr = 16000
        for item in files:
            fid = item.get("id", "")
            fpath = item.get("path", "")
            if not fid or not fpath or not os.path.exists(fpath):
                continue
            try:
                w = decode_audio_16k(fpath)
                if len(w) < int(0.35 * sr):
                    continue
                abs_w = np.abs(w)
                peak = float(np.max(abs_w)) if len(abs_w) > 0 else 0.0
                if peak < 0.008:
                    continue
                active = np.where(abs_w > peak * 0.04)[0]
                if len(active) > int(0.35 * sr):
                    w = w[active[0]:active[-1] + 1]
                pitch_hz = estimate_pitch_hz(w, sr)
                fbank = compute_fbank_80(w, sr)
                feats = fbank[np.newaxis, :, :]
                emb = sess.run(None, {input_name: feats})[0][0].astype(np.float32)
                norm = float(np.linalg.norm(emb))
                if norm > 1e-8:
                    emb = emb / norm
                    results[fid] = {
                        "embedding": [round(float(x), 6) for x in emb],
                        "pitchHz": round(float(pitch_hz), 1),
                    }
            except Exception:
                continue
        sys.stdout.write(json.dumps({"embeddings": results}))
        return

    from sklearn.cluster import AgglomerativeClustering

    audio_path = req["audioPath"]
    saved_voiceprints = req.get("voiceprints", [])
    segments = req.get("segments", [])

    wav = decode_audio_16k(audio_path)
    sr = 16000
    decoded_clips = {audio_path: wav}

    seg_embs = []
    seg_valid_ids = []
    voiceprint_indices = set()
    seg_pitches = {}
    short_ids = set()

    for seg in segments:
        sid = seg["id"]
        source, start, end = wav, seg["start"], seg["end"]
        clip_path = seg.get("audioPath")
        if clip_path:
            if not os.path.exists(clip_path):
                continue
            if clip_path not in decoded_clips:
                try:
                    decoded_clips[clip_path] = decode_audio_16k(clip_path)
                except (OSError, RuntimeError):
                    decoded_clips[clip_path] = None
            clip = decoded_clips[clip_path]
            # A missing or undecodable stem must never fall back to the mixed recording.
            if clip is None or not clip.size:
                continue
            source = clip
            start = seg.get("audioStart", start)
            end = seg.get("audioEnd", end)
        s_idx = max(0, int(float(start) * sr))
        e_idx = min(len(source), int(float(end) * sr))
        chunk = source[s_idx:e_idx]
        if len(chunk) < int(1.6 * sr) or float(seg["end"]) - float(seg["start"]) < 1.6 - 1e-9:
            short_ids.add(sid)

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
            if len(chunk) >= int(1.2 * sr) and float(seg["end"]) - float(seg["start"]) >= 1.2 - 1e-9:
                voiceprint_indices.add(len(seg_embs))
            seg_embs.append(emb)
            seg_valid_ids.append(sid)

    seg_results = {}
    clusters_out = []

    if len(seg_embs) == 1:
        labels = np.array([0])
    elif len(seg_embs) > 1:
        emb_mat = np.stack(seg_embs, axis=0)
        dist_thresh = float(req.get("distanceThreshold", 0.50))
        clustering = AgglomerativeClustering(
            n_clusters=None,
            metric="cosine",
            linkage="average",
            distance_threshold=dist_thresh,
        )
        labels = clustering.fit_predict(emb_mat)

        # Absorb tiny noisy clusters (< major_min lines) into the closest major cluster
        # when cosine similarity >= absorb_sim, preventing dozens of micro-clusters from BGM/short clips.
        major_min = 4 if len(seg_embs) >= 40 else 3
        unique_lbls, counts = np.unique(labels, return_counts=True)
        major_lbls = [int(l) for l, c in zip(unique_lbls, counts) if c >= major_min]
        if len(major_lbls) >= 1 and len(major_lbls) < len(unique_lbls):
            major_centroids = {}
            for ml in major_lbls:
                idxs = np.where(labels == ml)[0]
                c = np.mean(emb_mat[idxs], axis=0)
                cn = float(np.linalg.norm(c))
                if cn > 1e-8:
                    major_centroids[ml] = c / cn
            absorb_sim = max(0.28, (1.0 - dist_thresh) - 0.16)
            for l, cnt in zip(unique_lbls, counts):
                l_int = int(l)
                if cnt >= major_min:
                    continue
                idxs = np.where(labels == l_int)[0]
                c = np.mean(emb_mat[idxs], axis=0)
                cn = float(np.linalg.norm(c))
                if cn <= 1e-8:
                    continue
                c = c / cn
                best_ml = None
                best_sim = -1.0
                second_best_sim = -math.inf
                for ml, mc in major_centroids.items():
                    sim = float(np.dot(c, mc))
                    if sim > best_sim:
                        second_best_sim = best_sim
                        best_sim = sim
                        best_ml = ml
                    else:
                        second_best_sim = max(second_best_sim, sim)
                req_sim = max(0.50, 1.0 - dist_thresh) if cnt == 1 else absorb_sim
                clear_match = cnt != 1 or best_sim - second_best_sim >= 0.08
                if best_ml is not None and best_sim >= req_sim and clear_match:
                    labels[idxs] = best_ml
    else:
        labels = np.array([], dtype=np.int32)

    if len(labels) > 0:
        by_label = {}
        for idx, lbl in enumerate(labels):
            by_label.setdefault(int(lbl), []).append(idx)

        # Sort clusters by frequency descending so SPK_1 is the lead speaker
        ordered_labels = sorted(by_label.keys(), key=lambda l: len(by_label[l]), reverse=True)
        label_to_spk = {}
        centroid_list = []
        cluster_meta = []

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

            voiceprint_members = [seg_embs[i] for i in member_indices if i in voiceprint_indices]
            voiceprint_centroid = []
            best_match = {}
            best_sim = -math.inf
            second_best_sim = -math.inf
            if voiceprint_members:
                vp_centroid = np.mean(voiceprint_members, axis=0)
                vp_centroid_norm = float(np.linalg.norm(vp_centroid))
                if vp_centroid_norm > 1e-8:
                    vp_centroid /= vp_centroid_norm
                    voiceprint_centroid = [round(float(x), 5) for x in vp_centroid]
                    for vp in saved_voiceprints:
                        vec = vp["embedding"]
                        if len(vec) != len(vp_centroid):
                            continue
                        vp_arr = np.asarray(vec, dtype=np.float32)
                        vp_norm = float(np.linalg.norm(vp_arr))
                        if not math.isfinite(vp_norm) or vp_norm <= 1e-8:
                            continue
                        sim = float(np.dot(vp_centroid, vp_arr / vp_norm))
                        if sim > best_sim:
                            second_best_sim = best_sim
                            best_sim = sim
                            best_match = vp
                        else:
                            second_best_sim = max(second_best_sim, sim)

            if best_sim < 0.62 or best_sim - second_best_sim < 0.05:
                best_match = {}

            centroid_list.append(centroid)
            cluster_meta.append({
                "spk_id": spk_id,
                "member_indices": member_indices,
                "med_pitch": med_pitch,
                "g_hint": g_hint,
                "centroid": centroid,
                "voiceprint_centroid": voiceprint_centroid,
                "voiceprint_sample_count": len(voiceprint_members),
                "matched_speaker": best_match.get("name"),
                "matched_voice": best_match.get("voice"),
                "matched_gender": best_match.get("gender"),
                "best_sim": best_sim,
            })

        emb_mat_all = np.stack(seg_embs, axis=0)
        cent_mat_all = np.stack(centroid_list, axis=0) if centroid_list else np.zeros((0, emb_mat_all.shape[1]), dtype=np.float32)
        seg_2d, cent_2d = project_to_2d(emb_mat_all, cent_mat_all)

        # Pairwise cosine similarities (embeddings are L2-normalized)
        seg_sim_mat = emb_mat_all @ emb_mat_all.T
        cent_sim_mat = cent_mat_all @ cent_mat_all.T if len(centroid_list) > 0 else np.zeros((0, 0), dtype=np.float32)

        for c_idx, cm in enumerate(cluster_meta):
            spk_id = cm["spk_id"]
            member_indices = cm["member_indices"]
            med_pitch = cm["med_pitch"]
            g_hint = cm["g_hint"]
            centroid = cm["centroid"]
            matched_speaker = cm["matched_speaker"]
            matched_voice = cm["matched_voice"]
            matched_gender = cm["matched_gender"]
            best_sim = cm["best_sim"]

            similarities = {}
            for o_idx, o_cm in enumerate(cluster_meta):
                if o_idx != c_idx:
                    similarities[o_cm["spk_id"]] = round(float(cent_sim_mat[c_idx, o_idx]), 3)

            clusters_out.append({
                "clusterId": spk_id,
                "count": len(member_indices),
                "medianPitchHz": round(med_pitch, 1) if med_pitch > 0 else None,
                "genderHint": g_hint,
                "centroid": [round(float(x), 5) for x in centroid.tolist()],
                "voiceprintCentroid": cm["voiceprint_centroid"],
                "voiceprintSampleCount": cm["voiceprint_sample_count"],
                "x": round(float(cent_2d[c_idx, 0]), 4),
                "y": round(float(cent_2d[c_idx, 1]), 4),
                "similarities": similarities,
                "matchedSpeaker": matched_speaker,
                "matchedVoice": matched_voice,
                "matchedGender": matched_gender,
                "matchScore": round(best_sim, 3) if matched_speaker else None,
            })

            for i in member_indices:
                sid = seg_valid_ids[i]
                p = seg_pitches.get(sid, 0.0)
                c_sim = round(float(np.dot(seg_embs[i], centroid)), 3)

                # Top 4 nearest other segments by cosine similarity
                row = seg_sim_mat[i].copy()
                row[i] = -2.0
                k = min(4, len(seg_valid_ids) - 1)
                nearest = []
                if k > 0:
                    top_idx = np.argsort(row)[-k:][::-1]
                    for j in top_idx:
                        if row[j] > -1.5:
                            nearest.append({
                                "id": seg_valid_ids[int(j)],
                                "sim": round(float(row[int(j)]), 3),
                            })

                seg_results[sid] = {
                    "clusterId": spk_id,
                    "pitchHz": round(p, 1) if p > 0 else (round(med_pitch, 1) if med_pitch > 0 and sid not in short_ids else None),
                    "genderHint": g_hint if g_hint != "uncertain" else gender_from_pitch(p),
                    "matchedSpeaker": matched_speaker if i in voiceprint_indices else None,
                    "matchedVoice": matched_voice if i in voiceprint_indices else None,
                    "voiceprintEligible": i in voiceprint_indices,
                    "x": round(float(seg_2d[i, 0]), 4),
                    "y": round(float(seg_2d[i, 1]), 4),
                    "centroidSim": c_sim,
                    "nearest": nearest,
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
                "voiceprintEligible": False,
            }

    sys.stdout.write(json.dumps({"segments": seg_results, "clusters": clusters_out}))


if __name__ == "__main__":
    main()
`;
