#!/usr/bin/env python3
"""Offline streaming speech recognition for Nimbus (Vosk).

Nimbus records 16 kHz mono PCM from the default PulseAudio source, recognises it
locally and prints newline-delimited JSON so the Node daemon can drive the
overlay without any cloud round-trip:

    {"type":"ready","lang":"de","model":"...-de-0.15"}
    {"type":"level","v":0.42}                     # 0..1 microphone loudness
    {"type":"partial","text":"öffne den rech"}    # live, replaces the capsule text
    {"type":"final","text":"öffne den rechner"}   # recogniser committed a sentence
    {"type":"end"}                                # silence after speech: submit now
    {"type":"error","message":"..."}

`--file <wav>` transcribes one canonical 16 kHz mono WAV instead (used by tests
and by `bin/nimbus.mjs asr`).

Nothing here needs the network after the model is installed; see
`scripts/setup-asr.sh`.
"""

from __future__ import annotations

import argparse
from collections import deque
import json
import math
import os
import re
import struct
import select
import signal
import subprocess
import sys
import threading
import time
import wave

# Best model first: a big model that is installed wins over the small one, so a
# better download is a plain `unzip` into MODEL_ROOT and nothing else.
MODELS = {
    "de": ("vosk-model-de-0.21", "vosk-model-small-de-0.15"),
    "en": ("vosk-model-en-us-0.22", "vosk-model-small-en-us-0.15"),
}
# (card, profile) that was active before the microphone forced a headset profile
_PROFILE_RESTORE: tuple[str, str] | None = None
_OWN_RECORDER_PID: int | None = None

MODEL_ROOT = os.environ.get(
    "NIMBUS_MODEL_DIR",
    os.path.join(os.path.expanduser("~"), ".local", "share", "nimbus", "models"),
)
SAMPLE_RATE = 16000
CHUNK = 3200           # 100 ms of s16le mono
SILENCE_RMS = 260      # below this the microphone counts as quiet
END_SILENCE_S = 0.9    # silence after the last recognised word
MAX_SILENCE_S = 8.0    # hard cap: stop listening even without speech

# Vosk does the live text and finds the end of a sentence; the finished utterance
# is transcribed again by Whisper, which is far better on German than the small
# Vosk model - especially on a headset microphone. Whisper is optional: without it
# the Vosk text is used, so voice input never depends on the extra install.
WHISPER_MODEL = os.environ.get("NIMBUS_WHISPER_MODEL", "small")
WHISPER_ROOT = os.path.join(os.path.expanduser("~"), ".local", "share", "nimbus",
                            "whisper")
WHISPER_THREADS = max(2, min(10, os.cpu_count() or 4))
MIN_UTTERANCE_S = 0.25  # shorter audio is a click, not a sentence
# Room noise crosses the level threshold often enough to start an "utterance";
# requiring a minimum of real speech and a minimum energy over the finished audio
# keeps Vosk/Whisper from inventing sentences out of silence.
MIN_SPEECH_S = 0.55     # seconds above the level threshold before a sentence ends
MIN_UTTERANCE_RMS = 320  # quieter than this after the fact was never speech
# Whisper invents its own spelling of compounds ("Text-Editor", "X-Tool") and does
# not know command words at all. A German prompt with the vocabulary this agent
# actually needs fixes both: measured "Öffne den Texteditor." instead of
# "Öffne den Text-Editor." and "Suche nach xdotool Handbuch." instead of "X-Tool".
WHISPER_PROMPTS = {
    "de": ("Öffne den Texteditor, den Rechner, das Terminal oder die Einstellungen. "
           "Schreibe einen Text in den Texteditor und speichere ihn. Suche im Web nach "
           "einem Handbuch mit xdotool. Öffne einen neuen Tab, gehe auf Amazon, YouTube, "
           "Google oder ChatGPT und suche nach einem Gaming-PC. Lege die Lampe in den "
           "Warenkorb und öffne den Einkaufswagen. Klicke auf den Knopf und scrolle nach "
           "unten. Kopiere den Text in die Zwischenablage."),
    "en": ("Open the text editor, the calculator, the terminal or the settings. "
           "Type a text into the editor and save it. Search the web for a manual with "
           "xdotool. Open a new tab, go to Amazon, YouTube, Google or ChatGPT and search "
           "for a gaming PC. Put the lamp into the shopping cart and open the cart. "
           "Click the button and scroll down. Copy the text to the clipboard."),
}

