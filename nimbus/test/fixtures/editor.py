#!/usr/bin/env python3
"""nimbus-editor: a real GTK3 text editor owned by the test display.

It is a normal GTK application (text view, caret, Ctrl+A/Ctrl+C), but it is one
process per launch - unlike gnome-text-editor, which is single-instance per D-Bus
session and therefore opens its window on the user's real desktop even when the
test runs on a nested X server. It also mirrors its buffer to $SKY_EDITOR_FILE so
a test can assert on the text without the clipboard.
"""

from __future__ import annotations

import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

CLASS = "nimbus-editor"
BUFFER = os.environ.get("SKY_EDITOR_FILE", "/tmp/nimbus-editor.txt")


def main() -> int:
    Gdk.set_program_class(CLASS)
    win = Gtk.Window(title="Nimbus editor")
    win.set_default_size(900, 620)
    win.set_wmclass(CLASS, CLASS)

    view = Gtk.TextView()
    view.set_wrap_mode(Gtk.WrapMode.WORD_CHAR)
    view.get_style_context().add_class("sky-editor")
    scroller = Gtk.ScrolledWindow()
    scroller.add(view)
    win.add(scroller)

    buffer = view.get_buffer()

    def flush(_buf=None):
        start, end = buffer.get_bounds()
        text = buffer.get_text(start, end, True)
        try:
            with open(BUFFER, "w", encoding="utf-8") as handle:
                handle.write(text)
        except OSError:
            pass

    buffer.connect("changed", flush)
    win.connect("destroy", Gtk.main_quit)
    win.show_all()
    view.grab_focus()
    print("READY", flush=True)
    if os.environ.get("SKY_EDITOR_EXIT_AFTER"):
        GLib.timeout_add(int(float(os.environ["SKY_EDITOR_EXIT_AFTER"]) * 1000), Gtk.main_quit)
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
