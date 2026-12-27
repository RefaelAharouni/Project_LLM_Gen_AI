"""Run two Decider-only development batches with isolated backend settings."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
PORT = "3107"


def run_batch(value, directory):
    thresholds = dict(skill_selection=0.6, tool_authorization=0.8, response_acceptance=value)
    config = directory / "thresholds.json"
    config.write_text(json.dumps(thresholds), encoding="utf-8")
    env = dict(os.environ, PORT=PORT, HOST="127.0.0.1", THRESHOLDS_PATH=str(config),
               TIMEOUT_MS=os.environ.get("TIMEOUT_MS", "15000"), DECIDER_PROVIDER="strands", LLM_PROVIDER="ollama",
               OLLAMA_MODEL=os.environ.get("OLLAMA_MODEL", "gemma3:12b"))
    with subprocess.Popen(["node", "--import", "tsx", "src/api/server.ts"],
                          cwd=ROOT / "backend", env=env, stdout=subprocess.PIPE,
                          text=True) as server:
        try:
            for line in server.stdout:
                if "Thresholds: {" in line:
                    if json.loads(line.split("Thresholds: ", 1)[1]) != thresholds:
                        raise RuntimeError("Unexpected thresholds")
                    break
            else:
                raise RuntimeError("Backend startup failed")
            threading.Thread(target = lambda: list(server.stdout), daemon = True).start()
            print("Verified thresholds", thresholds, flush=True)
            result = subprocess.run([
                sys.executable, "-u", "eval/run_experiments.py", "--dataset", "dev",
                "--modes", "decider", "--base-url", f"http://127.0.0.1:{PORT}",
                "--thresholds-file", str(config)
            ], cwd=ROOT)
            return result.returncode
        finally:
            if server.poll() is None:
                server.terminate()
                server.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        statuses = [run_batch(value, Path(tmp)) for value in (0.5, 0.9)]
    sys.exit(max(statuses))
