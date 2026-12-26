#!/usr/bin/env python3
"""Report which accelerators can actually be grabbed on this X display.

A grab silently fails with BadAccess when another client (GNOME Shell, IBus, a
window manager) already owns the combination - the usual reason a global hotkey
"does nothing". Uses XSetErrorHandler to notice that failure.

Usage: python3 test/probe_hotkey.py [Super+Shift+space Control+Alt+space ...]
"""

from __future__ import annotations

import ctypes
import sys

libX11 = ctypes.CDLL("libX11.so.6")
libX11.XOpenDisplay.restype = ctypes.c_void_p
libX11.XOpenDisplay.argtypes = [ctypes.c_char_p]
libX11.XDefaultRootWindow.restype = ctypes.c_ulong
libX11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
libX11.XStringToKeysym.restype = ctypes.c_ulong
libX11.XStringToKeysym.argtypes = [ctypes.c_char_p]
libX11.XKeysymToKeycode.restype = ctypes.c_ubyte
libX11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
libX11.XGrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint,
                            ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_int]
libX11.XUngrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong]
libX11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]

MODS = {"shift": 1, "lock": 2, "control": 4, "ctrl": 4, "alt": 8, "mod1": 8,
        "super": 64, "win": 64, "meta": 64, "mod4": 64}
LOCK = 2
NUM = 16

errors = ctypes.c_int(0)
Handler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)


def on_error(_display, _event):
    errors.value += 1
    return 0


handler = Handler(on_error)
libX11.XSetErrorHandler.argtypes = [Handler]
libX11.XSetErrorHandler(handler)


def parse(accel: str):
    parts = [part.strip() for part in accel.split("+") if part.strip()]
    mods = 0
    for part in parts[:-1]:
        mods |= MODS.get(part.lower(), 0)
    return mods, parts[-1]


def main() -> int:
    accelerators = sys.argv[1:] or [
        "Super+Shift+space", "Control+Alt+space", "Super+Shift+d", "Super+Shift+Return",
        "Control+Alt+d", "Super+Shift+k", "Alt+Shift+space", "Control+space", "Super+space",
    ]
    display = libX11.XOpenDisplay(None)
    if not display:
        print("cannot open display")
        return 1
    root = libX11.XDefaultRootWindow(display)
    free = 0
    for accel in accelerators:
        mods, keysym_name = parse(accel)
        keycode = libX11.XKeysymToKeycode(display, libX11.XStringToKeysym(keysym_name.encode()))
        if not keycode:
            print(f"??   {accel:26s} unknown keysym {keysym_name}")
            continue
        before = errors.value
        for ignored in (0, LOCK, NUM, LOCK | NUM):
            libX11.XGrabKey(display, keycode, mods | ignored, root, 0, 1, 1)
        libX11.XSync(display, 0)
        failed = errors.value - before
        if failed:
            print(f"TAKEN {accel:26s} another client owns it ({failed} BadAccess)")
        else:
            print(f"FREE  {accel:26s} grabbed and released")
            free += 1
        for ignored in (0, LOCK, NUM, LOCK | NUM):
            libX11.XUngrabKey(display, keycode, mods | ignored, root)
        libX11.XSync(display, 0)
    print(f"\n{free} of {len(accelerators)} free")
    return 0


if __name__ == "__main__":
    sys.exit(main())
