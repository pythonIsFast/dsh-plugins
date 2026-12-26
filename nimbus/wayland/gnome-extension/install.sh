#!/usr/bin/env bash
# Install the Nimbus Helper GNOME Shell extension for the current user.
# No sudo, idempotent: re-running simply overwrites the installed copy.
set -euo pipefail

UUID="nimbus-helper@pythonIsFast"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/${UUID}"

if ! command -v glib-compile-schemas >/dev/null 2>&1; then
    echo "error: glib-compile-schemas not found (package: libglib2.0-bin)" >&2
    exit 1
fi

mkdir -p "${DEST_DIR}/schemas"

install -m 0644 "${SRC_DIR}/metadata.json"   "${DEST_DIR}/metadata.json"
install -m 0644 "${SRC_DIR}/extension.js"    "${DEST_DIR}/extension.js"
install -m 0644 "${SRC_DIR}/overlayActor.js" "${DEST_DIR}/overlayActor.js"
install -m 0644 "${SRC_DIR}/README.md"       "${DEST_DIR}/README.md"
install -m 0644 "${SRC_DIR}/schemas/org.gnome.shell.extensions.nimbus-helper.gschema.xml" \
    "${DEST_DIR}/schemas/org.gnome.shell.extensions.nimbus-helper.gschema.xml"

glib-compile-schemas "${DEST_DIR}/schemas"

echo
echo "Installed to: ${DEST_DIR}"
echo
echo "Next steps:"
echo "  1. Enable it:        gnome-extensions enable ${UUID}"
echo "  2. Wayland sessions cannot reload the Shell in place:"
echo "     log out and back in once (or reboot)."
echo
echo "Check after logging in:"
echo "  gdbus call --session --dest org.nimbus.Helper \\"
echo "    --object-path /org/nimbus/Helper \\"
echo "    --method org.nimbus.Helper1.ListWindows"
