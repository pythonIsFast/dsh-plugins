#!/usr/bin/env python3
"""Nimbus overlay for Linux/X11.

Renders Nimbus's capsule chrome on top of an untouched desktop:

  * layer A - the input capsule: a light-cyan gradient pill at the top centre of
    the screen with near-black text, a black microphone glyph and, while the
    agent is working, the single hard-black element of the whole design, the
    round Stop button with its white rounded square.
  * layer B - the blob: a six-lobed cyan cloud with a pointer glyph inside that
    grows downwards out of the capsule's bottom edge (a gooey neck, not a fade)
    and pulses while listening.
  * layer C - the annotation layer: white narration bubbles, green numbered step
    pills, white drawings, and Nimbus's own black dot cursor.

Nothing is dimmed. Geometry is derived from the measured reference; see
`docs/ARCHITECTURE.md`
for how the process fits into the plugin.

The process never touches the desktop itself. It renders state pushed by the
engine over a newline-delimited JSON socket and reports user intent back:

    overlay -> engine  submit | cancel | listen-start | listen-stop | say-done
    engine -> overlay  state | plan | step | cursor | annotate | say | level

Usage: overlay.py --socket PATH [--demo STATE] [--opaque] [--no-grab]
"""

from __future__ import annotations

import argparse
import ctypes
import json
import math
import os
import queue
import socket
import subprocess
import sys
import threading
import time

import cairo
import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("Pango", "1.0")
gi.require_version("PangoCairo", "1.0")

from gi.repository import Gdk, GLib, Gtk, Pango, PangoCairo  # noqa: E402

# The daemon and the drivers identify the overlay by this class, never by title.
Gdk.set_program_class("nimbus-overlay")

# --------------------------------------------------------------------------- #
# Design tokens (measured once from a 3840x2160 capture, kept as constants)
# --------------------------------------------------------------------------- #

CAPSULE_LEFT = (0x70 / 255, 0xDA / 255, 0xFD / 255)   # #70DAFD
CAPSULE_RIGHT = (0x9E / 255, 0xE5 / 255, 0xFE / 255)  # #9EE5FE
CAPSULE_RIM = (0xB2 / 255, 0xFD / 255, 0xFE / 255)    # #B2FDFE
TEXT = (0x00 / 255, 0x10 / 255, 0x16 / 255)           # #001016
PLACEHOLDER = (0x00 / 255, 0x48 / 255, 0x6D / 255)    # #00486D
ICON = (0, 0, 0)
STOP_FILL = (0, 0, 0)
STOP_GLYPH = (1, 1, 1)
BUBBLE_FILL = (0xF4 / 255, 0xF3 / 255, 0xF5 / 255)    # #F4F3F5
STEP_FILL = (0x33 / 255, 0xC5 / 255, 0x57 / 255)      # #33C557
DRAW_WHITE = (1, 1, 1)
CURSOR_DOT = (0, 0, 0)
BLOB_RIM = (0x0A / 255, 0x8A / 255, 0xA3 / 255)       # #0A8AA3
BLOB_CORE = (0x15 / 255, 0x53 / 255, 0x9C / 255)      # #15539C
BLOB_GLYPH = (0x23 / 255, 0x2A / 255, 0x52 / 255)     # #232A52
BLOB_DORMANT_A = (0x8F / 255, 0xBB / 255, 0xE1 / 255)
BLOB_DORMANT_B = (0x9D / 255, 0xB1 / 255, 0xC8 / 255)
BRAND_GLOW = (0x37 / 255, 0xAA / 255, 0xFD / 255)     # #37AAFD

FONT_UI = "Inter"
FPS_MS = 15
EASE_OUT = lambda t: 1 - (1 - t) ** 3             # noqa: E731
EASE_IN_OUT = lambda t: 3 * t * t - 2 * t * t * t  # noqa: E731
EASE_IOS = lambda t: 1 - (1 - t) ** 3.2           # noqa: E731  ~cubic-bezier(.32,.72,0,1)

# States that describe an outcome, not activity: they never open the capsule.
TERMINAL_STATES = ("done", "error", "cancelled")


def lerp(a, b, t):
    return a + (b - a) * t


def clamp01(v):
    return 0.0 if v < 0 else (1.0 if v > 1 else v)


def rgba(color, alpha):
    return (color[0], color[1], color[2], alpha)


# --------------------------------------------------------------------------- #
# Geometry derived from the measured ratios
# --------------------------------------------------------------------------- #

class Metrics:
    """All sizes are ratios of the capsule height H, per the reference spec."""

    def __init__(self, screen_w: int, screen_h: int):
        self.sw, self.sh = screen_w, screen_h
        self.h = int(max(44, min(66, round(screen_h * 0.058))))
        self.r = self.h / 2
        self.top = int(round(screen_h * 0.061))
        self.pad_l = 0.41 * self.h
        self.pad_r = 0.17 * self.h
        self.mic_w = 0.31 * self.h
        self.mic_h = 0.40 * self.h
        self.stop_d = 0.67 * self.h
        self.font = 0.38 * self.h
        self.gap = 0.20 * self.h
        self.max_w = int(screen_w * 0.73)
        self.min_w = int(max(0.26 * screen_w, 240))
        self.blob_d = 1.55 * self.h
        self.step_h = 1.11 * self.h
        self.col_x = int(screen_w * 0.182)
        self.col_right = int(screen_w * 0.885)
        self.step_font = 1.15 * self.font


# --------------------------------------------------------------------------- #
# X11 key grabs (ctypes, no third-party dependency)
# --------------------------------------------------------------------------- #

libX11 = ctypes.CDLL("libX11.so.6")
libX11.XOpenDisplay.restype = ctypes.c_void_p
libX11.XOpenDisplay.argtypes = [ctypes.c_char_p]

X_KEY_PRESS = 2
SHIFT_MASK, LOCK_MASK, CONTROL_MASK, MOD1_MASK, MOD4_MASK = 1, 2, 4, 8, 64
IGNORED_MODS = (0, LOCK_MASK, 16, LOCK_MASK | 16)
MOD_ALIASES = {"super": MOD4_MASK, "win": MOD4_MASK, "meta": MOD4_MASK,
               "ctrl": CONTROL_MASK, "control": CONTROL_MASK,
               "alt": MOD1_MASK, "shift": SHIFT_MASK}


class XKeyEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int), ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int), ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong), ("root", ctypes.c_ulong),
        ("subwindow", ctypes.c_ulong), ("time", ctypes.c_ulong),
        ("x", ctypes.c_int), ("y", ctypes.c_int),
        ("x_root", ctypes.c_int), ("y_root", ctypes.c_int),
        ("state", ctypes.c_uint), ("keycode", ctypes.c_uint),
        ("same_screen", ctypes.c_int),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("type", ctypes.c_int), ("xkey", XKeyEvent),
                ("pad", ctypes.c_long * 24)]


class XErrorCounter:
    """Count X protocol errors, chaining to whatever handler was installed.

    A passive grab that another client already owns fails with BadAccess and is
    reported asynchronously, so without an error handler "the hotkey does
    nothing" is indistinguishable from "the hotkey was never pressed".
    """

    def __init__(self):
        self.count = 0
        handler_type = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)

        def _record(_display, _event):
            self.count += 1
            if self.previous is not None:
                return self.previous(_display, _event)
            return 0

        self._callback = handler_type(_record)
        libX11.XSetErrorHandler.restype = ctypes.c_void_p
        libX11.XSetErrorHandler.argtypes = [handler_type]
        previous = libX11.XSetErrorHandler(self._callback)
        self.previous = handler_type(previous) if previous else None


