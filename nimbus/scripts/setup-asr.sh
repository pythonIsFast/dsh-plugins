#!/usr/bin/env bash
# Install the offline speech recogniser Nimbus uses.
#
# Creates a private virtual environment under ~/.local/share/nimbus, installs
# the Vosk and Whisper packages into it, and downloads the small Vosk model for
# each requested language. Everything stays in the user's home; no root, no
# service.
#
# Vosk transcribes live while you speak, Whisper transcribes the finished
# sentence again (much better on German, especially on a headset microphone).
# Whisper's model (~480 MB, "small") is fetched on first use into
# $DATA/whisper; set NIMBUS_WHISPER_MODEL=base for a faster, smaller one.
#
# Usage:
#   scripts/setup-asr.sh            # German and English models
#   scripts/setup-asr.sh de         # German only
#   scripts/setup-asr.sh --check    # report what is installed
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="${NIMBUS_DATA_DIR:-$HOME/.local/share/nimbus}"
VENV="$DATA/venv"
MODELS="$DATA/models"
mkdir -p "$DATA" "$MODELS"

declare -A MODEL_URL=(
  [de]="https://alphacephei.com/vosk/models/vosk-model-small-de-0.15.zip"
  [en]="https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip"
)
declare -A MODEL_DIR=(
  [de]="vosk-model-small-de-0.15"
  [en]="vosk-model-small-en-us-0.15"
)

if [[ "${1:-}" == "--check" ]]; then
  python3 "$ROOT/overlay/asr.py" --list 2>/dev/null || true
  echo "python worker: $VENV/bin/python"
  [[ -x "$VENV/bin/python" ]] && "$VENV/bin/python" -c "import vosk; print('vosk:', vosk.__file__)"
  exit 0
fi

langs=("$@")
if [[ ${#langs[@]} -eq 0 ]]; then langs=(de en); fi

echo "== python environment =="
if [[ ! -x "$VENV/bin/python" ]]; then
  python3 -m venv "$VENV"
fi
"$VENV/bin/pip" install --quiet --disable-pip-version-check --upgrade pip
"$VENV/bin/pip" install --quiet --disable-pip-version-check vosk
"$VENV/bin/python" -c "import vosk; print('vosk installed')"

# The final-transcript model is optional: without it the Vosk text is used.
if [[ "${NIMBUS_NO_WHISPER:-0}" != "1" ]]; then
  if "$VENV/bin/pip" install --quiet --disable-pip-version-check faster-whisper; then
    "$VENV/bin/python" -c "import faster_whisper; print('faster-whisper installed')" || true
  else
    echo "!! faster-whisper not installed; Nimbus keeps using the Vosk text" >&2
  fi
fi

for lang in "${langs[@]}"; do
  url="${MODEL_URL[$lang]:-}"
  target="$MODELS/${MODEL_DIR[$lang]:-}"
  if [[ -z "$url" ]]; then
    echo "!! unknown language: $lang (known: ${!MODEL_URL[*]})" >&2
    exit 2
  fi
  if [[ -d "$target" ]]; then
    echo "== model $lang already present: $target"
    continue
  fi
  echo "== downloading $lang model (~50 MB)"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/model.zip" "$url"
  unzip -q "$tmp/model.zip" -d "$MODELS"
  rm -rf "$tmp"
  trap - EXIT
  echo "== model $lang installed: $target"
done

echo "== verification =="
"$VENV/bin/python" "$ROOT/overlay/asr.py" --list
echo
echo "Done. Nimbus picks the model up on the next listening session:"
echo "  $MODELS"
