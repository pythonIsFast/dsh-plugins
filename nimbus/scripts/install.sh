#!/usr/bin/env bash
# Install Nimbus into the running DeepSeek Harness profile - one command.
#
#   scripts/install.sh
#
# What it does, in order:
#   1. checks the X11 prerequisites (xdotool, python3 + GTK3 bindings)
#   2. adds this directory as a dependency of the current DSH profile and selects
#      the bundle in `dsh.profile.bundles` (the same two writes the plugin
#      manager performs, kept idempotent and backed up)
#   3. installs the offline speech recogniser (scripts/setup-asr.sh)
#   4. prints the verification command
#
# The official path is DSH -> Plugins -> Add plugin with this directory; this
# script exists so that the whole install is one shell command.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
PROFILE="${DSH_PROFILE:-web}"
PROFILE_DIR="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/$PROFILE}"
PACKAGE_NAME="$(python3 -c "import json,sys;print(json.load(open('$ROOT/package.json'))['name'])")"

echo "== Nimbus installer =="
echo "bundle : $PACKAGE_NAME"
echo "source : $ROOT"
echo "profile: $PROFILE ($PROFILE_DIR)"

echo
echo "== 1/3 prerequisites =="
missing=0
for tool in xdotool python3 node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "!! missing: $tool"
    missing=1
  else
    echo "ok $tool ($(command -v "$tool"))"
  fi
done
if ! python3 -c "import gi; gi.require_version('Gtk','3.0')" 2>/dev/null; then
  echo "!! missing: GTK3 Python bindings (sudo apt install python3-gi gir1.2-gtk-3.0)"
  missing=1
else
  echo "ok GTK3 Python bindings"
fi
if [[ "${XDG_SESSION_TYPE:-x11}" != "x11" ]]; then
  echo "!! session type is ${XDG_SESSION_TYPE}; Nimbus needs an X11 session"
  missing=1
fi
[[ $missing -eq 0 ]] || { echo "aborting: fix the items above first"; exit 1; }

if [[ ! -d "$PROFILE_DIR" ]]; then
  echo "!! profile directory missing: $PROFILE_DIR"
  echo "   start DSH once with: dsh --profile $PROFILE"
  exit 1
fi

echo
echo "== 2/3 bundle into the profile =="
if command -v dsh >/dev/null 2>&1; then
  dsh plugin --profile "$PROFILE" add "$ROOT" || true
else
  echo "(no dsh on PATH; relying on the existing profile dependency)"
fi
python3 - "$PROFILE_DIR" "$PACKAGE_NAME" "$ROOT" <<'PY'
import json, shutil, sys, pathlib
profile_dir = pathlib.Path(sys.argv[1])
name = sys.argv[2]
root = sys.argv[3]
manifest = profile_dir / "package.json"
data = json.loads(manifest.read_text())
backup = manifest.with_suffix(".json.bak-nimbus")
if not backup.exists():
    shutil.copy2(manifest, backup)
deps = data.setdefault("dependencies", {})
deps[name] = f"link:{root}"
bundles = data.setdefault("dsh", {}).setdefault("profile", {}).setdefault("bundles", [])
if name not in bundles:
    bundles.append(name)
manifest.write_text(json.dumps(data, indent=2) + "\n")
print("profile manifest updated; backup at", backup)
PY

echo
echo "== 3/3 speech recogniser =="
"$HERE/setup-asr.sh" "${NIMBUS_ASR_LANGS:-de en}"

cat <<EOF

== done ==
Restart DSH (or call the /nimbus status command) and then:

  /nimbus open the text editor          # typed instruction
  Super+Shift+space                      # start listening, speak, press again
  Escape twice                           # stop everything

Verify the machine with:

  node "$ROOT/bin/nimbus.mjs" doctor
  node "$ROOT/bin/nimbus.mjs" status
EOF