class Hotkeys:
    """Grab the toggle accelerator, plus Escape only while the overlay is open.

    Several accelerators are tried in order: GNOME and IBus own a lot of
    modifier+Space combinations (``<Shift><Super>space`` is "previous input
    source" on every stock GNOME), and a grab that loses that race is otherwise
    a silently dead hotkey.
    """

    FALLBACKS = ("Control+Alt+space", "Super+Shift+d")

    def __init__(self, toggle_accel: str):
        self.dpy = libX11.XOpenDisplay(None)
        if not self.dpy:
            raise RuntimeError("cannot open display for key grabs")
        libX11.XDefaultRootWindow.restype = ctypes.c_ulong
        libX11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        self.root = libX11.XDefaultRootWindow(self.dpy)
        libX11.XStringToKeysym.restype = ctypes.c_ulong
        libX11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        libX11.XKeysymToKeycode.restype = ctypes.c_ubyte
        libX11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        libX11.XGrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint,
                                    ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int]
        libX11.XUngrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint,
                                      ctypes.c_ulong]
        libX11.XPending.argtypes = [ctypes.c_void_p]
        libX11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
        libX11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        libX11.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]
        libX11.XSelectInput(self.dpy, self.root, 1)
        # Without this, holding a key produces a stream of KeyPress events and a
        # held Escape would read as "Escape twice".
        try:
            libX11.XkbSetDetectableAutoRepeat.argtypes = [
                ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
            supported = ctypes.c_int(0)
            libX11.XkbSetDetectableAutoRepeat(self.dpy, 1, ctypes.byref(supported))
            self.detectable_repeat = bool(supported.value)
        except AttributeError:
            self.detectable_repeat = False
        self.errors = XErrorCounter()
        self.escape = self._parse("Escape")
        self._escape_owned = False
        self.accel = None
        self.toggle = None
        self.fallback_from = None
        for candidate in (toggle_accel, *self.FALLBACKS):
            parsed = self._parse(candidate)
            if parsed is None:
                continue
            if self._grab(parsed):
                self.accel, self.toggle = candidate, parsed
                if candidate != toggle_accel:
                    self.fallback_from = toggle_accel
                break
        if self.toggle is None:
            print(f"nimbus-overlay: no global hotkey could be grabbed "
                  f"(tried {toggle_accel}, {', '.join(self.FALLBACKS)})", file=sys.stderr)

    def _parse(self, accel):
        parts = [p.strip() for p in accel.split("+") if p.strip()]
        if not parts:
            return None
        mods = 0
        for part in parts[:-1]:
            mods |= MOD_ALIASES.get(part.lower(), 0)
        keysym = libX11.XStringToKeysym(parts[-1].encode())
        return (libX11.XKeysymToKeycode(self.dpy, keysym), mods)

    def _grab(self, accel) -> bool:
        """Try one accelerator; True only when the server accepted every variant."""
        if not accel:
            return False
        keycode, mods = accel
        before = self.errors.count
        for ignored in IGNORED_MODS:
            libX11.XGrabKey(self.dpy, keycode, mods | ignored, self.root, 0, 1, 1)
        libX11.XSync(self.dpy, 0)
        if self.errors.count == before:
            return True
        # Roll back the partial grab so the next candidate starts clean.
        for ignored in IGNORED_MODS:
            libX11.XUngrabKey(self.dpy, keycode, mods | ignored, self.root)
        libX11.XSync(self.dpy, 0)
        return False

    def _ungrab(self, accel):
        if not accel:
            return
        keycode, mods = accel
        for ignored in IGNORED_MODS:
            libX11.XUngrabKey(self.dpy, keycode, mods | ignored, self.root)
        libX11.XSync(self.dpy, 0)

    def set_escape_enabled(self, enabled: bool):
        if enabled == self._escape_owned:
            return
        self._escape_owned = enabled
        self._grab(self.escape) if enabled else self._ungrab(self.escape)

    def poll(self):
        hits = []
        event = XEvent()
        while libX11.XPending(self.dpy):
            libX11.XNextEvent(self.dpy, ctypes.byref(event))
            if event.type != X_KEY_PRESS:
                continue
            keycode, state = event.xkey.keycode, event.xkey.state
            bare = state & ~(LOCK_MASK | 16)
            if self.toggle and keycode == self.toggle[0] and bare == self.toggle[1]:
                hits.append("toggle")
            elif self.escape and keycode == self.escape[0] and bare == 0:
                hits.append("escape")
        return hits

    def close(self):
        self._ungrab(self.toggle)
        self._ungrab(self.escape)


# --------------------------------------------------------------------------- #
# IPC
# --------------------------------------------------------------------------- #

class Ipc:
    """Line-delimited JSON over a UNIX socket with reconnect."""

    def __init__(self, path: str, extra=None):
        self.path = path
        self.extra = extra
        self.sock = None
        self.inbox: "queue.Queue[dict]" = queue.Queue()
        self._stop = False
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while not self._stop:
            try:
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                sock.settimeout(2.0)
                sock.connect(self.path)
                sock.settimeout(None)
                self.sock = sock
                hello = {"type": "hello", "pid": os.getpid(),
                         "display": os.environ.get("DISPLAY", ""),
                         "capabilities": {"compositor": HAS_COMPOSITOR},
                         "version": 1}
                if self.extra is not None:
                    hello.update(self.extra() or {})
                self._send_raw(hello)
                buf = b""
                while not self._stop:
                    chunk = sock.recv(65536)
                    if not chunk:
                        raise ConnectionError("engine closed")
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        if line.strip():
                            try:
                                self.inbox.put(json.loads(line))
                            except json.JSONDecodeError:
                                pass
            except (OSError, ConnectionError):
                self.sock = None
                time.sleep(0.35)

    def _send_raw(self, obj) -> bool:
        if not self.sock:
            return False
        try:
            self.sock.sendall((json.dumps(obj, ensure_ascii=False) + "\n").encode())
            return True
        except OSError:
            self.sock = None
            return False

    def send(self, obj):
        if not self._send_raw(obj):
            threading.Thread(target=self._send_raw, args=(obj,), daemon=True).start()

    def close(self):
        self._stop = True
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass


# --------------------------------------------------------------------------- #
# Drawing helpers
# --------------------------------------------------------------------------- #

def rounded_rect(cr, x, y, w, h, r):
    r = max(0.0, min(r, w / 2, h / 2))
    cr.new_sub_path()
    cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    cr.close_path()


def capsule_path(cr, x, y, w, h):
    rounded_rect(cr, x, y, w, h, h / 2)


def rounded_region(x, y, w, h, r) -> cairo.Region:
    """Pixel-accurate rounded rectangle as an X11 shape region (scanline spans)."""
    region = cairo.Region()
    x, y, w, h = int(x), int(y), int(w), int(h)
    r = int(min(r, w / 2, h / 2))
    if w <= 0 or h <= 0:
        return region
    if r <= 0:
        region.union(cairo.RectangleInt(x, y, w, h))
        return region
    spans = []
    for row in range(h):
        if row < r:
            dy = r - row - 0.5
            dx = r - math.sqrt(max(0.0, r * r - dy * dy))
        elif row >= h - r:
            dy = row - (h - r) + 0.5
            dx = r - math.sqrt(max(0.0, r * r - dy * dy))
        else:
            dx = 0.0
        left = int(round(dx))
        spans.append((left, w - 2 * left))
    row = 0
    while row < h:
        left, span = spans[row]
        end = row
        while end + 1 < h and spans[end + 1] == (left, span):
            end += 1
        region.union(cairo.RectangleInt(x + left, y + row, span, end - row + 1))
        row = end + 1
    return region


_WEIGHTS = {"normal": Pango.Weight.NORMAL, "medium": Pango.Weight.MEDIUM,
            "semibold": Pango.Weight.SEMIBOLD, "bold": Pango.Weight.BOLD}


def draw_text(cr, text, x, y, size, color, weight="normal", width=None,
              align=Pango.Alignment.LEFT, ellipsize=False, lines=0) -> tuple:
    layout = PangoCairo.create_layout(cr)
    desc = Pango.FontDescription.from_string(FONT_UI)
    desc.set_absolute_size(size * Pango.SCALE)
    desc.set_weight(_WEIGHTS.get(weight, Pango.Weight.NORMAL))
    layout.set_font_description(desc)
    layout.set_text(text, -1)
    layout.set_alignment(align)
    if width:
        layout.set_width(int(width * Pango.SCALE))
    layout.set_ellipsize(Pango.EllipsizeMode.END)
    if lines:
        layout.set_height(-int(lines))
    cr.set_source_rgba(*color)
    cr.move_to(x, y)
    PangoCairo.show_layout(cr, layout)
    return layout.get_pixel_size()


def text_width(text, size, weight="normal") -> float:
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, 8, 8)
    cr = cairo.Context(surface)
    return draw_text(cr, text, 0, 0, size, (0, 0, 0, 0), weight=weight)[0]


def has_compositor() -> bool:
    """Whether the X server really blends ARGB windows.

    `_NET_WM_CM_S0` is the classic signal, but GNOME's Mutter does not always
    take that selection while it composites every window anyway. Mutter does
    advertise `_NET_WM_OPAQUE_REGION`, so that is the second signal. Verified
    empirically on this machine: a 50 % red RGBA window reads back #FF7F7F over
    a light desktop, i.e. alpha is composited.
    """
    try:
        selection = subprocess.run(["xprop", "-root", "_NET_WM_CM_S0"],
                                   capture_output=True, text=True, timeout=1.5)
        if "window id" in selection.stdout:
            return True
        supported = subprocess.run(["xprop", "-root", "_NET_SUPPORTED"],
                                   capture_output=True, text=True, timeout=1.5)
        markers = ("_NET_WM_OPAQUE_REGION", "_NET_WM_BYPASS_COMPOSITOR",
                   "_NET_WM_WINDOW_OPACITY")
        return sum(1 for marker in markers if marker in supported.stdout) >= 2
    except Exception:
        return False


HAS_COMPOSITOR = False


def unshape(win) -> None:
    """Give a window its full rectangle back after shaping it.

    `shape_combine_region(cairo.Region())` does *not* clear a shape: it sets an
    empty one, so the window becomes invisible and loses its input area. This
    was measured on a composited desktop with `xwininfo -shape`, which reported
    "Window shape extents: 0x0+0+0" for the capsule while the unshaped cloud
    window next to it stayed visible. Passing None is what unsets the shape;
    PyGObject maps that to a NULL region.
    """
    if win is None:
        return
    try:
        win.shape_combine_region(None, 0, 0)
        return
    except TypeError:
        pass
    # Older PyGObject builds reject None; a shape equal to the window is the
    # same thing, because the transparent corners come from the alpha channel.
    win.shape_combine_region(
        cairo.Region(cairo.RectangleInt(0, 0, win.get_width(), win.get_height())),
        0, 0)


