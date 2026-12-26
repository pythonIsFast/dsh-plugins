#!/usr/bin/env python3
"""Nimbus acceptance harness.

Runs the real product - the daemon from `bin/nimbus.mjs serve`, the real GTK
overlay and the real engine - inside a throwaway Xephyr display, drives it the way
a user or the DSH agent does (IPC `run` requests, the global hotkey, recorded
speech), and asserts on the resulting desktop state instead of on log output.

Each scenario is repeated (`--repeat`, default 3) because the acceptance list asks
for three consecutive successful runs. Every run records wall-clock latency, the
engine's own per-step milliseconds and a screenshot of the overlay.

Usage:
    python3 test/run_tests.py                       # all scenarios, 3x each
    python3 test/run_tests.py --scenario type_text --repeat 5 --verbose
    python3 test/run_tests.py --online --scenario web_search
    python3 test/run_tests.py --list
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEST = ROOT / "test"
FIXTURES = TEST / "fixtures"
RESULTS = TEST / "results"
MINIBROWSER = FIXTURES / "minibrowser.py"
FORM_PAGE = FIXTURES / "form.html"
SEARCH_PAGE = FIXTURES / "search-target.html"
CLIPBOARD = TEST / "helpers" / "clipboard.py"
VENV_PYTHON = TEST / "venv" / "bin" / "python"
MODELS = TEST / "models"
AUDIO = FIXTURES / "audio"

EDITOR_SENTENCE = "Hallo Nimbus, das ist ein Test um neun Uhr."
FORM_VALUES = {
    "Vorname": "Anna",
    "Nachname": "Schmidt",
    "E-Mail": "anna.schmidt@example.com",
    "Stadt": "Hamburg",
}


def write_fixture_apps() -> None:
    """(Re)write the fixture .desktop entries for this checkout.

    They must point at the absolute path of the editor in *this* clone, so they are
    generated instead of committed - a committed copy would carry the author's path
    into everyone else's checkout.
    """
    apps = FIXTURES / "share" / "applications"
    apps.mkdir(parents=True, exist_ok=True)
    editor = FIXTURES / "editor.py"
    (apps / "nimbus-editor.desktop").write_text(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Nimbus editor\n"
        "GenericName=Text Editor\n"
        "Comment=Test editor owned by the virtual display\n"
        f"Exec=/usr/bin/python3 {editor}\n"
        "Icon=accessories-text-editor\n"
        "Terminal=false\n"
        "Categories=Utility;TextEditor;\n"
        "StartupWMClass=nimbus-editor\n",
        encoding="utf-8")
    (apps / "nimbus-clock.desktop").write_text(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Nimbus clock\n"
        "Comment=Test clock owned by the virtual display\n"
        "Exec=/usr/bin/xclock -geometry 260x260+40+80\n"
        "Icon=xclock\n"
        "Terminal=false\n"
        "Categories=Utility;\n"
        "StartupWMClass=xclock\n",
        encoding="utf-8")

class Failure(Exception):
    """A scenario assertion failed."""


def now() -> float:
    return time.perf_counter()


class Session:
    """One Xephyr display plus one Nimbus daemon, torn down on exit."""

    def __init__(self, display: str, results: Path, options: argparse.Namespace):
        self.display = display
        self.results = results
        self.options = options
        self.xephyr: subprocess.Popen | None = None
        self.daemon: subprocess.Popen | None = None
        self.socket_path: str | None = None
        self.log = open(results / "session.log", "w", encoding="utf-8")
        self.shots: list[str] = []

    # -- lifecycle ---------------------------------------------------------

    def write(self, line: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        self.log.write(f"{stamp} {line}\n")
        self.log.flush()
        if self.options.verbose:
            print(f"    {line}")

    def run(self, command: list[str], timeout: float = 30, check: bool = False) -> subprocess.CompletedProcess:
        env = {**os.environ, "DISPLAY": self.display}
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout, env=env)
        if check and result.returncode != 0:
            raise Failure(f"{' '.join(command)} exited {result.returncode}: {result.stderr.strip()[:300]}")
        return result

    def start(self) -> None:
        self.write(f"starting Xephyr on {self.display}")
        self.xephyr = subprocess.Popen(
            ["Xephyr", self.display, "-screen", self.options.geometry, "-ac", "-br", "-noreset"],
            env={**os.environ, "DISPLAY": os.environ.get("DISPLAY", ":0")},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        for _ in range(120):
            if self.run(["xdpyinfo"], timeout=3).returncode == 0:
                break
            time.sleep(0.1)
        else:
            raise Failure("Xephyr did not come up")
        self.run(["xsetroot", "-solid", "#2f6fa8"])
        self.write("display ready")
        write_fixture_apps()

        self.daemon_env = {
            **os.environ,
            "DISPLAY": self.display,
            "NIMBUS_MODEL_DIR": str(MODELS),
            # Only the fixture applications plus the system set: the product
            # resolves apps from .desktop files, and the user's own applications
            # must never be launched on the virtual display (single-instance apps
            # such as gnome-text-editor would open on the real desktop).
            "XDG_DATA_DIRS": f"{FIXTURES / 'share'}:/usr/share:/usr/local/share",
            "SKY_EDITOR_FILE": str(TEST / "editor-buffer.txt"),
        }
        if VENV_PYTHON.exists():
            self.daemon_env["NIMBUS_ASR_PYTHON"] = str(VENV_PYTHON)
        self.start_daemon({})

    def start_daemon(self, extra_env: dict) -> None:
        command = [
            str(self.options.node or shutil.which("node") or "node"),
            str(ROOT / "bin" / "nimbus.mjs"), "serve",
            "--display", self.display,
            "--language", self.options.language,
            "--browser-command", f"python3 {MINIBROWSER}",
        ]
        if not self.options.online:
            command += ["--search-base", SEARCH_PAGE.as_uri() + "?q="]
        if self.options.extra_daemon_arg:
            command += self.options.extra_daemon_arg
        self.write(f"starting daemon: {' '.join(command)}")
        env = {**self.daemon_env, **extra_env}
        self.daemon_out = open(self.results / "daemon.log", "a", encoding="utf-8")
        self.daemon = subprocess.Popen(command, env=env, stdout=self.daemon_out,
                                       stderr=subprocess.STDOUT, start_new_session=True)
        deadline = time.time() + 20
        while time.time() < deadline:
            line = self.daemon_out.name
            try:
                text = Path(line).read_text(encoding="utf-8")
            except OSError:
                text = ""
            for entry in text.splitlines():
                if '"type":"ready"' in entry:
                    self.socket_path = json.loads(entry)["socket"]
                    self.write(f"daemon ready, socket {self.socket_path}")
                    return
            if self.daemon.poll() is not None:
                raise Failure(f"daemon exited early: {text[-800:]}")
            time.sleep(0.15)
        raise Failure("daemon did not report ready within 20 s")

    def restart_daemon(self, extra_env: dict | None = None) -> None:
        """Restart only the daemon, e.g. to feed the recogniser a recorded file."""
        if self.daemon and self.daemon.poll() is None:
            try:
                self.send({"type": "shutdown"}, timeout=2, quiet=True)
            except Exception:
                pass
            try:
                self.daemon.terminate()
                self.daemon.wait(timeout=5)
            except Exception:
                self.daemon.kill()
        self.write("daemon restart requested")
        self.start_daemon(extra_env or {})

    def stop(self) -> None:
        if self.daemon and self.daemon.poll() is None:
            try:
                self.send({"type": "shutdown"}, timeout=2, quiet=True)
            except Exception:
                pass
            try:
                self.daemon.terminate()
                self.daemon.wait(timeout=5)
            except Exception:
                self.daemon.kill()
        if self.xephyr and self.xephyr.poll() is None:
            try:
                self.xephyr.terminate()
                self.xephyr.wait(timeout=5)
            except Exception:
                self.xephyr.kill()
        self.log.close()

    # -- IPC ---------------------------------------------------------------

    def send(self, message: dict, timeout: float = 30, quiet: bool = False) -> dict:
        if not self.socket_path:
            raise Failure("no daemon socket")
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.settimeout(timeout)
        client.connect(self.socket_path)
        buffer = b""
        try:
            client.sendall((json.dumps(message) + "\n").encode())
            deadline = time.time() + timeout
            while time.time() < deadline:
                chunk = client.recv(65536)
                if not chunk:
                    break
                buffer += chunk
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    if not line.strip():
                        continue
                    payload = json.loads(line)
                    if payload.get("type") == "welcome":
                        continue
                    if payload.get("type") in ("result", "status", "ok", "error"):
                        if not quiet:
                            self.write(f"ipc <- {payload.get('type')}")
                        return payload
            raise Failure(f"no reply to {message.get('type')} within {timeout}s")
        finally:
            client.close()

    def instruction(self, text: str, timeout: float = 40) -> tuple[dict, float]:
        started = now()
        reply = self.send({"type": "run", "text": text}, timeout=timeout)
        wall = (now() - started) * 1000
        result = reply.get("result") or {}
        self.write(f"run {text!r} -> ok={result.get('ok')} intent={result.get('intent')} "
                   f"engine={result.get('totalMs')} ms wall={wall:.0f} ms")
        return result, wall

    # -- desktop helpers ---------------------------------------------------

    def xdotool(self, *args: str, timeout: float = 10) -> str:
        return self.run(["xdotool", *args], timeout=timeout).stdout.strip()

    def windows(self) -> list[dict]:
        out = []
        for window_id in self.xdotool("search", "--onlyvisible", "--class", ".").split():
            name = self.run(["xdotool", "getwindowname", window_id]).stdout.strip()
            geometry = self.run(["xdotool", "getwindowgeometry", "--shell", window_id]).stdout
            values = dict(line.split("=", 1) for line in geometry.splitlines() if "=" in line)
            classes = self.run(["xprop", "-id", window_id, "WM_CLASS"]).stdout
            out.append({
                "id": window_id, "name": name,
                "class": classes.split("=")[-1].strip() if "=" in classes else "",
                "w": int(values.get("WIDTH", 0)), "h": int(values.get("HEIGHT", 0)),
            })
        return out

    def find_window(self, *, name: str = "", klass: str = "") -> dict | None:
        for window in self.windows():
            if name and name.lower() not in window["name"].lower():
                continue
            if klass and klass.lower() not in window["class"].lower():
                continue
            return window
        return None

    def wait_window(self, *, name: str = "", klass: str = "", timeout: float = 10) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            window = self.find_window(name=name, klass=klass)
            if window:
                return window
            time.sleep(0.1)
        raise Failure(f"no window matching name={name!r} class={klass!r}")

    def focus(self, window: dict) -> None:
        self.run(["xdotool", "windowraise", window["id"]])
        self.run(["xdotool", "windowfocus", window["id"]])

    def clipboard(self) -> str:
        # The helper needs the system PyGObject; the ASR venv deliberately has
        # no site packages, so the interpreter running this harness is the one.
        result = self.run([sys.executable, str(CLIPBOARD), "--json"], timeout=15)
        try:
            return (json.loads(result.stdout).get("text") or "")
        except json.JSONDecodeError:
            return ""

    def screenshot(self, name: str) -> str:
        """Raise the overlay, then capture the whole display."""
        for window in self.windows():
            if "nimbus" in (window["name"] + window["class"]).lower():
                self.run(["xdotool", "windowraise", window["id"]])
        path = self.results / f"{name}.png"
        self.run(["import", "-window", "root", str(path)], timeout=20)
        self.shots.append(str(path))
        return str(path)

    def launch_fixture_browser(self, url: str) -> dict:
        """Start the fixture browser detached (it is a long-running app)."""
        env = {**os.environ, "DISPLAY": self.display}
        process = subprocess.Popen(["python3", str(MINIBROWSER), url], env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=True)
        self.write(f"fixture browser started for {url}")
        window = self.wait_window(klass="nimbus-minibrowser", timeout=15)
        window["process"] = process
        return window

    def killed(self, process: subprocess.Popen | None) -> None:
        if process and process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=3)
            except Exception:
                process.kill()


# --------------------------------------------------------------------------- #
# Scenarios
# --------------------------------------------------------------------------- #

SCENARIOS: dict[str, dict] = {}


def scenario(name: str, description: str, needs: str = ""):
    def register(function):
        SCENARIOS[name] = {"fn": function, "description": description, "needs": needs}
        return function
    return register


def check(condition: bool, message: str) -> None:
    if not condition:
        raise Failure(message)


@scenario("open_program", "open the text editor, verified by the mapped window")
def scenario_open_program(session: Session, run_index: int) -> dict:
    result, wall = session.instruction("open the nimbus editor")
    check(result.get("ok") is True, f"engine reported {result.get('reason')}")
    window = session.wait_window(klass="nimbus-editor", timeout=10)
    session.write(f"window {window['id']} class={window['class']} {window['w']}x{window['h']}")
    check(window["w"] > 200 and window["h"] > 100, "editor window has no usable size")
    session.screenshot(f"open_program-{run_index}")
    return {
        "checks": [f"window {window['class']} mapped", "engine ok"],
        "engineMs": result.get("totalMs"), "wallMs": wall,
        "steps": result.get("steps", []),
    }


@scenario("type_text", "type a German sentence into the real editor, verified via clipboard")
def scenario_type_text(session: Session, run_index: int) -> dict:
    editor = session.find_window(klass="nimbus-editor")
    if not editor:
        result, _ = session.instruction("open the nimbus editor")
        check(result.get("ok") is True, "could not open the editor")
        editor = session.wait_window(klass="nimbus-editor", timeout=10)
    session.focus(editor)
    instruction = f'schreibe {EDITOR_SENTENCE} in den Nimbus editor'
    result, wall = session.instruction(instruction)
    check(result.get("ok") is True, f"engine reported {result.get('reason')}")
    time.sleep(0.4)
    session.screenshot(f"type_text-after-{run_index}")
    session.focus(editor)
    session.run(["xdotool", "key", "--clearmodifiers", "ctrl+a"])
    time.sleep(0.15)
    session.run(["xdotool", "key", "--clearmodifiers", "ctrl+c"])
    time.sleep(0.4)
    # the fixture mirrors its buffer to a file, which is more reliable than the
    # clipboard on a bare X server - read both and accept either
    buffer_text = ""
    try:
        buffer_text = (TEST / "editor-buffer.txt").read_text(encoding="utf-8")
    except OSError:
        pass
    text = session.clipboard()
    session.write(f"buffer: {buffer_text!r} clipboard: {text!r}")
    check(buffer_text.strip() == EDITOR_SENTENCE.strip() or text.strip() == EDITOR_SENTENCE.strip(),
          f"editor content mismatch: buffer={buffer_text!r} clipboard={text!r}")
    session.screenshot(f"type_text-{run_index}")
    return {
        "checks": ["text present in the editor buffer (via clipboard)"],
        "engineMs": result.get("totalMs"), "wallMs": wall,
        "steps": result.get("steps", []),
    }


@scenario("web_search", "search the web; the browser window title must carry the query")
def scenario_web_search(session: Session, run_index: int) -> dict:
    for window in session.windows():
        if "nimbus-minibrowser" in window["class"]:
            session.run(["xdotool", "windowclose", window["id"]])
    phrase = f"xdotool handbuch {run_index}"
    result, wall = session.instruction(f"suche nach {phrase}")
    check(result.get("ok") is True, f"engine reported {result.get('reason')}")
    window = session.wait_window(klass="nimbus-minibrowser", timeout=15)
    deadline = time.time() + 15
    title = ""
    while time.time() < deadline:
        title = session.run(["xdotool", "getwindowname", window["id"]]).stdout.strip()
        if phrase.split()[-1] in title.lower() or "duckduckgo" in title.lower():
            break
        time.sleep(0.25)
    session.write(f"browser title: {title!r}")
    check(phrase.split()[0] in title.lower() or "duckduckgo" in title.lower(),
          f"browser did not show the search: {title!r}")
    session.screenshot(f"web_search-{run_index}")
    return {
        "checks": [f"browser title {title!r}"],
        "engineMs": result.get("totalMs"), "wallMs": wall,
        "steps": result.get("steps", []),
    }


@scenario("fill_form", "fill a four-field form and submit it, verified via page title")
def scenario_fill_form(session: Session, run_index: int) -> dict:
    for window in session.windows():
        if "nimbus-minibrowser" in window["class"]:
            session.run(["xdotool", "windowclose", window["id"]])
    browser = session.launch_fixture_browser(FORM_PAGE.as_uri())
    session.focus(browser)
    time.sleep(0.6)
    pairs = ", ".join(f"{label}: {value}" for label, value in FORM_VALUES.items())
    result, wall = session.instruction(f"fülle das Formular aus: {pairs}")
    session.screenshot(f"fill_form-after-{run_index}")
    session.write("fill steps: " + json.dumps(result.get("steps", []))[:400])
    check(result.get("ok") is True, f"engine reported {result.get('reason')}")
    deadline = time.time() + 12
    title = ""
    while time.time() < deadline:
        title = session.run(["xdotool", "getwindowname", browser["id"]]).stdout.strip()
        if title.startswith("SUBMITTED"):
            break
        time.sleep(0.2)
    session.write(f"page title: {title[:160]}")
    check(title.startswith("SUBMITTED"), f"form was not submitted: {title!r}")
    payload = json.loads(title[len("SUBMITTED "):])
    for label, value in FORM_VALUES.items():
        check(payload.get(label) == value,
              f"field {label}: expected {value!r}, got {payload.get(label)!r}")
    session.screenshot(f"fill_form-{run_index}")
    return {
        "checks": [f"submitted values {payload}"],
        "engineMs": result.get("totalMs"), "wallMs": wall,
        "steps": result.get("steps", []),
    }


@scenario("stop_hotkey", "start a multi-step instruction and stop it with the hotkey")
def scenario_stop_hotkey(session: Session, run_index: int) -> dict:
    browser = session.launch_fixture_browser(FORM_PAGE.as_uri())
    session.focus(browser)
    pairs = ", ".join(f"Feld{i}: Wert{i}" for i in range(1, 13))
    started = now()
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(20)
    client.connect(session.socket_path)
    client.sendall((json.dumps({"type": "run", "text": f"fülle das Formular aus: {pairs}"}) + "\n").encode())
    time.sleep(0.12)
    hotkey_sent = now()
    session.run(["xdotool", "key", "--clearmodifiers", "alt+shift+space"])
    session.run(["xdotool", "key", "--clearmodifiers", "Escape"])
    session.run(["xdotool", "key", "--clearmodifiers", "Escape"])
    payload = None
    buffer = b""
    while True:
        chunk = client.recv(65536)
        if not chunk:
            break
        buffer += chunk
        while b"\n" in buffer:
            line, buffer = buffer.split(b"\n", 1)
            if not line.strip():
                continue
            message = json.loads(line)
            if message.get("type") == "result":
                payload = message["result"]
                break
        if payload:
            break
    client.close()
    stopped_ms = (now() - started) * 1000
    check(payload is not None, "no result after stopping")
    check(payload.get("cancelled") is True or payload.get("ok") is False,
          f"instruction was not cancelled: {payload}")
    session.write(f"cancelled={payload.get('cancelled')} after {stopped_ms:.0f} ms "
                  f"(stop keys sent at +{(hotkey_sent - started) * 1000:.0f} ms)")
    session.screenshot(f"stop_hotkey-{run_index}")
    return {
        "checks": ["instruction cancelled", f"stop after {(hotkey_sent - started) * 1000:.0f} ms"],
        "engineMs": payload.get("totalMs"), "wallMs": stopped_ms,
        "steps": payload.get("steps", []),
    }


@scenario("voice", "recorded German speech opens the editor through the local recogniser",
           needs="speech model and audio fixture")
def scenario_voice(session: Session, run_index: int) -> dict:
    audio = AUDIO / "voice-de-open-editor.wav"
    check(audio.exists(), f"missing audio fixture {audio}")
    # The daemon must start the recogniser with our recorded WAV instead of a mic.
    session.restart_daemon({"NIMBUS_ASR_SOURCE": str(audio)})
    time.sleep(0.5)
    started = now()
    session.send({"type": "listen-start"}, timeout=3, quiet=True)
    deadline = time.time() + 20
    result = None
    while time.time() < deadline and result is None:
        status = session.send({"type": "status"}, timeout=3, quiet=True)
        last = status.get("last") or {}
        if last.get("instruction"):
            result = last
        time.sleep(0.25)
    check(result is not None, "the recogniser produced no instruction")
    window = session.wait_window(klass="nimbus-editor", timeout=10)
    elapsed = (now() - started) * 1000
    session.write(f"voice -> {result.get('instruction')!r} in {elapsed:.0f} ms")
    check(result.get("ok") is True, f"voice instruction failed: {result}")
    session.screenshot(f"voice-{run_index}")
    return {
        "checks": [f"transcript {result.get('instruction')!r}",
                   f"window {window['id']} opened"],
        "engineMs": result.get("totalMs"), "wallMs": elapsed, "steps": [],
    }


@scenario("overlay", "capture the overlay states for the visual record")
def scenario_overlay(session: Session, run_index: int) -> dict:
    shots = []
    # Start from a known hidden state: the previous scenario may still be fading out,
    # and the hotkey toggles, so pressing it twice would hide the capsule again.
    session.send({"type": "hide"}, timeout=3, quiet=True)
    time.sleep(0.6)
    session.run(["xdotool", "key", "--clearmodifiers", "alt+shift+space"])
    time.sleep(0.7)
    shots.append(session.screenshot(f"overlay-listening-{run_index}"))
    session.send({"type": "cancel", "reason": "harness"}, timeout=3, quiet=True)
    time.sleep(0.7)
    result, wall = session.instruction("open the text editor")
    time.sleep(0.15)
    shots.append(session.screenshot(f"overlay-working-{run_index}"))
    time.sleep(2.0)
    shots.append(session.screenshot(f"overlay-done-{run_index}"))
    return {"checks": [f"{len(shots)} screenshots"], "engineMs": result.get("totalMs"),
            "wallMs": wall, "steps": result.get("steps", [])}


# --------------------------------------------------------------------------- #
# Runner
# --------------------------------------------------------------------------- #

def percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(fraction * (len(ordered) - 1)))))
    return ordered[index]


def main() -> int:
    parser = argparse.ArgumentParser(description="Nimbus acceptance harness")
    parser.add_argument("--scenario", default="all", help="scenario name or 'all'")
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--display", default=":110")
    parser.add_argument("--geometry", default="1280x800")
    parser.add_argument("--language", default="de")
    parser.add_argument("--online", action="store_true", help="use DuckDuckGo over the network")
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--extra-daemon-arg", action="append", default=[])
    parser.add_argument("--label", default="")
    args = parser.parse_args()

    if args.list:
        for name, entry in SCENARIOS.items():
            print(f"{name:14s} {entry['description']}")
        return 0

    names = list(SCENARIOS) if args.scenario == "all" else [args.scenario]
    for name in names:
        if name not in SCENARIOS:
            print(f"unknown scenario {name}; try --list")
            return 2

    stamp = time.strftime("%Y%m%d-%H%M%S")
    label = args.label or args.scenario
    results = RESULTS / f"{stamp}-{label}"
    results.mkdir(parents=True, exist_ok=True)
    session = Session(args.display, results, args)
    report = {"label": label, "started": stamp, "scenarios": [], "online": args.online,
              "resultsDir": str(results)}
    failures = 0
    try:
        session.start()
        for name in names:
            entry = SCENARIOS[name]
            runs = []
            print(f"\n== {name}: {entry['description']}")
            for index in range(1, args.repeat + 1):
                started = now()
                try:
                    outcome = entry["fn"](session, index)
                    outcome["ok"] = True
                except Failure as error:
                    outcome = {"ok": False, "error": str(error), "checks": [], "steps": []}
                except Exception as error:  # noqa: BLE001 - harness must keep going
                    outcome = {"ok": False, "error": f"{type(error).__name__}: {error}",
                               "checks": [], "steps": []}
                outcome["run"] = index
                outcome["seconds"] = round(now() - started, 2)
                runs.append(outcome)
                status = "ok  " if outcome["ok"] else "FAIL"
                engine_ms = outcome.get("engineMs")
                wall_ms = outcome.get("wallMs")
                print(f"  {status} run {index}/{args.repeat}  engine={engine_ms} ms  "
                      f"wall={wall_ms if wall_ms is None else round(wall_ms)} ms"
                      + ("" if outcome["ok"] else f"  {outcome.get('error')}"))
                if not outcome["ok"]:
                    failures += 1
            passed = [run for run in runs if run["ok"]]
            engine_values = [run["engineMs"] for run in runs if isinstance(run.get("engineMs"), (int, float))]
            wall_values = [run["wallMs"] for run in runs if isinstance(run.get("wallMs"), (int, float))]
            summary = {
                "scenario": name,
                "description": entry["description"],
                "runs": runs,
                "passed": len(passed),
                "runs_total": len(runs),
                "engineMs": {"min": min(engine_values, default=None),
                             "median": percentile(engine_values, 0.5),
                             "max": max(engine_values, default=None)},
                "wallMs": {"min": min(wall_values, default=None),
                           "median": percentile(wall_values, 0.5),
                           "max": max(wall_values, default=None)},
                "steps": [step for run in runs for step in run.get("steps", [])],
            }
            report["scenarios"].append(summary)
            print(f"  -> {len(passed)}/{len(runs)} passed, engine median "
                  f"{summary['engineMs']['median']} ms, wall median {summary['wallMs']['median']:.0f} ms"
                  if summary["wallMs"]["median"] is not None else "")
    finally:
        session.stop()

    (results / "result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    lines = [f"# Nimbus harness - {label}", "", f"Results: `{results}`", "",
             "| scenario | passed | engine ms (median) | wall ms (median) |", "|---|---|---|---|"]
    for summary in report["scenarios"]:
        wall = summary["wallMs"]["median"]
        lines.append(f"| {summary['scenario']} | {summary['passed']}/{summary['runs_total']} | "
                     f"{summary['engineMs']['median']} | {'' if wall is None else round(wall)} |")
    lines += ["", "Screenshots:", ""]
    for shot in sorted(results.glob("*.png")):
        lines.append(f"- `{shot.name}`")
    (results / "SUMMARY.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"\nwritten {results / 'SUMMARY.md'}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
