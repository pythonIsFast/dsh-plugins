#!/usr/bin/env python3
"""nimbus-minibrowser: a small but real WebKitGTK browser for the test harness.

It is deliberately boring so tests stay deterministic:

* the GTK window title mirrors ``document.title`` of the page,
* the WM_CLASS is ``nimbus-minibrowser`` (searchable with ``xdotool search --class``),
* ``READY <url>`` is printed (and flushed) once the first page load finished,
* ``--log-titles`` additionally prints ``TITLE <title>`` on every title change,
* local files, ``file://`` URLs and ``https://`` URLs are accepted.

No toolbar, no tabs and no menus: keyboard focus goes straight to the page, which
is what the harness and the product under test need.

Usage:
    python3 minibrowser.py <url-or-path> [--geometry 1000x700+40+40]
                           [--log-titles] [--exit-after SECONDS]
"""

from __future__ import annotations

import argparse
import os
import re
import signal
import sys
import time
from pathlib import Path

# WebKit needs these when there is no compositor and no hardware GL (Xephyr).
os.environ.setdefault("WEBKIT_DISABLE_COMPOSITING_MODE", "1")
os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
os.environ.setdefault("NO_AT_BRIDGE", "1")

import gi  # noqa: E402

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import Gdk, GLib, Gtk, WebKit2  # noqa: E402

WM_CLASS = "nimbus-minibrowser"
DEFAULT_TITLE = "nimbus-minibrowser"
GEOMETRY_RE = re.compile(r"^(\d+)x(\d+)(?:\+(-?\d+)\+(-?\d+))?$")


def resolve_url(raw: str) -> str:
    """Turn an argv argument into something WebKit can load."""
    if raw.startswith(("http://", "https://", "file://", "about:", "data:")):
        return raw
    path = Path(os.path.abspath(os.path.expanduser(raw)))
    if not path.exists():
        sys.stderr.write(f"minibrowser: no such file: {path}\n")
        raise SystemExit(2)
    return path.as_uri()


def parse_geometry(raw: str | None) -> tuple[int, int, int, int]:
    if not raw:
        return 1000, 700, 40, 40
    match = GEOMETRY_RE.match(raw)
    if not match:
        sys.stderr.write(f"minibrowser: bad --geometry {raw!r}\n")
        raise SystemExit(2)
    width, height = int(match.group(1)), int(match.group(2))
    x = int(match.group(3)) if match.group(3) is not None else 40
    y = int(match.group(4)) if match.group(4) is not None else 40
    return width, height, x, y


class MiniBrowser:
    def __init__(self, url: str, geometry: str | None, log_titles: bool, exit_after: float) -> None:
        self.url = url
        self.log_titles = log_titles
        self.first_ready = False
        self.started = time.monotonic()
        width, height, x, y = parse_geometry(geometry)

        # Give every window of this process the same, unique WM class.
        GLib.set_prgname(WM_CLASS)
        Gdk.set_program_class(WM_CLASS)

        self.win = Gtk.Window(title=DEFAULT_TITLE)
        self.win.set_wmclass(WM_CLASS, WM_CLASS)
        self.win.set_default_size(width, height)
        self.win.move(x, y)
        self.win.connect("destroy", Gtk.main_quit)

        self.webview = WebKit2.WebView()
        settings = self.webview.get_settings()
        if settings is not None:
            settings.set_property("enable-developer-extras", False)
            settings.set_property("enable-page-cache", False)
        self.webview.connect("load-changed", self._on_load_changed)
        self.webview.connect("load-failed", self._on_load_failed)
        self.webview.connect("notify::title", self._on_title_changed)

        self.win.add(self.webview)
        self.win.show_all()
        self.webview.grab_focus()
        self.win.present()
        self.webview.load_uri(url)

        if exit_after and exit_after > 0:
            GLib.timeout_add(int(exit_after * 1000), self._quit)

    # -- WebKit callbacks -------------------------------------------------
    def _on_load_changed(self, webview, event) -> None:
        if event != WebKit2.LoadEvent.FINISHED:
            return
        self.webview.grab_focus()
        if not self.first_ready:
            self.first_ready = True
            loaded = webview.get_uri() or self.url
            print(f"READY {loaded}", flush=True)
            if self.log_titles:
                print(f"READY_MS {int((time.monotonic() - self.started) * 1000)}", flush=True)
        elif self.log_titles:
            print(f"LOADED {webview.get_uri() or self.url}", flush=True)

    def _on_load_failed(self, webview, event, uri, error) -> bool:
        message = error.message if error is not None else "unknown error"
        print(f"LOADFAILED {uri} {message}", flush=True)
        self.win.set_title(f"LOAD FAILED {uri}")
        return False

    def _on_title_changed(self, webview, _param) -> None:
        title = (webview.get_title() or "").strip() or DEFAULT_TITLE
        self.win.set_title(title)
        if self.log_titles:
            print(f"TITLE {title}", flush=True)

    def _quit(self):
        Gtk.main_quit()
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="minibrowser", description=__doc__.splitlines()[0])
    parser.add_argument("url", help="URL or local file to load")
    parser.add_argument("--geometry", default=None, metavar="WxH+X+Y",
                        help="window geometry, default 1000x700+40+40")
    parser.add_argument("--log-titles", action="store_true",
                        help="print TITLE lines on stdout for every title change")
    parser.add_argument("--exit-after", type=float, default=0.0, metavar="SECONDS",
                        help="quit automatically (safety net for manual runs)")
    args = parser.parse_args(argv)

    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        sys.stderr.write("minibrowser: no DISPLAY set\n")
        return 2

    url = resolve_url(args.url)

    try:
        Gtk.init([])
    except RuntimeError as exc:  # cannot open display
        sys.stderr.write(f"minibrowser: cannot init GTK: {exc}\n")
        return 2

    browser = MiniBrowser(url, args.geometry, args.log_titles, args.exit_after)

    for signum in (signal.SIGINT, signal.SIGTERM):
        GLib.unix_signal_add(GLib.PRIORITY_HIGH, signum, Gtk.main_quit)

    Gtk.main()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
