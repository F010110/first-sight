import json
import os
import sys
import time

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import av  # noqa: E402
import numpy as np  # noqa: E402
from faster_whisper import WhisperModel  # noqa: E402

MODEL_NAME = os.environ.get("FIRST_SIGHT_ASR_MODEL", "small").strip() or "small"
PREFERRED_DEVICE = os.environ.get("FIRST_SIGHT_ASR_DEVICE", "auto").strip().lower()
INITIAL_PROMPT = (
    "以下是简体中文普通话语音指令：你好，First-Sight，周围有什么，前面是什么，"
    "帮我看看左边，读一下上面的文字，持续关注水杯，停止关注。"
)


def decode_audio_16k(path: str) -> np.ndarray:
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
    chunks = []
    with av.open(path) as container:
        for frame in container.decode(audio=0):
            for resampled in resampler.resample(frame):
                chunks.append(resampled.to_ndarray().reshape(-1))
        for resampled in resampler.resample(None):
            chunks.append(resampled.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros((0,), dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32, copy=False)


def load_model():
    candidates = []
    if PREFERRED_DEVICE == "cuda":
        candidates.append(("cuda", "float16"))
    elif PREFERRED_DEVICE == "cpu":
        candidates.append(("cpu", "int8"))
    else:
        candidates.append(("cpu", "int8"))

    last_err = None
    for device, compute_type in candidates:
        try:
            t0 = time.perf_counter()
            model = WhisperModel(
                MODEL_NAME,
                device=device,
                compute_type=compute_type,
                cpu_threads=max(4, min(8, os.cpu_count() or 4)),
            )
            load_ms = int((time.perf_counter() - t0) * 1000)
            return model, device, compute_type, load_ms
        except Exception as err:  # pragma: no cover
            last_err = err
            print(f"[asr-worker] failed on {device}/{compute_type}: {err}", file=sys.stderr, flush=True)
    raise RuntimeError(f"Failed to load Whisper model {MODEL_NAME}: {last_err}")


def main():
    model, device, compute_type, load_ms = load_model()
    print(
        json.dumps(
            {
                "ready": True,
                "model": MODEL_NAME,
                "device": device,
                "computeType": compute_type,
                "loadMs": load_ms,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = ""
        try:
            req = json.loads(line)
            req_id = str(req.get("id", ""))
            audio_path = str(req.get("path", "")).strip()
            if not audio_path or not os.path.isfile(audio_path):
                raise FileNotFoundError(f"Audio file not found: {audio_path}")

            t0 = time.perf_counter()
            audio = decode_audio_16k(audio_path)
            if audio.size < 1600:
                text = ""
            else:
                segments, _ = model.transcribe(
                    audio,
                    language="zh",
                    beam_size=1,
                    best_of=1,
                    vad_filter=True,
                    vad_parameters={"min_silence_duration_ms": 250},
                    condition_on_previous_text=False,
                    initial_prompt=INITIAL_PROMPT,
                )
                text = "".join(seg.text for seg in segments).strip()
            latency_ms = int((time.perf_counter() - t0) * 1000)
            print(
                json.dumps(
                    {"id": req_id, "ok": True, "text": text, "latencyMs": latency_ms},
                    ensure_ascii=False,
                ),
                flush=True,
            )
        except Exception as err:
            print(
                json.dumps(
                    {"id": req_id, "ok": False, "error": str(err)},
                    ensure_ascii=False,
                ),
                flush=True,
            )


if __name__ == "__main__":
    main()
