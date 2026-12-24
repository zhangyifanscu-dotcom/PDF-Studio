#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Darwin ]] || { echo "需要 macOS 和 hdiutil" >&2; exit 1; }

python_bin="${PYTHON:-.venv/bin/python}"
version="$("$python_bin" -c 'from backend.config import APP_VERSION; print(APP_VERSION)')"
arch="$("$python_bin" -c 'import platform; print(platform.machine())')"
app="dist/PDF Studio.app"
dmg="dist/PDFStudio-${version}-macOS-${arch}.dmg"

"$python_bin" installer/generate_icon.py --icns --verify
"$python_bin" -m PyInstaller --clean --noconfirm --distpath dist --workpath build/pyinstaller installer/pdf_studio.spec

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
PDF_STUDIO_DATA_DIR="$tmp/data" "$python_bin" - "$app/Contents/MacOS/PDFStudio" "$version" <<'PY'
import json
import socket
import subprocess
import sys
import time
import urllib.request

with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]

def get(path):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as response:
        return json.load(response)

proc = subprocess.Popen([sys.argv[1], "--web", "--no-browser", "--port", str(port)])
try:
    deadline = time.monotonic() + 90
    while True:
        if proc.poll() is not None:
            raise SystemExit(f"PDF Studio exited: {proc.returncode}")
        try:
            health = get("/api/health")
            break
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)
    settings = get("/api/update/settings")
    if health["status"] != "ok" or health["version"] != sys.argv[2]:
        raise SystemExit("Frozen health check failed")
    if not settings["frozen"] or settings["current_version"] != sys.argv[2]:
        raise SystemExit("Frozen app version or settings mismatch")
    print("Frozen smoke test passed", sys.argv[2])
finally:
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
PY

mkdir "$tmp/image"
ditto "$app" "$tmp/image/PDF Studio.app"
ln -s /Applications "$tmp/image/Applications"
hdiutil create -ov -volname "PDF Studio" -srcfolder "$tmp/image" -format UDZO "$dmg"
hdiutil verify "$dmg"