# A user file with the words this machine actually needs: product names, app names,
# colleagues - everything a general model spells its own way. One term per line,
# lines starting with # are comments.
VOCABULARY_FILE = os.environ.get(
    "NIMBUS_VOCABULARY",
    os.path.join(os.path.expanduser("~"), ".config", "nimbus", "speech-vocabulary.txt"))


def user_vocabulary() -> str:
    """The user's own vocabulary, or an empty string."""
    try:
        with open(VOCABULARY_FILE, encoding="utf-8") as handle:
            words = [line.strip() for line in handle
                     if line.strip() and not line.lstrip().startswith("#")]
    except OSError:
        return ""
    # de-duplicated, order preserved, capped so the prompt stays short
    return ", ".join(list(dict.fromkeys(words))[:40])


def prompt_for(lang: str) -> str | None:
    base = WHISPER_PROMPTS.get(lang)
    extra = user_vocabulary()
    if not extra:
        return base
    prefix = "Fachbegriffe" if lang == "de" else "Vocabulary"
    return f"{base} {prefix}: {extra}." if base else f"{prefix}: {extra}."


# Words the models cannot know but this agent needs spelled exactly: whisper spells
# "xdotool" as "X-Tool", "x tool" or "Ex-Tool" and the app lookup then fails.
_TEXT_FIXES = ((re.compile(r"(?i)\b(?:x|ex)[- ]?tool\b"), "xdotool"),)

_WHISPER = None
_WHISPER_TRIED = False
_WHISPER_LOCK = threading.Lock()


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def model_path(lang):
    names = MODELS.get(lang)
    if not names:
        raise SystemExit(f"unsupported language: {lang}")
    for name in names:
        path = os.path.join(MODEL_ROOT, name)
        if os.path.isdir(path):
            return path
    # Nothing installed: name the preferred model in the error message.
    return os.path.join(MODEL_ROOT, names[0])


def load_model(lang):
    path = model_path(lang)
    if not os.path.isdir(path):
        emit({"type": "error", "message": f"speech model missing: {path}",
              "hint": "run scripts/setup-asr.sh"})
        raise SystemExit(3)
    try:
        import vosk
    except ImportError:
        emit({"type": "error", "message": "python package 'vosk' is not installed",
              "hint": "run scripts/setup-asr.sh"})
        raise SystemExit(3)
    vosk.SetLogLevel(-1)
    model = vosk.Model(path)
    return model, vosk.KaldiRecognizer(model, SAMPLE_RATE)


def level_of(chunk: bytes) -> float:
    if not chunk:
        return 0.0
    count = len(chunk) // 2
    if count == 0:
        return 0.0
    samples = struct.unpack(f"<{count}h", chunk[:count * 2])
    rms = math.sqrt(sum(sample * sample for sample in samples) / count)
    return min(1.0, rms / 6000.0)


def pcm_rms(data: bytes) -> float:
    """Absolute RMS of finished s16le audio; 0 for an empty buffer."""
    count = len(data) // 2
    if count == 0:
        return 0.0
    samples = struct.unpack(f"<{count}h", data[:count * 2])
    return math.sqrt(sum(sample * sample for sample in samples) / count)


def file_stream(path, loop=False):
    """Replay a 16 kHz mono WAV in real time, so tests exercise the live path."""
    import time
    while True:
        produced = _file_chunks(path)
        for chunk in produced:
            yield chunk
        if not loop:
            return


