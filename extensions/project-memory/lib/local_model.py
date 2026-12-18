"""Offline CPU encoder. stdin and stdout carry one JSON object per line."""
import hashlib
import json
from pathlib import Path
import sys


def load_encoder(directory):
    manifest = json.loads((Path(__file__).resolve().parents[1] / "local-model.json").read_text("utf-8"))

    def asset(filename):
        spec = next(item for item in manifest["files"] if Path(item["path"]).name == filename)
        path = directory / filename
        if path.stat().st_size != spec["size"]:
            raise ValueError("size")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != spec["sha256"]:
            raise ValueError("digest")
        return data

    # Pass the verified bytes directly. No model scripts, plug-ins or remote downloads.
    tokenizer_data = asset("tokenizer.json")
    weights = asset("model_quantized.onnx")
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(weights, options, providers=["CPUExecutionProvider"])
    tokenizer = Tokenizer.from_str(tokenizer_data.decode("utf-8"))
    tokenizer.no_padding()
    tokenizer.enable_truncation(max_length=manifest["maxTokens"])

    def encode(text):
        # One sequence per inference keeps dynamic quantization independent of its neighbours.
        tokens = tokenizer.encode(text)
        inputs = {"input_ids": np.array([tokens.ids], dtype=np.int64),
                  "attention_mask": np.array([tokens.attention_mask], dtype=np.int64)}
        hidden = session.run(["last_hidden_state"], inputs)[0]
        return hidden[0].mean(axis=0, dtype=np.float64).tolist()

    return encode


def serve(directory):
    try:
        encode = load_encoder(directory)
    except (OSError, ValueError):
        print('{"error":"assets"}', flush=True)
        return 1
    except Exception:
        print('{"error":"runtime"}', flush=True)
        return 1

    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            texts = request["texts"]
            if not isinstance(texts, list) or not 0 < len(texts) <= 8:
                raise ValueError("batch")
            if any(not isinstance(text, str) or len(text) > 6000 for text in texts):
                raise ValueError("text")
            result = {"id": request["id"], "vectors": [encode(text) for text in texts]}
            print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)
        except Exception:
            # Never echo exceptions or private input to the caller's logs.
            print('{"error":"inference"}', flush=True)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(serve(Path(sys.argv[1])))
