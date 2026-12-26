#!/usr/bin/env python3
"""Capture the overlay's states as documentation screenshots.

Uses the real daemon on its own Xephyr display, triggers a slow instruction and
takes the shots while the overlay is actually in that state:

    docs/screenshots/01-listening.png   capsule + blob, nothing dimmed
    docs/screenshots/02-working.png     green step pills + black Stop dot
    docs/screenshots/03-done.png        narration bubble with the measured time

Usage: python3 test/capture_overlay.py [--display :110]
"""

from __future__ import annotations

import argparse
import json
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_tests as H  # noqa: E402

OUT = H.ROOT / "docs" / "screenshots"


def capture(session: H.Session, name: str) -> Path:
    OUT.mkdir(parents=True, exist_ok=True)
    for window in session.windows():
        if "nimbus" in (window["name"] + window["class"]).lower():
            session.run(["xdotool", "windowraise", window["id"]])
    time.sleep(0.15)
    path = OUT / name
    session.run(["import", "-window", "root", str(path)], timeout=20)
    print("captured", path)
    return path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--display", default=":112")
    parser.add_argument("--geometry", default="1280x800")
    parser.add_argument("--language", default="de")
    parser.add_argument("--online", action="store_true")
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--extra-daemon-arg", action="append", default=[])
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--scenario", default="capture")
    parser.add_argument("--label", default="capture")
    args = parser.parse_args()

    results = H.RESULTS / f"{time.strftime('%Y%m%d-%H%M%S')}-capture"
    results.mkdir(parents=True, exist_ok=True)
    session = H.Session(args.display, results, args)
    try:
        session.start()
        # A window with real content, so the overlay visibly floats over an app.
        session.launch_fixture_browser(H.FORM_PAGE.as_uri())
        time.sleep(1.0)
        session.send({"type": "hide"}, timeout=3, quiet=True)
        time.sleep(0.6)

        # 1) working: ten fields keep the plan running long enough to catch it.
        pairs = ", ".join(f"Feld{i}: Wert{i}" for i in range(1, 11))
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.settimeout(30)
        client.connect(session.socket_path)
        client.sendall(json.dumps(
            {"type": "run", "text": f"fülle das Formular aus: {pairs}"}).encode() + b"\n")
        time.sleep(0.22)
        capture(session, "02-working.png")
        buffer = b""
        while b'"type":"result"' not in buffer:
            chunk = client.recv(65536)
            if not chunk:
                break
            buffer += chunk
        client.close()

        # 2) done: the narration bubble carries the measured total.
        time.sleep(1.2)
        capture(session, "03-done.png")

        # 3) listening: capsule with placeholder, waveform and the blob.
        session.send({"type": "hide"}, timeout=3, quiet=True)
        time.sleep(0.8)
        session.run(["xdotool", "key", "--clearmodifiers", "alt+shift+space"])
        time.sleep(0.9)
        capture(session, "01-listening.png")
        session.send({"type": "hide"}, timeout=3, quiet=True)
    finally:
        session.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