def _file_chunks(path):
    with wave.open(path, "rb") as handle:
        if handle.getframerate() != SAMPLE_RATE or handle.getnchannels() != 1:
            emit({"type": "error", "message": "source file must be 16 kHz mono WAV"})
            return
        chunk = int(SAMPLE_RATE * 0.1) * 2
        while True:
            frames = handle.readframes(chunk // 2)
            if not frames:
                break
            yield frames
            time.sleep(0.1)


def list_sources():
    """Names of PipeWire/PulseAudio sources, input devices first."""
    try:
        out = subprocess.run(["pactl", "list", "short", "sources"],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    names = []
    for line in out.splitlines():
        parts = line.split("	")
        if len(parts) >= 2:
            names.append(parts[1].strip())
    return names


def pick_source(preferred: str | None) -> str | None:
    """A real capture device. Monitor sources only replay what you play.

    A machine with only monitor sources has no microphone (common for USB
    headsets that expose playback only). Recording a monitor would look like
    "listening" forever without ever hearing anything, so this is refused unless
    the caller names one explicitly.
    """
    if preferred:
        return preferred
    sources = list_sources()
    inputs = [name for name in sources if ".monitor" not in name]
    if inputs:
        # The first input is not necessarily the live one: a laptop lists its
        # dead headphone-jack microphone before the built-in digital one.
        # Honour the configured default source instead.
        try:
            default = subprocess.run(["pactl", "get-default-source"],
                                     capture_output=True, text=True,
                                     timeout=5).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            default = ""
        if default and default in inputs:
            return default
        return inputs[0]
    return None


def bluetooth_cards():
    """(card, active profile, [(profile, available, sources, priority)]) per BT card.

    PipeWire lists a Bluetooth card's profiles with their availability, and while
    the card sits in HFP the A2DP profiles can be *unavailable* until the link is
    renegotiated. A restore that blindly sets "a2dp-sink" therefore fails and
    leaves the user on the mono microphone profile - which sounds broken.
    """
    try:
        names = subprocess.run(["pactl", "list", "short", "cards"],
                               capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    cards = [line.split("\t")[1].strip() for line in names.splitlines()
             if len(line.split("\t")) >= 2 and line.split("\t")[1].startswith("bluez_card.")]
    if not cards:
        return []
    try:
        full = subprocess.run(["pactl", "list", "cards"],
                              capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return []

    import re
    details = {}
    current = None
    for line in full.splitlines():
        stripped = line.strip()
        if stripped.startswith("Name: bluez_card."):
            current = stripped.split("Name: ", 1)[1].strip()
            details.setdefault(current, {"active": "", "profiles": []})
            continue
        if current is None:
            continue
        if stripped.startswith(("Aktives Profil:", "Active Profile:")):
            details[current]["active"] = stripped.split(":", 1)[1].strip()
            continue
        match = re.match(r"([a-z0-9_.-]+):\s.*?\(.*?(?:Quellen|Sources):\s*(\d+).*?"
                         r"(?:Priorität|Priority):\s*(\d+).*?(?:verfügbar|available):\s*(ja|yes|nein|no)",
                         stripped)
        if match:
            details[current]["profiles"].append({
                "name": match.group(1),
                "sources": int(match.group(2)),
                "priority": int(match.group(3)),
                "available": match.group(4) in ("ja", "yes"),
            })
    return [(card, details.get(card, {}).get("active", ""),
             details.get(card, {}).get("profiles", [])) for card in cards]


def switch_bluetooth_to_headset() -> bool:
    """Move a playback-only headset into a profile that has a microphone.

    Bluetooth headsets default to A2DP, which is output-only, so a fresh
    connection silently has no microphone. Pressing the hotkey to talk is an
    explicit request for the microphone, so the profile is switched once and the
    change is reported. Disable with NIMBUS_ASR_NO_PROFILE_SWITCH=1.
    """
    if os.environ.get("NIMBUS_ASR_NO_PROFILE_SWITCH"):
        return False
    preference = ("headset-head-unit-msbc", "headset-head-unit",
                  "headset-head-unit-cvsd")
    for card, active, profiles in bluetooth_cards():
        if "a2dp" not in active.lower() and "headset" not in active.lower():
            continue
        available = {entry["name"] for entry in profiles if entry["available"]}
        for wanted in preference:
            if wanted in available:
                try:
                    subprocess.run(["pactl", "set-card-profile", card, wanted],
                                   capture_output=True, timeout=6)
                except (OSError, subprocess.SubprocessError):
                    continue
                global _PROFILE_RESTORE
                _PROFILE_RESTORE = (card, active)
                emit({"type": "info",
                      "message": f"switched {card} to {wanted} for the microphone"})
                return True
    return False


def restore_profile():
    """Undo the temporary headset profile as soon as we stop listening.

    High-fidelity playback (A2DP) is what the user wants for music; the
    microphone profile is only borrowed for the seconds we actually record.
    """
    global _PROFILE_RESTORE
    if _PROFILE_RESTORE is None:
        return
    card, profile = _PROFILE_RESTORE
    _PROFILE_RESTORE = None
    if not profile:
        return
    try:
        subprocess.run(["pactl", "set-card-profile", card, profile],
                       capture_output=True, timeout=6)
        emit({"type": "info", "message": f"restored {card} to {profile}"})
    except (OSError, subprocess.SubprocessError):
        pass


def ensure_input_source() -> str | None:
    """A capture device, switching a Bluetooth headset if that is what it takes."""
    preferred = os.environ.get("NIMBUS_ASR_SOURCE_NAME")
    device = pick_source(preferred)
    if device:
        return device
    if switch_bluetooth_to_headset():
        for _ in range(25):
            device = pick_source(None)
            if device:
                return device
            time.sleep(0.15)
    return None


def reap_stale_recorders():
    """Kill our own leftover `parec` processes.

    A Bluetooth headset in HFP carries a single stream, so one orphaned `parec`
    from an earlier session makes every later recording silent - which looks
    exactly like "No audio detected". `parec` is only ever started by Nimbus.
    """
    try:
        out = subprocess.run(["pactl", "list", "source-outputs"],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return
    block = []
    for line in out.splitlines() + ["Quellen-Ausgabe #"]:
        if line.strip().startswith(("Quellen-Ausgabe", "Source Output #")):
            if any('application.name = "parec"' in entry for entry in block):
                for entry in block:
                    entry = entry.strip()
                    if entry.startswith(("application.process.id",)) and "=" in entry:
                        pid = entry.split("=", 1)[1].strip().strip('"')
                        if pid.isdigit() and int(pid) not in (os.getpid(), _OWN_RECORDER_PID):
                            try:
                                os.kill(int(pid), signal.SIGTERM)
                                emit({"type": "info",
                                      "message": f"stopped stale recorder {pid}"})
                            except OSError:
                                pass
            block = []
        else:
            block.append(line)


def restore_playback_profile() -> bool:
    """Switch every Bluetooth card out of the headset profile.

    A headset profile is only borrowed for the microphone; when Nimbus stops
    listening, high-quality playback (A2DP) has to come back even if the profile
    was already a headset one before this worker started.
    """
    changed = False
    for card, active, profiles in bluetooth_cards():
        if "headset" not in active.lower():
            continue
        playback = [entry for entry in profiles
                    if entry["available"] and entry["sources"] == 0
                    and "a2dp" in entry["name"]]
        playback.sort(key=lambda entry: entry["priority"], reverse=True)
        if not playback:
            emit({"type": "info",
                  "message": f"{card}: no A2DP profile is offered right now; "
                             f"reconnect the headset to leave the microphone profile"})
            continue
        target = playback[0]["name"]
        try:
            subprocess.run(["pactl", "set-card-profile", card, target],
                           capture_output=True, timeout=6)
            emit({"type": "info", "message": f"restored {card} to {target}"})
            changed = True
        except (OSError, subprocess.SubprocessError):
            continue
    return changed


def _make_default_source(device: str) -> bool:
    """Select `device` as the default source and wait until PipeWire agrees."""
    for _ in range(15):
        try:
            subprocess.run(["pactl", "set-default-source", device],
                           capture_output=True, timeout=5)
            current = subprocess.run(["pactl", "get-default-source"],
                                     capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            return False
        if current.stdout.strip() == device:
            return True
        time.sleep(0.1)
    return False


def _stop_parec(process):
    """Terminate a recorder and its whole process group."""
    if process is None:
        return
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except OSError:
        try:
            process.terminate()
        except OSError:
            pass
    try:
        process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except OSError:
            try:
                process.kill()
            except OSError:
                pass


def mic_stream(device: str | None):
    """Yield PCM chunks from the default capture source.

    The source is selected by making it the PulseAudio default instead of passing
    `--device`: with PipeWire a Bluetooth HFP input that is named explicitly can
    stay silent while the default source streams normally.
    """
    # No --device: with PipeWire a Bluetooth HFP input named on the command line
    # can stay silent, while the same source streams when it is the default. The
    # default is therefore set and confirmed before every attempt.
    command = ["parec", "--format=s16le", "--rate=16000", "--channels=1",
               "--latency-msec=60", "--raw"]

    process = None
    # The default source flips to a monitor whenever the Bluetooth profile
    # changes, so the device is named explicitly and the first chunk is awaited:
    # no data within 2 s means "restart the recorder", not "silence".
    for attempt in range(3):
        reap_stale_recorders()
        if device and not _make_default_source(device):
            emit({"type": "info", "message": f"could not select {device}"})
        if process is not None:
            _stop_parec(process)
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        global _OWN_RECORDER_PID
        _OWN_RECORDER_PID = process.pid
        ready, _, _ = select.select([process.stdout], [], [], 2.0)
        if ready:
            break
        emit({"type": "info",
              "message": f"no audio on {device or 'default source'} (attempt {attempt + 1}), retrying"})
    try:
        while True:
            chunk = process.stdout.read(CHUNK)
            if not chunk:
                break
            yield chunk
    finally:
        _stop_parec(process)


def stream(lang, end_silence=END_SILENCE_S, continuous=False):
    """Recognise speech and report it as newline-delimited JSON.

    `continuous` keeps one process alive and one recogniser per recorder session:
    the overlay is resident, so the microphone stays open and every utterance is
    reported, instead of tearing the audio stack down after each sentence.
    """
    # "vosk" streams live text and hands the finished sentence to whisper;
    # "whisper" drops the second recogniser entirely: no partials, ~100 MB less
    # memory, the same final transcript.
    engine = os.environ.get("NIMBUS_ASR_ENGINE", "vosk").strip().lower()
    if engine == "whisper":
        if whisper_model() is None:
            emit({"type": "error",
                  "message": "no speech engine: whisper is unavailable and vosk is disabled",
                  "hint": "install faster-whisper (scripts/setup-asr.sh) or use the vosk engine"})
            return
        model = None
    else:
        model, _ = load_model(lang)
    source = os.environ.get("NIMBUS_ASR_SOURCE")
    device = None
    if not source:
        device = ensure_input_source()
        if device is None:
            emit({"type": "error",
                  "message": "no microphone source (only monitor outputs are available)",
                  "hint": "connect or enable a microphone; typed input still works"})
            return
    emit({"type": "ready", "lang": lang,
          "model": (f"whisper-{WHISPER_MODEL}" if model is None
                    else os.path.basename(model_path(lang))),
          "source": source or device})
    if model is None:
        emit({"type": "info", "message": "vosk disabled; whisper transcribes each sentence"})

    def _terminate(_signum, _frame):
        reap_stale_recorders()
        restore_profile()
        raise SystemExit(0)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _terminate)
        except (ValueError, OSError):
            pass

    if source:
        # A recorded file has one utterance in it; continuous mode would wait for a
        # silence that never comes, so file sources stay single-shot.
        continuous = False
    loop_file = continuous and os.environ.get("NIMBUS_ASR_LOOP") == "1"
    try:
        while True:
            stream_source = (file_stream(source, loop=loop_file) if source
                             else mic_stream(device))
            _consume(stream_source, model, end_silence, continuous, source, lang)
            if not continuous:
                break
            emit({"type": "info", "message": "recorder ended, reopening the microphone"})
            time.sleep(0.6)
    except (KeyboardInterrupt, SystemExit):
        return
    except BrokenPipeError:
        return
    finally:
        restore_profile()


def _new_recognizer(model):
    """A recogniser that also reports how sure it was, word by word."""
    import vosk  # noqa: PLC0415 - imported here so --list works without the model

    recognizer = vosk.KaldiRecognizer(model, SAMPLE_RATE)
    recognizer.SetWords(True)
    return recognizer


def _confidence(words) -> float | None:
    """Mean per-word confidence of one result, or None if the model gave none."""
    values = [float(entry.get("conf", 0.0)) for entry in words or []
              if isinstance(entry, dict)]
    return round(sum(values) / len(values), 3) if values else None


def whisper_model():
    """Load the final-transcript model once; None when it is not available."""
    global _WHISPER, _WHISPER_TRIED
    with _WHISPER_LOCK:
        if _WHISPER is not None or _WHISPER_TRIED:
            return _WHISPER
        _WHISPER_TRIED = True
        # "off" keeps the fast vosk text: on a slow CPU whisper costs a second or
        # more per sentence, and some people prefer the instant answer.
        if WHISPER_MODEL.strip().lower() in ("off", "none", "false"):
            emit({"type": "info", "message": "whisper disabled; using the vosk text"})
            return None
        try:
            from faster_whisper import WhisperModel  # noqa: PLC0415 - optional dependency
        except Exception as exc:  # noqa: BLE001 - any import problem means "not installed"
            emit({"type": "info",
                  "message": f"whisper not installed ({exc}); using the vosk text"})
            return None
        try:
            os.makedirs(WHISPER_ROOT, exist_ok=True)
            started = time.monotonic()
            _WHISPER = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8",
                                    download_root=WHISPER_ROOT,
                                    cpu_threads=WHISPER_THREADS)
            emit({"type": "info",
                  "message": f"whisper {WHISPER_MODEL} ready in "
                             f"{int((time.monotonic() - started) * 1000)} ms"})
        except Exception as exc:  # noqa: BLE001 - never break voice input over this
            emit({"type": "info", "message": f"whisper unavailable ({exc})"})
            _WHISPER = None
        return _WHISPER


def whisper_text(pcm: bytes, lang: str):
    """Transcribe one finished utterance; (text, confidence) or None.

    `confidence` is the exponentiated mean log probability of the segments, which
    lands on the same 0..1 scale the daemon uses for the vosk word confidence.
    """
    model = whisper_model()
    if model is None or len(pcm) < SAMPLE_RATE * 2 * MIN_UTTERANCE_S:
        return None
    try:
        import math  # noqa: PLC0415 - only needed here
        import numpy as np  # noqa: PLC0415 - faster-whisper dependency

        audio = np.frombuffer(bytes(pcm), dtype="<i2").astype("float32") / 32768.0
        segments, _info = model.transcribe(
            audio, language=lang, beam_size=1,
            initial_prompt=prompt_for(lang),
            # Whisper writes whole sentences out of room noise when it is fed
            # silence, so both of its own guards stay on: a VAD pass in front and
            # the no-speech/log-probability thresholds.
            vad_filter=True, without_timestamps=True,
            condition_on_previous_text=False,
            # Deterministic and without the temperature fallback chain: a retry
            # loop would double the latency of exactly the hard sentences.
            temperature=0.0, compression_ratio_threshold=2.4,
            log_prob_threshold=-1.0, no_speech_threshold=0.6)
        pieces, logprobs = [], []
        for segment in segments:
            if float(getattr(segment, "no_speech_prob", 0.0)) > 0.6:
                continue
            text = (segment.text or "").strip()
            if text:
                pieces.append(text)
                logprobs.append(float(getattr(segment, "avg_logprob", -1.0)))
        text = " ".join(pieces).strip()
        for pattern, right in _TEXT_FIXES:
            text = pattern.sub(right, text)
        # Whisper ends every sentence with a period. For a command that period is
        # not part of the instruction ("Schreibe Hallo Welt in den Texteditor."),
        # and it made the app lookup look for a window called "Texteditor.".
        if text.endswith(".") and not text.endswith(".."):
            text = text[:-1].rstrip()
        if not text:
            # Deliberately an empty transcript, not None: None means "whisper
            # failed" and would fall back to the vosk guess this guard exists to
            # suppress.
            return "", 0.0
        confidence = max(0.0, min(1.0, math.exp(sum(logprobs) / len(logprobs))))
        return text, round(confidence, 3)
    except Exception as exc:  # noqa: BLE001 - fall back to the vosk text
        emit({"type": "info", "message": f"whisper failed ({exc}); using the vosk text"})
        return None


def _consume(stream_source, model, end_silence, continuous, source, lang="de"):
    """Read one recorder session and emit partials, finals and one end per utterance."""
    recognizer = _new_recognizer(model) if model is not None else None
    text, spoken, silence = "", False, 0.0
    spoken_s = 0.0          # seconds above the level threshold, not just "any"
    conf_total, conf_count = 0.0, 0
    streaming = False
    # The utterance audio itself, so Whisper can transcribe it again properly. A
    # short pre-roll keeps the first consonant of the sentence, which the level
    # threshold alone would throw away.
    pcm = bytearray()
    preroll = deque(maxlen=3)

    def confidence():
        return round(conf_total / conf_count, 3) if conf_count else None

    def finish():
        """Best transcript of the finished utterance: whisper, else vosk."""
        refined = whisper_text(bytes(pcm), lang) if pcm else None
        if refined is not None:
            return refined[0], refined[1], "whisper"
        return text, confidence(), "vosk"

    def emit_end():
        # Whisper needs a moment for the finished sentence; without this hint the
        # capsule would keep saying "listening" while nothing is listened to.
        emit({"type": "decoding"})
        said, conf, engine = finish()
        # Nothing intelligible: do not hand a phantom sentence to the planner.
        if not said.strip():
            emit({"type": "info", "message": "no speech recognised"})
            return
        emit({"type": "final", "text": said, "confidence": conf, "engine": engine})
        emit({"type": "end", "text": said, "confidence": conf, "engine": engine})

    for chunk in stream_source:
        if not streaming:
            streaming = True
            # "Listening" is only true once audio really flows: opening a Bluetooth
            # headset's microphone takes up to two seconds, and whoever speaks into
            # that window loses the first words of the sentence.
            emit({"type": "streaming", "source": source or "microphone"})
            # Warm the final-transcript model in the background so the first
            # sentence does not pay for loading it.
            threading.Thread(target=whisper_model, daemon=True).start()
        level = level_of(chunk)
        emit({"type": "level", "v": round(level, 3)})
        if level > SILENCE_RMS / 6000.0:
            silence = 0.0
            spoken = True
            spoken_s += len(chunk) / 2 / SAMPLE_RATE
        else:
            silence += CHUNK / 2 / SAMPLE_RATE
        if spoken:
            if preroll:
                pcm.extend(b"".join(preroll))
                preroll.clear()
            pcm.extend(chunk)
        else:
            preroll.append(chunk)
        if recognizer is not None:
            if recognizer.AcceptWaveform(chunk):
                result = json.loads(recognizer.Result())
                words = (result.get("text") or "").strip()
                if words:
                    text = f"{text} {words}".strip()
                    part = _confidence(result.get("result"))
                    if part is not None:
                        conf_total += part
                        conf_count += 1
                    emit({"type": "final", "text": text, "confidence": confidence()})
            else:
                partial = json.loads(recognizer.PartialResult()).get("partial", "").strip()
                if partial:
                    emit({"type": "partial", "text": (text + " " + partial).strip()})
        enough_audio = len(pcm) >= SAMPLE_RATE * 2 * MIN_UTTERANCE_S
        # A sentence the small vosk model did not transcribe at all still goes to
        # whisper: "spoken" is a level measurement, not a guess about words.
        # A sentence only ends when real speech happened: noise that flickers
        # over the threshold must not accumulate into an "utterance" for the
        # model to hallucinate about.
        if (spoken and silence >= end_silence and (text or enough_audio)
                and spoken_s >= MIN_SPEECH_S
                and pcm_rms(bytes(pcm)) >= MIN_UTTERANCE_RMS):
            emit_end()
            if not continuous:
                return
            recognizer = _new_recognizer(model) if model is not None else None
            text, spoken, silence = "", False, 0.0
            spoken_s = 0.0
            conf_total, conf_count = 0.0, 0
            pcm.clear()
        elif silence >= MAX_SILENCE_S:
            emit_end()
            if not continuous:
                return
            recognizer = _new_recognizer(model) if model is not None else None
            text, spoken, silence = "", False, 0.0
            spoken_s = 0.0
            conf_total, conf_count = 0.0, 0
            pcm.clear()
    if recognizer is not None:
        tail_result = json.loads(recognizer.FinalResult())
        tail = (tail_result.get("text") or "").strip()
        if tail:
            text = f"{text} {tail}".strip()
            part = _confidence(tail_result.get("result"))
            if part is not None:
                conf_total += part
                conf_count += 1
    emit_end()


def transcribe_file(path, lang):
    _model, recognizer = load_model(lang)
    with wave.open(path, "rb") as handle:
        if handle.getframerate() != SAMPLE_RATE or handle.getnchannels() != 1:
            emit({"type": "error",
                  "message": "expected a canonical 16 kHz mono WAV"})
            return 4
        while True:
            frames = handle.readframes(3200)
            if not frames:
                break
            recognizer.AcceptWaveform(frames)
    text = json.loads(recognizer.FinalResult()).get("text", "").strip()
    emit({"type": "result", "text": text, "lang": lang})
    return 0


def main():
    parser = argparse.ArgumentParser(description="Nimbus speech recognition")
    parser.add_argument("--lang", default="de", choices=sorted(MODELS))
    parser.add_argument("--file", default=None, help="transcribe one 16 kHz mono WAV")
    parser.add_argument("--end-silence", type=float, default=END_SILENCE_S)
    parser.add_argument("--source", default=None, help="capture device name")
    parser.add_argument("--list", action="store_true", help="report installed models")
    parser.add_argument("--restore-playback", action="store_true",
                        help="switch Bluetooth cards back to high-quality playback")
    parser.add_argument("--list-sources", action="store_true",
                        help="list capture devices and exit")
    parser.add_argument("--continuous", action="store_true",
                        help="keep one recogniser alive; report every utterance")
    parser.add_argument("--stream", action="store_true",
                        help="recognise the microphone (or $NIMBUS_ASR_SOURCE) until silence")
    args = parser.parse_args()

    if args.list:
        try:
            import faster_whisper  # noqa: F401,PLC0415 - availability probe only
            whisper_ok = True
        except Exception:  # noqa: BLE001 - "not installed" is a normal answer
            whisper_ok = False
        emit({"type": "models", "root": MODEL_ROOT,
              "chosen": {lang: os.path.basename(model_path(lang)) for lang in MODELS},
              "installed": {lang: any(os.path.isdir(os.path.join(MODEL_ROOT, name))
                                      for name in MODELS[lang]) for lang in MODELS},
              "whisper": {"available": whisper_ok, "model": WHISPER_MODEL,
                          "root": WHISPER_ROOT}})
        return 0
    if args.source:
        os.environ["NIMBUS_ASR_SOURCE_NAME"] = args.source
    if args.restore_playback:
        restore_playback_profile()
        return 0
    if args.list_sources:
        for name in list_sources():
            kind = "monitor" if ".monitor" in name else "input"
            print(f"{kind:8s} {name}")
        return 0
    if args.file:
        return transcribe_file(args.file, args.lang)
    stream(args.lang, args.end_silence, continuous=args.continuous)
    return 0


if __name__ == "__main__":
    sys.exit(main())
