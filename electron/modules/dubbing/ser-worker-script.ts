export const SER_WORKER_PY = String.raw`import json
import sys

protocol_stdout = sys.stdout
sys.stdout = sys.stderr

SUPPORTED_EMOTIONS = {
    "angry",
    "happy",
    "sad",
    "fearful",
    "surprised",
    "disgusted",
    "neutral",
}


def send(result):
    print(json.dumps(result), file=protocol_stdout, flush=True)


def normalize_label(raw_label):
    text = str(raw_label or "").strip().lower()
    if "/" in text:
        text = text.split("/")[-1].strip()
    aliases = {
        "anger": "angry",
        "fear": "fearful",
        "surprise": "surprised",
        "disgust": "disgusted",
        "happiness": "happy",
        "sadness": "sad",
    }
    text = aliases.get(text, text)
    return text if text in SUPPORTED_EMOTIONS else None


def analyze_clip(model, request):
    command = request.get("cmd")
    if command != "analyze_clip":
        raise ValueError("Unknown SER command")

    audio_path = request.get("audioPath") or ""
    if not audio_path:
        raise ValueError("Missing audioPath")

    res = model.generate(audio_path, granularity="utterance", extract_embedding=False)
    if not res or not isinstance(res, list) or not isinstance(res[0], dict):
        return {"ok": False, "error": "EMPTY_SER_OUTPUT"}

    entry = res[0]
    labels = entry.get("labels") or []
    scores = entry.get("scores") or []
    best_label = None
    best_score = -1.0

    for raw_label, raw_score in zip(labels, scores):
        norm = normalize_label(raw_label)
        if not norm:
            continue
        try:
            score = float(raw_score)
        except (TypeError, ValueError):
            continue
        if score > best_score:
            best_score = score
            best_label = norm

    if not best_label or best_score < 0.0:
        return {"ok": False, "error": "NO_SUPPORTED_SER_LABEL"}

    return {
        "ok": True,
        "label": best_label,
        "confidence": round(best_score, 4),
    }


def main():
    try:
        from funasr import AutoModel
    except ModuleNotFoundError as exc:
        error = "FUNASR_NOT_INSTALLED" if exc.name == "funasr" else str(exc)
        send({"ready": False, "error": error})
        return
    except Exception as exc:
        send({"ready": False, "error": str(exc)})
        return

    try:
        model = AutoModel(model="iic/emotion2vec_plus_base", disable_update=True)
    except TypeError:
        try:
            model = AutoModel(model="iic/emotion2vec_plus_base")
        except Exception as exc:
            send({"ready": False, "error": str(exc)})
            return
    except Exception as exc:
        send({"ready": False, "error": str(exc)})
        return

    send({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            if request.get("cmd") == "quit":
                break
            send(analyze_clip(model, request))
        except Exception as exc:
            send({"ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
`;