def blob_region(cx, cy, r, depth=0.15, lobes=6) -> cairo.Region:
    """Shape region for the scalloped cloud.

    The silhouette is star-convex around its centre, so the union of the central
    disc and one disc per lobe covers every pixel the drawn path can reach. That
    matters because on a bare X server the shape region is also what is painted.
    """
    region = cairo.Region()
    region.union(rounded_region(cx - r * 0.74, cy - r * 0.74, r * 1.48, r * 1.48, r * 0.74))
    lobe_r = r * (0.42 + depth * 0.34)
    for index in range(lobes):
        angle = 2 * math.pi * index / lobes
        lx = cx + math.cos(angle) * r * 0.70
        ly = cy + math.sin(angle) * r * 0.70
        region.union(rounded_region(lx - lobe_r, ly - lobe_r, lobe_r * 2, lobe_r * 2, lobe_r))
    return region


def blob_path(cr, cx, cy, radius, lobes=6, depth=0.22, phase=0.0):
    """Six-lobed scalloped cloud: r(t) = R * (1 + depth * cos(lobes * t + phase))."""
    steps = 132
    for i in range(steps + 1):
        t = 2 * math.pi * i / steps
        rr = radius * (1.0 + depth * math.cos(lobes * t + phase))
        x, y = cx + rr * math.cos(t) * 1.05, cy + rr * math.sin(t)
        if i == 0:
            cr.move_to(x, y)
        else:
            cr.line_to(x, y)
    cr.close_path()


# --------------------------------------------------------------------------- #
# Overlay
# --------------------------------------------------------------------------- #

class Step:
    __slots__ = ("id", "label", "status", "ms", "born")

    def __init__(self, sid, label):
        self.id = sid
        self.label = label
        self.status = "pending"
        self.ms = None
        self.born = time.monotonic()


