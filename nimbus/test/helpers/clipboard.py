#!/usr/bin/env python3
"""Read an X11 selection and print its text to stdout.

Used by the harness to prove that text really arrived in an application: select
all, copy, then read the CLIPBOARD selection from a second process. Works without
a window manager because it talks to the X server directly through GTK/GDK.

Usage:
    python3 clipboard.py [--selection clipboard|primary] [--timeout SECONDS]
                         [--json] [--verbose]

Exit codes:
    0  text was received (possibly the empty string)
    3  no selection owner / timeout (nothing to read)
    4  no display / GTK could not start
"""

from __future__ import annotations

import argparse
import json
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402


def read_selection(selection_name: str, timeout: float) -> tuple[str | None, str]:
    """Return (text, reason). text is None when the selection could not be read."""
    selection = (Gdk.SELECTION_CLIPBOARD if selection_name == "clipboard"
                 else Gdk.SELECTION_PRIMARY)
    clipboard = Gtk.Clipboard.get(selection)

    state: dict[str, object] = {"text": None, "done": False}
    loop = GLib.MainLoop()
    timed_out = {"flag": False}

    def on_text(_clipboard, text, _data) -> None:
        state["text"] = text
        state["done"] = True
        loop.quit()

    def on_timeout() -> bool:
        timed_out["flag"] = True
        loop.quit()
        return GLib.SOURCE_REMOVE

    clipboard.request_text(on_text, None)
    if not state["done"]:
        timeout_ms = max(50, int(timeout * 1000))
        source = GLib.timeout_add(timeout_ms, on_timeout)
        loop.run()
        # The loop can also end through on_text; drop a stale timeout source.
        try:
            GLib.source_remove(source)
        except Exception:  # source already fired
            pass

    if not state["done"]:
        if timed_out["flag"]:
            return None, "timeout waiting for the selection owner"
        return None, "no owner for the selection"
    text = state["text"]
    if text is None:
        return None, "selection owner returned no text"
    return str(text), "ok"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="clipboard", description="Read an X11 selection")
    parser.add_argument("--selection", choices=("clipboard", "primary"), default="clipboard")
    parser.add_argument("--timeout", type=float, default=2.0, metavar="SECONDS")
    parser.add_argument("--json", action="store_true", help="print a JSON object")
    parser.add_argument("--verbose", action="store_true", help="log to stderr")
    args = parser.parse_args(argv)

    try:
        Gtk.init([])
    except RuntimeError as exc:
        sys.stderr.write(f"clipboard: cannot open display: {exc}\n")
        return 4

    text, reason = read_selection(args.selection, args.timeout)
    if args.verbose:
        sys.stderr.write(f"clipboard: selection={args.selection} reason={reason}\n")

    if args.json:
        print(json.dumps({"selection": args.selection, "text": text, "reason": reason}))
    elif text is not None:
        # No trailing newline: the clipboard content is printed verbatim.
        sys.stdout.write(text)
        sys.stdout.flush()

    if text is None:
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
