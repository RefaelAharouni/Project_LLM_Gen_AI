"""
Starts the whole app with one command: python start.py
It starts the backend, waits until it is ready, then opens the Streamlit app.
Ctrl+C stops both.
"""
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
HEALTH_URL = "http://localhost:3000/health"
START_TIMEOUT_S = 60


def backend_ready() -> bool:
    try:
        with urlopen(HEALTH_URL, timeout=2) as res:
            return res.status == 200
    except (URLError, OSError):
        return False


def prepare() -> None:
    """First launch only: creates .env and installs what is missing."""
    env = ROOT / ".env"
    if not env.exists():
        example = (ROOT / ".env.example").read_text(encoding="utf-8")
        env.write_text(f"{example.rstrip()}\n\nDECIDER_PROVIDER=mock\n", encoding="utf-8")
        print("Created .env with the fake LLM and the fake decider.")
    if not (BACKEND / "node_modules").exists():
        npm = shutil.which("npm")
        if npm is None:
            sys.exit("npm was not found. Install Node.js 20 or newer.")
        print("Installing the backend (first launch only)...")
        subprocess.run([npm, "install"], cwd=BACKEND, check=True)
    if subprocess.run([sys.executable, "-c", "import streamlit, requests"], capture_output=True).returncode != 0:
        print("Installing the frontend (first launch only)...")
        subprocess.run([sys.executable, "-m", "pip", "install", "-r", "requirements.txt"], cwd=FRONTEND, check=True)


def start_backend() -> subprocess.Popen:
    node = shutil.which("node")
    if node is None:
        sys.exit("Node.js was not found. Install version 20 or newer.")
    # We call node directly and not npm, so stopping this process really stops the server.
    backend = subprocess.Popen([node, "--import", "tsx", "src/api/server.ts"], cwd=BACKEND)
    deadline = time.monotonic() + START_TIMEOUT_S
    while not backend_ready():
        if backend.poll() is not None:
            sys.exit("The backend stopped while starting. Read the error above.")
        if time.monotonic() > deadline:
            backend.terminate()
            sys.exit(f"The backend is not ready after {START_TIMEOUT_S} s.")
        time.sleep(0.5)
    return backend


def main() -> None:
    prepare()
    backend = None
    if backend_ready():
        print("The backend is already running, we use it.")
    else:
        backend = start_backend()
    try:
        subprocess.run([sys.executable, "-m", "streamlit", "run", "app.py"], cwd=FRONTEND)
    except KeyboardInterrupt:
        pass
    finally:
        if backend is not None:
            backend.terminate()
            backend.wait(timeout=10)
        print("App stopped.")


if __name__ == "__main__":
    main()
