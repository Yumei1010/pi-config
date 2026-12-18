"""Explicit model setup. No Pi configuration or user memory is read or written."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1] / "extensions" / "project-memory"
MANIFEST = json.loads((ROOT / "local-model.json").read_text("utf-8"))


def verified(path, spec):
    if not path.is_file() or path.stat().st_size != spec["size"]:
        return False
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest() == spec["sha256"]


def prepare_asset(directory, spec, verify_only):
    dest = directory / Path(spec["path"]).name
    if verified(dest, spec):
        return "verified"
    if verify_only:
        raise ValueError(f"{dest.name} missing or corrupt")
    url = (f"https://huggingface.co/{MANIFEST['model']}/resolve/"
           f"{MANIFEST['revision']}/{spec['path']}?download=true")
    directory.mkdir(parents=True, exist_ok=True)
    temp = tempfile.NamedTemporaryFile(dir=directory, prefix=".download-", delete=False)
    path = Path(temp.name)
    try:
        with temp, urlopen(url, timeout=90) as response:
            while chunk := response.read(1024 * 1024):
                if temp.tell() + len(chunk) > spec["size"]:
                    raise ValueError(f"{dest.name} larger than manifest")
                temp.write(chunk)
        if not verified(path, spec):
            raise ValueError(f"{dest.name} failed size or SHA-256 check")
        path.replace(dest)
        return "installed"
    finally:
        path.unlink(missing_ok=True)


def main():
    default = Path.home() / ".cache" / "pi-project-memory" / MANIFEST["revision"]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, default=default)
    parser.add_argument("--verify", action="store_true", help="check files and run an offline smoke test only")
    args = parser.parse_args()
    directory = args.model_dir.resolve()
    print(MANIFEST["model"], MANIFEST["revision"], directory, flush=True)
    for spec in MANIFEST["files"]:
        print(spec["path"], prepare_asset(directory, spec, args.verify), flush=True)
    test = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(ROOT / "lib" / "local_model.py"), str(directory)],
                          input=b'{"id":1,"texts":["test"]}\n', capture_output=True, timeout=30)
    if test.returncode or len(json.loads(test.stdout)["vectors"][0]) != MANIFEST["dimensions"]:
        raise RuntimeError("check numpy, onnxruntime and tokenizers in the selected Python environment")
    print("offline inference OK", sys.executable)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError) as error:
        raise SystemExit(str(error)) from None
    except (OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"{type(error).__name__}: check model directory and network or proxy settings") from None