class Overlay:
    def __init__(self, socket_path=None, demo=None, force_opaque=False,
                 grab=True, hotkey="Alt+Shift+space", escape_double_ms=700,
                 step_pills=False, blob=True):
        global HAS_COMPOSITOR
        # Test hook: Xephyr has no compositor, so the blended code path (the one
        # a real GNOME desktop uses) can only be exercised by forcing it here.
        forced = os.environ.get("NIMBUS_FORCE_COMPOSITOR", "").strip().lower()
        HAS_COMPOSITOR = ((forced in ("1", "true", "yes")) or has_compositor()) \
            and not force_opaque
        self.demo = demo
        self.escape_double_ms = escape_double_ms
        # Nimbus's green step pills are optional artwork over the desktop; the
        # default keeps every message inside the capsule strip at the top.
        self.step_pills = step_pills
        # The cloud is artwork from the reference film; the default keeps the
        # strip clean (capsule + message card) because a floating shape behind the
        # capsule reads as a stray grey circle on a real desktop.
        self.blob_enabled = blob

        screen = Gdk.Screen.get_default()
        monitor = Gdk.Display.get_default().get_primary_monitor()
        geo = monitor.get_geometry()
        self.m = Metrics(geo.width, geo.height)
        self.sw, self.sh = geo.width, geo.height
        self.mon_ox, self.mon_oy = geo.x, geo.y

        self.state = "idle"       # idle|listening|thinking|acting|done|error|cancelled
        self.shown = False
        self.morph = 0.0          # 0..1 blob-out-of-capsule animation
        self.state_since = time.monotonic()
        self.state_age = 0.0
        self.steps = []
        self.say = ""
        self.say_until = 0.0
        self.transcript = ""
        self.mic_level = 0.0
        self.mic_level_smooth = 0.0
        self.pulse = 0.0
        self.spinner = 0.0
        self.mic_hover = False
        self.stop_hover = False
        self.cursor = {"x": self.sw / 2, "y": self.sh / 2, "sx": self.sw / 2,
                       "sy": self.sh / 2, "tx": self.sw / 2, "ty": self.sh / 2,
                       "t0": 0.0, "dur": 0.3, "kind": "move"}
        self.ripples = []
        self.annotations = []
        self._font_css()

        # ---- windows
        self.chrome = self._make_window(interactive=True)
        self.chrome_w = self.m.min_w
        self.chrome_h = self.m.h
        self.pill_w = self.m.min_w
        self.fixed = Gtk.Fixed()
        self.chrome.add(self.fixed)

        self.entry = Gtk.Entry()
        self.entry.set_has_frame(False)
        # The reference placeholder is a distinct dark petrol, not dimmed black;
        # GTK dims its own placeholder, so the canvas draws it instead.
        self.placeholder = "Control computer"
        self.entry.get_style_context().add_class("sky-entry")
        # The theme styles the inner "text" node of a GtkEntry, so the capsule's
        # near-black #001016 is set on that node through a provider owned by the
        # entry itself (a screen-wide provider loses against the theme here).
        entry_provider = Gtk.CssProvider()
        entry_provider.load_from_data(b"text { color: #001016; caret-color: #000000; }")
        self.entry.get_style_context().add_provider(
            entry_provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.entry.connect("activate", lambda *_: self.submit_text())
        self.entry.connect("key-press-event", self._on_entry_key)
        self.entry.connect("changed", lambda *_: self._layout(redraw=True))
        self.fixed.put(self.entry, self.m.pad_l, (self.m.h - self._entry_h()) / 2)

        self.chrome.add_events(Gdk.EventMask.BUTTON_PRESS_MASK
                               | Gdk.EventMask.POINTER_MOTION_MASK
                               | Gdk.EventMask.LEAVE_NOTIFY_MASK)
        self.chrome.connect("button-press-event", self._on_click)
        self.chrome.connect("motion-notify-event", self._on_motion)
        self.chrome.connect("leave-notify-event", lambda *_: self._set_hover(None))
        self.chrome.connect("draw", self._draw_chrome)
        self.chrome.connect("size-allocate", lambda *_: self._apply_shape())

        # The cloud lives in its own small always-on-top window above the capsule:
        # separate windows keep the capsule geometry simple and it can never end up
        # painted over the text rows.
        self.cloud_win = self._make_window(interactive=False)
        self.cloud_win.connect("draw", self._draw_cloud_window)

        self.layer = self._make_window(interactive=False)
        self.layer.set_size_request(self.sw, self.sh)
        self.layer.connect("draw", self._draw_layer)

        self.hotkeys = None
        if grab:
            try:
                self.hotkeys = Hotkeys(hotkey)
            except Exception as exc:
                print(f"nimbus-overlay: key grabs unavailable: {exc}", file=sys.stderr)

        self.ipc = Ipc(socket_path, extra=lambda: {
            "hotkey": self.hotkeys.accel if self.hotkeys else None,
            "hotkeyFallbackFrom": getattr(self.hotkeys, "fallback_from", None),
        }) if socket_path else None
        self.last_escape = 0.0
        self._last_raise = 0.0
        self.cursor_visible = False
        self.appear_at = 0.0        # entrance animation
        self.flash_at = 0.0         # short ring on a state change
        # Set on a local cancel; state broadcasts that were already in flight (a
        # "thinking" from listen-stop, for example) must not reopen the capsule.
        self.ignore_states_until = 0.0
        self.last_toggle_at = 0.0
        self.last_partial_at = 0.0
        self.last_escape_at = 0.0

        GLib.timeout_add(FPS_MS, self._tick)
        if self.demo:
            self._run_demo(self.demo)
            self._layout(redraw=True)

    # -- windows ----------------------------------------------------------- #

    def _entry_h(self):
        return max(18, int(self.m.h * 0.52))

    def _font_css(self, size=None):
        size = size or self.m.font
        css = f"""
        window {{ background-color: transparent; }}
        .sky-entry {{
          background: transparent; background-image: none; border: none;
          box-shadow: none; padding: 0; margin: 0;
          font-family: {FONT_UI}, 'DejaVu Sans', sans-serif;
          font-size: {int(round(size))}px;
          color: #001016;
          caret-color: #000000;
          min-height: {self._entry_h()}px;
        }}
        .sky-entry text {{ color: #001016; caret-color: #000000;
                           background: transparent; }}
        .sky-entry:focus {{ box-shadow: none; outline: none; }}
        """.encode()
        provider = Gtk.CssProvider()
        provider.load_from_data(css)
        Gtk.StyleContext.add_provider_for_screen(
            Gdk.Screen.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

    def _make_window(self, interactive: bool) -> Gtk.Window:
        win = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
        win.set_app_paintable(True)
        visual = Gdk.Screen.get_default().get_rgba_visual() if HAS_COMPOSITOR else None
        if visual is not None:
            win.set_visual(visual)
        win.set_decorated(False)
        win.set_resizable(False)
        win.set_skip_taskbar_hint(True)
        win.set_skip_pager_hint(True)
        win.set_keep_above(True)
        win.set_type_hint(Gdk.WindowTypeHint.UTILITY if interactive
                          else Gdk.WindowTypeHint.NOTIFICATION)
        win.set_accept_focus(interactive)
        win.set_focus_on_map(interactive)
        win.set_can_focus(interactive)
        win.stick()
        win.set_title("Nimbus" if interactive else "Nimbus overlay")
        win.realize()
        gdk_win = win.get_window()
        if gdk_win is not None and not interactive:
            gdk_win.input_shape_combine_region(cairo.Region(), 0, 0)
        return win

    def _apply_shape(self):
        win = self.chrome.get_window()
        if win is None:
            return
        if HAS_COMPOSITOR:
            # Blending comes from the alpha channel here, so the window has to
            # stay a plain rectangle; shaping it to nothing would hide the
            # capsule and swallow its clicks.
            unshape(win)
            return
        region = cairo.Region()
        region.union(rounded_region(0, 0, self.pill_w, self.m.h, self.m.r))
        if self.blob_enabled and self.morph > 0.02:
            cx, cy, r = self._blob_geometry()
            if r > 2:
                region.union(blob_region(cx, cy, r))
        strip = self._inline_rects()["strip"]
        if strip:
            px = getattr(self, "pill_x", (self.chrome_w - self.pill_w) / 2)
            region.union(rounded_region(px, 0, self.pill_w,
                                        strip[1] + strip[3], self.m.h / 2))
        win.shape_combine_region(region, 0, 0)

    # -- layout ------------------------------------------------------------ #

    def _cloud_band(self) -> float:
        return 0.0

    def _cloud_size(self) -> int:
        return int(self.m.blob_d * 1.9)

    def _blob_geometry(self):
        """Cloud centre and radius inside its own window."""
        size = self._cloud_size()
        grow = EASE_IOS(clamp01(self.morph))
        return size / 2, size / 2, self.m.blob_d / 2 * grow

    def _visible_steps(self):
        return self.steps[-3:]

    def _placeholder_text(self) -> str:
        """What the empty capsule says: the prompt, or why voice is unavailable."""
        if self.state == "typing":
            return self.say or "Type an instruction"
        return self.placeholder

    def _layout(self, redraw=False):
        m = self.m
        text = self.entry.get_text() or self.placeholder
        text_px = max(text_width(text, m.font), 120)
        has_stop = self.state in ("acting", "thinking")
        chrome_extra = (m.mic_w + m.gap) + (m.stop_d + m.gap if has_stop else 0)
        pill_w = int(min(m.max_w, max(m.min_w, m.pad_l + text_px + chrome_extra
                                        + m.pad_r + m.h * 0.25)))
        # window must also hold the blob and must not clip it on either side
        chrome_w = int(max(pill_w, m.blob_d * 1.35))
        inline = self._inline_rects() if self.shown else {"strip": None}
        strip = inline["strip"]
        self.band = 0
        chrome_h = int((strip[1] + strip[3] + 4) if strip else m.h)
        prev = (getattr(self, "chrome_w"), getattr(self, "chrome_h"))
        self.pill_w, self.chrome_w, self.chrome_h = pill_w, chrome_w, chrome_h
        # A Gtk.Fixed toplevel has no natural size; without these two requests the
        # window shrink-wraps the text entry and clips the capsule artwork.
        self.fixed.set_size_request(chrome_w, chrome_h)
        self.chrome.set_size_request(chrome_w, chrome_h)
        if redraw and prev != (chrome_w, chrome_h):
            self.chrome.resize(chrome_w, chrome_h)
            self._apply_shape()
        pill_x = (chrome_w - pill_w) // 2
        self.pill_x = pill_x
        # with the cloud enabled the whole strip sits a little lower so the cloud
        # has room above the capsule instead of being cut by the screen edge
        self.chrome_top = m.top + (int(m.blob_d * 0.92) if self.blob_enabled else 0)
        self.chrome.move(int((self.sw - chrome_w) / 2) + self.mon_ox,
                         self.chrome_top + self.mon_oy)
        self.fixed.move(self.entry, pill_x + int(m.pad_l),
                        int((m.h - self._entry_h()) / 2))
        self.entry.set_size_request(
            max(80, int(pill_w - m.pad_l - chrome_extra - m.pad_r + m.h * 0.1)),
            self._entry_h())
        if redraw:
            self.chrome.queue_draw()

    def _status_line(self) -> str:
        """What the capsule strip says about the current work."""
        if self.state in ("acting", "thinking"):
            if self.steps:
                active = next((st for st in self.steps
                               if st.status in ("running", "pending")), None)
                index = self.steps.index(active) + 1 if active in self.steps else len(self.steps)
                label = (active.label if active else self.steps[-1].label) or ""
                return f"Schritt {index}/{len(self.steps)} · {label}"
            return "Denke nach …"
        if self.state == "done":
            total = sum((st.ms or 0) for st in self.steps)
            return f"Fertig · {int(round(total))} ms" if total else "Fertig"
        if self.state == "cancelled":
            return "Gestoppt"
        if self.state == "listening":
            return "Hört zu …"
        if self.state == "decoding":
            return "Verstehe …"
        if self.state == "arming":
            # the microphone (a Bluetooth headset profile change, for example) is
            # still opening; claiming to listen here loses the first words
            return "Mikrofon …"
        return ""

    def _reply_text(self) -> str:
        if self.state in ("acting", "thinking"):
            return ""
        if not self.say:
            return ""
        if self.say_until and time.monotonic() > self.say_until:
            return ""
        return self.say

    def _inline_rects(self):
        """One card directly under the capsule+blob: status row, then the reply."""
        m = self.m
        status = self._status_line()
        reply = self._reply_text()
        if not status and not reply:
            return {"strip": None, "status_h": 0.0, "reply_h": 0.0}
        pill_x = getattr(self, "pill_x", (self.chrome_w - self.pill_w) / 2)
        status_h = m.h * 0.62 if status else 0.0
        if reply:
            available = max(120.0, self.pill_w - m.h * 0.60)
            one_line = text_width(reply, m.font) <= available
            reply_h = m.h * (1.02 if one_line else 1.62)
        else:
            reply_h = 0.0
        top = m.h + m.h * 0.03
        height = status_h + reply_h + m.h * 0.14
        return {
            "strip": (pill_x, top, self.pill_w, height),
            "status_h": status_h,
            "reply_h": reply_h,
        }

    def _draw_inline_texts(self, cr, inline, a):
        """Status row and reply, drawn inside the merged surface."""
        m = self.m
        x, y, w, h = inline["strip"]
        appear = clamp01((time.monotonic() - self.state_since) / 0.16)
        cr.save()
        a *= EASE_OUT(appear)
        cursor = y + m.h * 0.02
        status_h = inline["status_h"]
        if status_h:
            text = self._status_line()
            working = self.state in ("acting", "thinking")
            if working:
                # a real spinner reads as "it is doing something right now"
                gx, gy = x + m.h * 0.34, cursor + status_h / 2
                cr.save()
                cr.translate(gx, gy)
                cr.rotate(self.spinner)
                cr.set_line_width(1.9)
                cr.set_line_cap(cairo.LINE_CAP_ROUND)
                cr.set_source_rgba(0.05, 0.18, 0.30, 0.85 * a)
                cr.arc(0, 0, 4.2, 0, math.pi * 1.35)
                cr.stroke()
                cr.restore()
            draw_text(cr, text, x + (m.h * 0.52 if working else m.h * 0.30),
                      cursor + (status_h - m.font * 0.84 * 1.32) / 2, m.font * 0.84,
                      (0.05, 0.10, 0.16, 0.80 * a), width=w - m.h * 0.8,
                      ellipsize=True)
            cursor += status_h
        if inline["reply_h"]:
            draw_text(cr, self._reply_text(), x + m.h * 0.30,
                      cursor + (inline["reply_h"] - m.font * 1.32) / 2, m.font,
                      rgba(TEXT, 0.95 * a), width=w - m.h * 0.60,
                      ellipsize=True, lines=2)
        cr.restore()

    def _mic_rect(self):
        m = self.m
        has_stop = self.state in ("acting", "thinking")
        right = self.pill_x + self.pill_w - m.pad_r
        if has_stop:
            right -= m.stop_d + m.gap
        return (right - m.mic_w, (m.h - m.mic_h) / 2, m.mic_w, m.mic_h)

    def _stop_rect(self):
        m = self.m
        d = m.stop_d
        return (self.pill_x + self.pill_w - m.pad_r - d, (m.h - d) / 2, d, d)

    # -- state ------------------------------------------------------------- #

    def _set_state(self, state, detail: str = ""):
        if state == self.state:
            if detail:
                self.say = detail
                self.say_until = time.monotonic() + 4.0
            return
        self.state = state
        self.state_since = time.monotonic()
        if detail:
            self.say = detail
            self.say_until = time.monotonic() + 4.0
        if state in TERMINAL_STATES:
            GLib.timeout_add(1600 if state == "done" else 420, self._hide_if, state)
        self._sync_focus()
        self._layout(redraw=True)

    def _sync_focus(self):
        """The capsule owns the keyboard while listening; the app owns it while
        the agent acts, otherwise synthetic typing would land in our own field.

        While acting the window becomes unfocusable *and nothing else happens*:
        any GTK focus operation here would pull X keyboard focus back to the
        overlay after the engine focused the target application.
        """
        acting = self.state in ("acting", "thinking", "done", "error")
        typing = self.state == "typing"
        self.entry.set_can_focus(not acting)
        self.chrome.set_accept_focus(not acting)
        if typing and self.shown:
            self.entry.grab_focus()

    def _hide_if(self, state):
        if not self.demo and self.state == state:
            self.hide()
        return False

    def show(self, state="listening"):
        if not self.shown:
            self.shown = True
            self.morph = 0.0
            self.appear_at = time.monotonic()
            self.chrome.show_all()
            self.layer.show_all()
            if self.blob_enabled:
                self._place_cloud()
            self.chrome.move(int((self.sw - self.chrome_w) / 2) + self.mon_ox,
                             getattr(self, "chrome_top", self.m.top) + self.mon_oy)
            self.chrome.present()
            self._place_cloud()
            if state == "typing":
                self.entry.grab_focus()
            if self.hotkeys:
                self.hotkeys.set_escape_enabled(True)
        self._set_state(state)
        self._layout(redraw=True)

    def hide(self):
        if not self.shown:
            return
        self.shown = False
        self.morph = 0.0
        self.steps.clear()
        self.cursor_visible = False
        self.annotations.clear()
        self.ripples.clear()
        self.say = ""
        self.entry.set_text("")
        self.state = "idle"
        if self.hotkeys:
            self.hotkeys.set_escape_enabled(False)
        self.chrome.hide()
        self.layer.hide()
        self.cloud_win.hide()

    # -- input ------------------------------------------------------------- #

    def _set_hover(self, target):
        changed = False
        if target == "mic" and not self.mic_hover:
            self.mic_hover, changed = True, True
        elif target != "mic" and self.mic_hover:
            self.mic_hover, changed = False, True
        if target == "stop" and not self.stop_hover:
            self.stop_hover, changed = True, True
        elif target != "stop" and self.stop_hover:
            self.stop_hover, changed = False, True
        if changed:
            self.chrome.queue_draw()
        return False

    def _on_motion(self, _w, event):
        x, y = event.x, event.y
        if self._hit(self._stop_rect(), x, y):
            return self._set_hover("stop")
        if self._hit(self._mic_rect(), x, y):
            return self._set_hover("mic")
        return self._set_hover(None)

    @staticmethod
    def _hit(rect, x, y):
        return rect[0] - 3 <= x <= rect[0] + rect[2] + 3 and \
            rect[1] - 3 <= y <= rect[1] + rect[3] + 3

    def _on_click(self, _w, event):
        if event.button != 1:
            return False
        x, y = event.x, event.y
        if self.state in ("acting", "thinking") and self._hit(self._stop_rect(), x, y):
            self.cancel("stop-button")
            return True
        if self._hit(self._mic_rect(), x, y):
            if self.state == "listening":
                self.stop_listening()
            elif self.state in ("acting", "thinking"):
                self.cancel("stop-button")
            else:
                self.start_listening()
            return True
        return False

    def _on_entry_key(self, _w, event):
        if event.keyval == Gdk.KEY_Escape:
            self._handle_escape()
            return True
        return False

    def submit_text(self):
        text = self.entry.get_text().strip()
        if not text:
            return
        if self.state == "listening":
            self.stop_listening()
        if self.ipc:
            self.ipc.send({"type": "submit", "text": text, "source": "text"})
        if self.demo:
            self._demo_act()

    def start_listening(self):
        if self.ipc:
            self.ipc.send({"type": "listen-start"})
        self.transcript = ""
        self._set_state("listening")

    def stop_listening(self):
        if self.ipc:
            self.ipc.send({"type": "listen-stop"})
        self._set_state("thinking")

    def cancel(self, reason):
        if self.ipc:
            self.ipc.send({"type": "cancel", "reason": reason})
        # Do not assign self.state first: _set_state() would see "no change" and
        # skip both the hide timer and the focus hand-over, which is exactly how
        # "Escape twice" ended up cancelling the task but leaving the capsule up.
        self.ignore_states_until = time.monotonic() + 0.9
        self._set_state("cancelled")

    def _handle_escape(self):
        now = time.monotonic()
        if (now - self.last_escape) * 1000 <= self.escape_double_ms:
            self.last_escape = 0.0
            self.cancel("escape")
            return
        self.last_escape = now
        if self.state == "typing":
            self.hide()
            return
        if self.state in ("ready", "listening"):
            self.entry.set_text("")
            self.transcript = ""
            self._layout(redraw=True)
            return
        elif self.state in ("acting", "thinking"):
            # The reference stops on Escape twice within one second; a single
            # Escape only asks for the second one.
            self.say = "Press Escape twice to stop"
            self.say_until = time.monotonic() + 1.2

    def _handle_toggle(self):
        """One key: show the resident capsule (listening) or put it to sleep."""
        if not self.shown:
            self.show("ready")
            if self.ipc:
                self.ipc.send({"type": "on"})
            return
        if self.state in ("acting", "thinking"):
            self.cancel("hotkey")
            return
        if self.ipc:
            self.ipc.send({"type": "off"})
        self.hide()

    # -- IPC --------------------------------------------------------------- #

    def _drain(self):
        if not self.ipc:
            return
        while True:
            try:
                self._apply(self.ipc.inbox.get_nowait())
            except queue.Empty:
                return

    def _apply(self, msg):
        kind = msg.get("type")
        if kind == "open":
            # An instruction started somewhere else (agent tool, /nimbus, CLI):
            # this is the only message that opens a closed capsule.
            state = msg.get("state", "thinking")
            if state in ("ready", "thinking") and self.state in ("done", "error", "cancelled"):
                self.steps.clear()
            if state == "ready":
                self.steps.clear()
            self.show(state)
            if msg.get("transcript") is not None:
                self.entry.set_text(msg["transcript"] or "")
                self.entry.set_position(-1)
                self._layout(redraw=True)
            self.chrome.queue_draw()
            self.layer.queue_draw()
            return
        if kind == "state":
            state = msg.get("state", "idle")
            if state == "idle":
                self.hide()
                return
            if not self.shown:
                # A closed capsule stays closed; only "open" reopens it.
                return
            if time.monotonic() < self.ignore_states_until and state not in TERMINAL_STATES:
                return
            if state in TERMINAL_STATES:
                # Keep the pill long enough to read the outcome, but never let a
                # status message reopen an overlay the user just dismissed.
                if not self.shown:
                    return
                self._set_state(state, msg.get("detail") or "")
            else:
                self.show(state)
            if msg.get("transcript") is not None:
                self.entry.set_text(msg["transcript"] or "")
                self.entry.set_position(-1)
                self._layout(redraw=True)
            if msg.get("partial") is not None:
                partial = str(msg["partial"] or "").strip()
                # Noise decodes into short garbage ("no fast"); only show text that
                # could plausibly be a sentence, and drop it again when it stops.
                if len(partial) >= 3:
                    self.entry.set_text(partial)
                    self.entry.set_position(-1)
                    self.last_partial_at = time.monotonic()
                    self._layout(redraw=True)
            if msg.get("detail"):
                self.say = msg["detail"]
                self.say_until = time.monotonic() + msg.get("ttlMs", 4500) / 1000
        elif kind == "plan":
            self.steps = [Step(s.get("id", str(i)), s.get("label", ""))
                          for i, s in enumerate(msg.get("steps", []))]
        elif kind == "step":
            target = None
            for step in self.steps:
                if step.id == msg.get("id"):
                    target = step
                    break
            if target is None and msg.get("label"):
                target = Step(msg["id"], msg["label"])
                self.steps.append(target)
                if len(self.steps) > 6:
                    self.steps = self.steps[-6:]
            if target is not None:
                target.status = msg.get("status", target.status)
                target.ms = msg.get("ms", target.ms)
        elif kind == "plan":
            # the daemon may pre-announce the plan; keep it if it does
            self.steps = [Step(s.get("id", str(i)), s.get("label", ""))
                          for i, s in enumerate(msg.get("steps", []))] or self.steps
        elif kind == "cursor":
            self._move_cursor(msg.get("x", 0), msg.get("y", 0), msg.get("kind", "move"))
        elif kind == "annotate":
            self.annotations.append({
                "shape": msg.get("shape", "rect"),
                "x": float(msg.get("x", 0)), "y": float(msg.get("y", 0)),
                "w": float(msg.get("w", 120)), "h": float(msg.get("h", 60)),
                "label": msg.get("label", ""), "t0": time.monotonic(),
                "ttl": float(msg.get("ttlMs", 2600)) / 1000})
        elif kind == "say":
            self.say = msg.get("text", "")
            self.say_until = time.monotonic() + msg.get("ttlMs", 4500) / 1000
        elif kind == "level":
            self.mic_level = clamp01(float(msg.get("v", 0)))
        elif kind == "asr" and msg.get("available") is False:
            self.say = "Voice input unavailable - type instead"
            self.say_until = time.monotonic() + 5000
        elif kind == "hide":
            self.hide()

    def _move_cursor(self, x, y, kind):
        self.cursor_visible = True
        c = self.cursor
        c["sx"], c["sy"] = c["x"], c["y"]
        c["tx"], c["ty"] = float(x), float(y)
        c["t0"] = time.monotonic()
        c["dur"] = float(min(0.45, max(0.16,
                                      math.hypot(c["tx"] - c["x"], c["ty"] - c["y"]) / 2400)))
        c["kind"] = kind
        if kind == "click":
            self.ripples.append({"x": c["tx"], "y": c["ty"], "t0": time.monotonic()})

    # -- loop -------------------------------------------------------------- #

    def _tick(self):
        now = time.monotonic()
        self.state_age = now - self.state_since
        # "Verstehe …" is a promise that something arrives; a crashed or stalled
        # transcriber left it standing for half a minute. Fall back to listening.
        if self.state == "decoding" and self.state_age > 6.0:
            self._set_state("listening")
        self.pulse = (self.pulse + FPS_MS / 1000) % 4.0
        self.spinner = (self.spinner + 0.055) % (math.pi * 2)
        if self.shown and self.morph < 1.0:
            self.morph = min(1.0, self.morph + FPS_MS / 420)
            self._layout(redraw=True)
            self._place_cloud()
        self.mic_level_smooth = lerp(self.mic_level_smooth, self.mic_level, 0.35)
        if self.hotkeys:
            now = time.monotonic()
            for hit in self.hotkeys.poll():
                if hit == "toggle":
                    if now - self.last_toggle_at < 0.25:
                        continue  # a duplicate event, not a second press
                    self.last_toggle_at = now
                    self._handle_toggle()
                elif hit == "escape":
                    if now - self.last_escape_at < 0.05:
                        continue  # duplicate delivery only
                    self.last_escape_at = now
                    self._handle_escape()
        self._drain()
        c = self.cursor
        t = clamp01((now - c["t0"]) / c["dur"]) if c["dur"] else 1.0
        e = EASE_IN_OUT(t)
        c["x"], c["y"] = lerp(c["sx"], c["tx"], e), lerp(c["sy"], c["ty"], e)
        if t >= 1.0:
            c["sx"], c["sy"] = c["tx"], c["ty"]
        if (self.state in ("ready", "listening") and self.entry.get_text()
                and self.last_partial_at and now - self.last_partial_at > 1.2):
            self.entry.set_text("")
            self.transcript = ""
            self.last_partial_at = 0.0
            self._layout(redraw=True)
        if self.say and now > self.say_until:
            self.say = ""
        if self.shown:
            self._place_cloud()
            # Always on top. A window manager honours _NET_WM_STATE_ABOVE, but a
            # bare X server (tests, kiosks) stacks by map order, so re-raise
            # cheaply a couple of times per second. This never changes focus.
            # While the agent acts, another window may be raised by the driver's
            # focus call; a quick re-raise keeps the chrome on top on servers
            # without a window manager.
            interval = 0.12 if self.state in ("acting", "thinking") else 0.4
            if now - self._last_raise > interval:
                self._last_raise = now
                for window in (self.layer, self.chrome):
                    gdk_window = window.get_window()
                    if gdk_window is not None:
                        gdk_window.raise_()
            self.chrome.queue_draw()
            self.layer.queue_draw()
        return True

    # -- drawing: capsule + blob ------------------------------------------- #

    def _draw_chrome(self, _widget, cr):
        try:
            self._paint_chrome(cr)
        except Exception as error:  # noqa: BLE001 - a draw bug must stay visible
            key = f"{type(error).__name__}: {error}"
            if key != getattr(self, "_draw_error", None):
                self._draw_error = key
                import traceback
                traceback.print_exc()
            self._paint_fallback(cr)

    def _paint_fallback(self, cr):
        """Minimal opaque capsule, so the user still sees and can use the input."""
        m = self.m
        cr.set_source_rgb(*CAPSULE_LEFT)
        capsule_path(cr, 0, 0, max(120, self.chrome_w), m.h)
        cr.fill()
        cr.set_source_rgb(0, 0, 0)
        cr.select_font_face("Inter", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
        cr.set_font_size(14)
        cr.move_to(18, m.h / 2 + 5)
        cr.show_text("Nimbus (draw error)")

    def _paint_chrome(self, cr):
        cr.set_operator(cairo.OPERATOR_CLEAR)
        cr.paint()
        cr.set_operator(cairo.OPERATOR_OVER)
        m = self.m
        a = 1.0 if self.shown else 0.0
        px, pw = self.pill_x, self.pill_w
        inline = self._inline_rects()
 
        if inline.get("strip"):
            self._draw_merged(cr, px, pw, inline, a)
        else:
            self._draw_capsule(cr, px, 0, pw, m.h, a)
        self._draw_capsule_text(cr, px, pw, a)
        self._draw_mic(cr, a)
        if self.state in ("acting", "thinking"):
            self._draw_stop(cr, a)
        if inline.get("strip"):
            self._draw_inline_texts(cr, inline, a)
        return False

    def _draw_merged(self, cr, x, w, inline, a):
        """Capsule and message card as one stadium-shaped surface."""
        m = self.m
        strip = inline["strip"]
        height = strip[1] + strip[3]
        radius = m.h / 2
        now = time.monotonic()
        appear = clamp01((now - (self.appear_at or now)) / 0.20)
        cr.save()
        if appear < 1.0:
            cr.translate(0, (1 - EASE_IOS(appear)) * -12)
            a *= EASE_OUT(appear)
        self._draw_glow_and_ring(cr, x, 0, w, height, a, now)
        grad = cairo.LinearGradient(x, 0, x + w, 0)
        grad.add_color_stop_rgba(0.0, 0x66 / 255, 0xD8 / 255, 0xFD / 255, 0.985 * a)
        grad.add_color_stop_rgba(1.0, 0xA8 / 255, 0xE9 / 255, 0xFE / 255, 0.985 * a)
        cr.set_source(grad)
        rounded_rect(cr, x, 0, w, height, radius)
        cr.fill_preserve()
        cr.set_source_rgba(*CAPSULE_RIM, 0.90 * a)
        cr.set_line_width(1.4)
        cr.stroke()
        # a hairline separates the command row from the message rows
        divider_y = m.h + (strip[1] - m.h) / 2
        cr.set_source_rgba(0.04, 0.18, 0.28, 0.18 * a)
        cr.set_line_width(1.0)
        cr.move_to(x + radius * 0.85, divider_y)
        cr.line_to(x + w - radius * 0.85, divider_y)
        cr.stroke()
        cr.restore()

    def _draw_capsule(self, cr, x, y, w, h, a):
        now = time.monotonic()
        appear = clamp01((now - (self.appear_at or now)) / 0.20)
        if appear < 1.0:
            cr.save()
            cr.translate(0, (1 - EASE_IOS(appear)) * -12)
            a *= EASE_OUT(appear)
        else:
            cr.save()
        self._paint_capsule(cr, x, y, w, h, a)
        cr.restore()
        self._draw_glow_and_ring(cr, x, y, w, h, a, now)

    def _draw_glow_and_ring(self, cr, x, y, w, h, a, now):
        """Ambient light around the capsule: it breathes while it is active."""
        active = self.state in ("arming", "decoding", "listening", "acting", "thinking")
        breathe = 0.5 + 0.5 * math.sin(now * 2.2)
        centre_x, centre_y = x + w / 2, y + h / 2
        if active:
            glow = cairo.RadialGradient(centre_x, centre_y, h * 0.35,
                                        centre_x, centre_y, w * 0.62)
            glow.add_color_stop_rgba(0.0, 0.55, 0.93, 1.0, (0.20 + 0.10 * breathe) * a)
            glow.add_color_stop_rgba(0.55, 0.42, 0.86, 1.0, 0.07 * a)
            glow.add_color_stop_rgba(1.0, 0.42, 0.86, 1.0, 0.0)
            cr.set_source(glow)
            cr.rectangle(x - w * 0.2, y - h * 2.0, w * 1.4, h * 5.0)
            cr.fill()
        # a quick ring when the state changes: the interface reacts visibly
        age = now - self.state_since
        if active and 0 < age < 0.45:
            p = age / 0.45
            cr.set_line_width(2.4 * (1 - p) + 0.4)
            cr.set_source_rgba(0.70, 0.96, 1.0, 0.55 * (1 - p) * a)
            rounded_rect(cr, x - 4 - 10 * p, y - 4 - 10 * p,
                         w + 8 + 20 * p, h + 8 + 20 * p, (h + 8 + 20 * p) / 2)
            cr.stroke()
        # sheen: a soft light sweep while something is happening
        if self.state in ("arming", "decoding", "acting", "thinking", "listening"):
            cr.save()
            capsule_path(cr, x, y, w, h)
            cr.clip()
            sweep = (now * 0.45) % 1.6 - 0.3
            sx = x + sweep * (w * 1.2)
            sheen = cairo.LinearGradient(sx, y, sx + w * 0.28, y + h)
            sheen.add_color_stop_rgba(0.0, 1, 1, 1, 0.0)
            sheen.add_color_stop_rgba(0.5, 1, 1, 1, 0.16 * a)
            sheen.add_color_stop_rgba(1.0, 1, 1, 1, 0.0)
            cr.set_source(sheen)
            cr.rectangle(x, y, w, h)
            cr.fill()
            cr.restore()

    def _paint_capsule(self, cr, x, y, w, h, a):
        glow = cairo.LinearGradient(x, y, x + w, y + h)
        glow.add_color_stop_rgba(0.0, *BRAND_GLOW, 0.20 * a)
        glow.add_color_stop_rgba(1.0, *CAPSULE_RIGHT, 0.16 * a)
        rounded_rect(cr, x - h * 0.10, y - h * 0.10, w + h * 0.20, h + h * 0.28, h * 0.62)
        cr.set_source(glow)
        cr.fill()
        if HAS_COMPOSITOR:
            for i in range(9, 0, -1):
                grow = h * 0.16 * i / 9
                cr.set_source_rgba(0, 0, 0, 0.20 * (1 - i / 9) ** 1.5)
                rounded_rect(cr, x - grow, y - grow + h * 0.03, w + grow * 2,
                             h + grow * 2, (h + grow * 2) / 2)
                cr.fill()
        grad = cairo.LinearGradient(x, y, x + w, y)
        grad.add_color_stop_rgba(0.0, 0x66 / 255, 0xD8 / 255, 0xFD / 255, 0.985 * a)
        grad.add_color_stop_rgba(1.0, 0xA8 / 255, 0xE9 / 255, 0xFE / 255, 0.985 * a)
        cr.set_source(grad)
        capsule_path(cr, x, y, w, h)
        cr.fill()
        # inner rim: a 1px lighter band along the very top and bottom edge
        cr.save()
        capsule_path(cr, x, y, w, h)
        cr.clip()
        cr.set_source_rgba(*CAPSULE_RIM, 0.95 * a)
        cr.set_line_width(1.6)
        cr.move_to(x + h * 0.6, y + 0.8)
        cr.line_to(x + w - h * 0.6, y + 0.8)
        cr.stroke()
        cr.set_source_rgba(0x6F / 255, 0xC9 / 255, 0xF2 / 255, 0.55 * a)
        cr.move_to(x + h * 0.6, y + h - 0.8)
        cr.line_to(x + w - h * 0.6, y + h - 0.8)
        cr.stroke()
        cr.restore()

    def _draw_capsule_text(self, cr, x, w, a):
        """Placeholder and caret: the entry only paints real typed text."""
        m = self.m
        text_x = x + m.pad_l + 0.42 * m.h
        if self.entry.get_text():
            return
        draw_text(cr, self._placeholder_text(), text_x + 2,
                  (m.h - m.font * 1.32) / 2, m.font, rgba(PLACEHOLDER, a))
        # Caret: 2 px, full line height, ~530 ms blink, only while we own focus.
        if self.shown and self.state not in ("acting", "thinking", "done", "error"):
            if int(time.monotonic() * 1.9) % 2 == 0:
                cr.set_source_rgba(*ICON, 0.9 * a)
                cr.rectangle(text_x, m.h * 0.26, 2, m.h * 0.48)
                cr.fill()

    def _draw_cloud_window(self, _widget, cr):
        cr.set_operator(cairo.OPERATOR_CLEAR)
        cr.paint()
        cr.set_operator(cairo.OPERATOR_OVER)
        if not self.shown or not self.blob_enabled or self.morph <= 0.02:
            return False
        self._draw_blob(cr, 1.0)
        return False

    def _place_cloud(self):
        """Show, hide and position the cloud window; cheap when nothing changes."""
        visible = self.shown and self.blob_enabled and self.morph > 0.02
        if not visible:
            if self.cloud_win.get_visible():
                self.cloud_win.hide()
            self._cloud_placed = None
            return
        size = self._cloud_size()
        x = int((self.sw - size) / 2) + self.mon_ox
        top = getattr(self, "chrome_top", self.m.top)
        y = max(self.mon_oy + 2, int(top + self.m.h * 0.40) - size + self.mon_oy)
        target = (x, y, size)
        if getattr(self, "_cloud_placed", None) != target:
            self._cloud_placed = target
            self.cloud_win.move(x, y)
            self.cloud_win.resize(size, size)
        if not self.cloud_win.get_visible():
            self.cloud_win.show_all()
        if not HAS_COMPOSITOR:
            # no blending available: cut the window to the cloud silhouette so it
            # is never an opaque square on a bare X server
            win = self.cloud_win.get_window()
            if win is not None:
                cx, cy, r = self._blob_geometry()
                win.shape_combine_region(
                    blob_region(cx, cy, r) if r > 2 else cairo.Region(), 0, 0)
        self.cloud_win.queue_draw()

    def _draw_blob(self, cr, a):
        m = self.m
        cx, cy, r = self._blob_geometry()
        if r < 2:
            return
        grow = EASE_IOS(clamp01(self.morph))
        listening = self.state == "listening"
        nmorph = clamp01((grow - 0.35) / 0.65)
        # gooey neck: from the capsule's bottom edge into the blob
        if grow < 0.98:
            neck_w = m.h * 0.52 * (1 - grow) ** 0.7
            if neck_w > 0.5:
                cr.save()
                cr.set_source_rgba(*CAPSULE_LEFT, 0.98 * a)
                cr.move_to(cx - neck_w / 2, m.h - 2)
                cr.curve_to(cx - neck_w * 0.42, m.h + (cy - m.h) * 0.5,
                            cx - r * 0.55, cy - r * 0.62,
                            cx - r * 0.45, cy - r * 0.55)
                cr.line_to(cx + r * 0.45, cy - r * 0.55)
                cr.curve_to(cx + r * 0.55, cy - r * 0.62,
                            cx + neck_w * 0.42, m.h + (cy - m.h) * 0.5,
                            cx + neck_w / 2, m.h - 2)
                cr.close_path()
                cr.fill()
                cr.restore()
        # outer glow
        if listening:
            gpulse = 0.5 + 0.5 * math.sin(self.pulse * math.pi * 2 / 1.25)
            glow = cairo.RadialGradient(cx, cy, r * 0.6, cx, cy, r * 1.85)
            glow.add_color_stop_rgba(0.0, *BLOB_RIM, (0.30 + 0.10 * gpulse) * a * nmorph)
            glow.add_color_stop_rgba(1.0, *BLOB_RIM, 0.0)
            cr.set_source(glow)
            cr.arc(cx, cy, r * 1.85, 0, math.pi * 2)
            cr.fill()
        # silhouette
        breathe = 0.5 + 0.5 * math.sin(time.monotonic() * 1.9)
        scale = 1.0 + 0.025 * breathe + (0.05 * self.mic_level_smooth if listening else 0.0)
        cr.save()
        cr.translate(cx, cy)
        cr.scale(scale, scale)
        cr.translate(-cx, -cy)
        # soft halo in the water colour
        halo = cairo.RadialGradient(cx, cy, r * 0.72, cx, cy, r * 1.6)
        halo_alpha = ((0.34 + 0.30 * self.mic_level_smooth) if listening else 0.22) * a
        halo.add_color_stop_rgba(0.0, 0.62, 0.94, 1.0, halo_alpha)
        halo.add_color_stop_rgba(1.0, 0.45, 0.85, 0.99, 0.0)
        cr.set_source(halo)
        cr.arc(cx, cy, r * 1.45, 0, math.pi * 2)
        cr.fill()
        blob_path(cr, cx, cy, r, depth=0.15,
                  phase=time.monotonic() * 0.45)
        fill = cairo.RadialGradient(cx - r * 0.22, cy - r * 0.30, r * 0.12,
                                    cx, cy, r * 1.15)
        fill.add_color_stop_rgba(0.0, 0.26, 0.78, 0.99, a)
        fill.add_color_stop_rgba(0.45, 0.14, 0.78, 0.96, a)
        fill.add_color_stop_rgba(0.82, 0.50, 0.92, 0.99, a)
        fill.add_color_stop_rgba(1.0, 0.78, 0.97, 1.00, a)
        cr.set_source(fill)
        cr.fill_preserve()
        cr.set_source_rgba(0.90, 1.0, 1.0, 0.42 * a)
        cr.set_line_width(max(1.0, r * 0.02))
        cr.stroke()
        # pointer glyph, ~45% of the blob width
        g = r * 0.62
        cr.translate(cx, cy + r * 0.02)
        cr.rotate(-0.18)
        cr.move_to(-g * 0.30, -g * 0.46)
        cr.line_to(g * 0.44, g * 0.06)
        cr.line_to(g * 0.02, g * 0.16)
        cr.line_to(g * 0.16, g * 0.46)
        cr.line_to(g * 0.02, g * 0.52)
        cr.line_to(-g * 0.12, g * 0.22)
        cr.line_to(-g * 0.34, g * 0.40)
        cr.close_path()
        cr.set_source_rgba(*BLOB_GLYPH, 0.95 * a * (0.4 + 0.6 * nmorph))
        cr.fill()
        cr.restore()

    def _draw_mic(self, cr, a):
        m = self.m
        x, y, w, h = self._mic_rect()
        cx, cy = x + w / 2, y + h / 2
        icon_alpha = (1.0 if self.mic_hover else 0.92) * a
        cr.set_source_rgba(*ICON, icon_alpha)
        if self.state in ("listening", "ready"):
            # waveform: the docs name a waveform control for ending listening
            bars = 4
            bw = max(1.6, w * 0.13)
            gap = bw * 1.15
            total = bars * bw + (bars - 1) * gap
            idle = 0.18 if self.state == "ready" else 0.30
            for i in range(bars):
                phase = self.pulse * math.pi * 2 / 1.25 + i * 0.8
                amp = idle + (1.0 - idle) * abs(math.sin(phase)) * (
                    0.30 + 0.70 * self.mic_level_smooth)
                bh = max(2.0, amp * h * 0.9)
                rounded_rect(cr, cx - total / 2 + i * (bw + gap), cy - bh / 2, bw, bh, bw / 2)
                cr.fill()
        else:
            stroke_h = h * 0.52
            cr.set_line_width(max(1.4, h * 0.075))
            cr.set_line_cap(cairo.LINE_CAP_ROUND)
            rounded_rect(cr, cx - stroke_h * 0.30, cy - stroke_h * 0.72,
                         stroke_h * 0.60, stroke_h * 0.94, stroke_h * 0.30)
            cr.stroke()
            cr.arc(cx, cy - stroke_h * 0.02, stroke_h * 0.52,
                   0.12 * math.pi, 0.88 * math.pi)
            cr.stroke()
            cr.move_to(cx, cy + stroke_h * 0.52)
            cr.line_to(cx, cy + stroke_h * 0.82)
            cr.stroke()

    def _draw_stop(self, cr, a):
        m = self.m
        x, y, d, dh = self._stop_rect()
        cx, cy = x + d / 2, y + dh / 2
        pulse = 1.0 + 0.035 * math.sin(self.pulse * math.pi * 2 / 1.1)
        cr.set_source_rgba(*STOP_FILL, a)
        cr.arc(cx, cy, d / 2 * (1.0 if not self.stop_hover else 0.96), 0, math.pi * 2)
        cr.fill()
        side = d * 0.30 * pulse
        cr.set_source_rgba(*STOP_GLYPH, a)
        rounded_rect(cr, cx - side / 2, cy - side / 2, side, side, d * 0.06)
        cr.fill()

    # -- drawing: annotation layer ----------------------------------------- #

    def _draw_layer(self, _widget, cr):
        cr.set_operator(cairo.OPERATOR_CLEAR)
        cr.paint()
        cr.set_operator(cairo.OPERATOR_OVER)
        if not self.shown:
            # Without a compositor the layer is cut to the drawn content, so an
            # empty shape is how it disappears. With one, clearing the surface is
            # enough - and shaping must never happen there, because a shape
            # cannot be undone by drawing and the layer would stay invisible for
            # the rest of the session.
            if not HAS_COMPOSITOR:
                self._shape_layer(cairo.Region())
            return
        shape = None if HAS_COMPOSITOR else cairo.Region()
        now = time.monotonic()
        m = self.m

        # Strokes and fades need a compositing manager: without one the shaped
        # region is painted opaque, so only filled content is drawn.
        if HAS_COMPOSITOR:
            for ann in list(self.annotations):
                age = now - ann["t0"]
                if age > ann["ttl"]:
                    self.annotations.remove(ann)
                    continue
                fade = clamp01(age / 0.14) * (1 - clamp01((age - ann["ttl"] + 0.35) / 0.35))
                self._draw_annotation(cr, ann, fade)
            for rip in list(self.ripples):
                age = now - rip["t0"]
                if age > 0.5:
                    self.ripples.remove(rip)
                    continue
                p = age / 0.5
                cr.set_line_width(2.2 * (1 - p) + 0.4)
                cr.set_source_rgba(*CURSOR_DOT, 0.30 * (1 - p))
                cr.arc(rip["x"], rip["y"], 5 + EASE_OUT(p) * 26, 0, math.pi * 2)
                cr.stroke()
        if (self.cursor_visible and self.state in ("acting", "thinking")) or self.ripples:
            self._draw_cursor(cr)
        if shape is not None:
            c = self.cursor
            r = max(5.0, self.m.h * 0.17) + 1.5
            shape.union(rounded_region(c["x"] - r, c["y"] - r, r * 2, r * 2, r))
            self._shape_layer(shape)
        return False

    def _shape_layer(self, region):
        win = self.layer.get_window()
        if win is not None:
            win.shape_combine_region(region, 0, 0)

    def _draw_step_pill(self, cr, step, index, y, now, shape):
        m = self.m
        h = m.step_h
        label = f"{index}. {step.label}"
        tw = text_width(label, m.step_font, weight="medium")
        w = min(m.col_right - m.col_x, max(0.9 * h, tw + h * 1.15))
        x = m.col_x
        age = min(now - step.born, 1.0)
        appear = EASE_IOS(clamp01(age / 0.22))
        active = step.status in ("pending", "running")
        alpha = (1.0 if active else 0.86) * appear
        cr.save()
        cr.translate(x + w / 2, y + h / 2)
        cr.scale(0.96 + 0.04 * appear, 0.96 + 0.04 * appear)
        cr.translate(-(x + w / 2), -(y + h / 2))
        cr.set_source_rgba(*STEP_FILL, alpha)
        capsule_path(cr, x, y, w, h)
        cr.fill()
        draw_text(cr, label, x + h * 0.42, y + (h - m.step_font * 1.42) / 2,
                  m.step_font, rgba((0, 0, 0), 0.94 * alpha), weight="medium",
                  width=w - h * 0.95, ellipsize=True)
        if active:
            dot_r = h * 0.11
            pulse = 1.0 + 0.12 * math.sin(self.pulse * math.pi * 2 / 1.1)
            cr.set_source_rgba(*CURSOR_DOT, 0.95 * alpha)
            cr.arc(x + w - h * 0.42, y + h / 2, dot_r * pulse, 0, math.pi * 2)
            cr.fill()
        cr.restore()
        if shape is not None:
            shape.union(rounded_region(x, y, w, h, h / 2))
        return y + h + m.h * 0.22

    def _draw_say_bubble(self, cr, y, now, shape):
        m = self.m
        size = m.step_font
        max_w = m.col_right - m.col_x
        lines = 2
        layout_h = int(size * 1.5 * lines + size * 0.9)
        h = max(m.h * 1.05, layout_h)
        w = max(m.min_w * 0.75, min(max_w, text_width(self.say, size) + m.h * 0.9))
        x = m.col_x
        cr.set_source_rgba(*BUBBLE_FILL, 0.95)
        capsule_path(cr, x, y, w, h)
        cr.fill()
        draw_text(cr, self.say, x + m.h * 0.45, y + m.h * 0.22, size,
                  rgba((0, 0, 0), 0.92), width=w - m.h * 0.9, lines=lines)
        if shape is not None:
            shape.union(rounded_region(x, y, w, h, h / 2))
        return y + h + m.h * 0.22

    def _draw_annotation(self, cr, ann, fade):
        x, y, w, h = ann["x"], ann["y"], ann["w"], ann["h"]
        cr.save()
        cr.set_line_width(max(2.0, self.m.h * 0.09))
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.set_source_rgba(*DRAW_WHITE, 0.95 * fade)
        if ann["shape"] == "circle":
            cr.arc(x + w / 2, y + h / 2, max(w, h) / 2, 0, math.pi * 2)
            cr.stroke()
        else:
            rounded_rect(cr, x, y, w, h, self.m.h * 0.18)
            cr.stroke()
        if ann["label"]:
            draw_text(cr, ann["label"], x, y - self.m.h * 0.62, self.m.step_font,
                      rgba((1, 1, 1), 0.95 * fade))
        cr.restore()

    def _draw_cursor(self, cr):
        c = self.cursor
        r = max(5.0, self.m.h * 0.17)
        cr.set_source_rgba(*CURSOR_DOT, 0.92)
        cr.arc(c["x"], c["y"], r, 0, math.pi * 2)
        cr.fill()

    # -- demo -------------------------------------------------------------- #

    def _run_demo(self, state):
        if state == "listening":
            self.show("listening")
            self.entry.set_text("open the calculator and type fifteen")
            self.entry.set_position(-1)
            self.mic_level, self.morph = 0.75, 1.0
        elif state == "idle":
            self.show("idle")
            self.morph = 0.0
        elif state in ("acting", "thinking"):
            self.show("acting")
            self.entry.set_text("schreibe hallo welt in den texteditor")
            self.morph = 1.0
            self.steps = [Step("a", "Resolve application"), Step("b", "Launch window"),
                          Step("c", "Wait for window")]
            self.steps[0].status, self.steps[0].ms = "ok", 3
            self.steps[1].status, self.steps[1].ms = "ok", 21
            self.steps[2].status = "running"
        elif state == "say":
            self.show("done")
            self.morph = 1.0
            self.steps = [Step("a", "Texteditor öffnen"), Step("b", "Text tippen")]
            self.steps[0].status, self.steps[0].ms = "ok", 92
            self.steps[1].status, self.steps[1].ms = "ok", 41
            self.say = "Ich habe den Text in den Texteditor geschrieben."
            self.say_until = time.monotonic() + 3600
        elif state == "cursor":
            self.show("acting")
            self.morph = 1.0
            self.say = "1. Quick Selection (W) is highlighted in the left toolbar."
            self.say_until = time.monotonic() + 3600
            self._move_cursor(self.sw * 0.30, self.sh * 0.42, "click")
            self.annotations.append({"shape": "rect", "x": self.sw * 0.53,
                                     "y": self.sh * 0.33, "w": 250, "h": 90,
                                     "label": "Click here", "t0": time.monotonic(),
                                     "ttl": 3600})
        self._layout(redraw=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Nimbus X11 overlay")
    parser.add_argument("--socket", default=None, help="engine IPC socket path")
    parser.add_argument("--demo", default=None,
                        choices=["idle", "listening", "thinking", "acting", "say", "cursor"])
    parser.add_argument("--opaque", action="store_true", help="force opaque rendering")
    parser.add_argument("--no-grab", action="store_true")
    parser.add_argument("--hotkey", default="Alt+Shift+space")
    parser.add_argument("--escape-double-ms", type=int, default=700)
    parser.add_argument("--no-blob", action="store_true",
                        help="hide the cloud under the capsule")
    parser.add_argument("--step-pills", action="store_true",
                        help="draw the green step pills over the desktop (artwork mode)")
    args = parser.parse_args()

    overlay = Overlay(args.socket, demo=args.demo, force_opaque=args.opaque,
                      grab=not args.no_grab, hotkey=args.hotkey,
                      escape_double_ms=args.escape_double_ms,
                      step_pills=args.step_pills, blob=not args.no_blob)
    try:
        Gtk.main()
    except KeyboardInterrupt:
        pass
    finally:
        if overlay.ipc:
            overlay.ipc.close()
        if overlay.hotkeys:
            overlay.hotkeys.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
