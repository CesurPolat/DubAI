export const STT_WORKER_PY = String.raw`import json
import sys

protocol_stdout = sys.stdout
sys.stdout = sys.stderr


def send(result):
    print(json.dumps(result), file=protocol_stdout, flush=True)


def transcribe(model, request):
    command = request.get("cmd")
    if command not in ("transcribe_file", "transcribe_clip"):
        raise ValueError("Unknown STT command")

    language = request.get("language")
    if language == "auto":
        language = None
    is_file = command == "transcribe_file"
    segments, info = model.transcribe(
        request["audioPath"],
        language=language,
        beam_size=5 if is_file else 1,
        vad_filter=is_file,
        word_timestamps=is_file,
        condition_on_previous_text=is_file,
    )
    response = {
        "ok": True,
        "language": info.language,
        "languageProbability": info.language_probability,
    }
    if is_file:
        response["segments"] = [
            {"start": segment.start, "end": segment.end, "text": segment.text.strip()}
            for segment in segments
        ]
    else:
        response["text"] = " ".join(segment.text.strip() for segment in segments).strip()
    return response


def main():
    try:
        from faster_whisper import WhisperModel
    except ModuleNotFoundError as exc:
        error = "FASTER_WHISPER_NOT_INSTALLED" if exc.name == "faster_whisper" else str(exc)
        send({"ready": False, "error": error})
        return
    except Exception as exc:
        send({"ready": False, "error": str(exc)})
        return

    try:
        import torch
        cuda = torch.cuda.is_available()
    except (ImportError, OSError, RuntimeError):
        cuda = False

    model_size = sys.argv[1]
    try:
        try:
            model = WhisperModel(model_size, device="cuda" if cuda else "cpu",
                                 compute_type="float16" if cuda else "int8")
        except RuntimeError:
            if not cuda:
                raise
            cuda = False
            model = WhisperModel(model_size, device="cpu", compute_type="int8")
    except Exception as exc:
        send({"ready": False, "error": str(exc)})
        return

    send({"ready": True})
    for line in sys.stdin:
        try:
            request = json.loads(line)
            if request.get("cmd") == "quit":
                break
            try:
                result = transcribe(model, request)
            except RuntimeError:
                # CTranslate2 can load CUDA libraries lazily on the first transcription.
                if not cuda:
                    raise
                cuda = False
                model = WhisperModel(model_size, device="cpu", compute_type="int8")
                result = transcribe(model, request)
            send(result)
        except Exception as exc:
            send({"ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
`;
