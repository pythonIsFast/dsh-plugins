# Nimbus

Nimbus turns one typed or spoken sentence into real desktop actions on
Linux/X11. A GTK3 overlay floats above every window, shows the instruction as it
is understood, lists every step with its measured latency, and draws Nimbus's
cursor dot and annotations while the desktop is being driven. Everything runs
locally; the only network traffic is what you ask for, such as opening a web
search.

The look follows a deliberate design language: a
light-cyan capsule at the top centre of the screen with near-black text, a
six-lobed cloud that grows out of its bottom edge while listening, the single
hard-black Stop dot, green numbered step pills, white narration bubbles - and
nothing dimmed.

## Three ways to start an instruction

- **Hotkey, spoken.** Press `Alt+Shift+space` and speak (`Win+Shift+Space` belongs to GNOME's input switching). The overlay listens,
  recognises German or English locally (Vosk, offline), and submits the sentence
  when you pause. It starts acting while you are still speaking.
- **Hotkey, typed.** Click the capsule or press the hotkey and type; `Enter`
  submits. No microphone involved.
- **Through DSH.** `/nimbus <instruction>` in a session, or just ask the agent -
  it can call `nimbus_run`, `nimbus_stop`, `nimbus_status` and `nimbus_show`
  (narration, annotation, cursor).
- **The switch in the composer.** A real on/off button at the left of the
  composer tool row. Off is the default: nothing listens, no capsule is on screen
  and a Bluetooth headset stays on high-quality playback.

With `planner: llm` (default) every sentence is planned by the configured DSH
model: it returns a small JSON plan plus an optional reply, which is why Nimbus
understands sentences the built-in patterns do not. A deterministic pattern
planner remains as the fallback when no model answers.

Stop is always immediate: `Escape` twice within 700 ms, the start hotkey again,
or clicking the black Stop dot. While listening a single `Escape` only ends
listening.

## What it changes on this machine

- The DSH host plugin starts one local daemon. That daemon supervises the overlay
  process (`python3` + GTK3 on your X11 display) and owns the global hotkey.
  Stopping DSH or disabling the bundle stops both; nothing is left running.
- Desktop actions run through `xdotool`: launching applications from the
  freedesktop `.desktop` database, focusing windows, typing text, pressing keys,
  moving and clicking the real pointer. Everything happens in your session with
  your permissions - the daemon is not sandboxed.
- Speech is recorded from the default PulseAudio source. Two local models run on
  it: Vosk transcribes live while you speak (the capsule shows that text) and finds
  the end of the sentence, then Whisper (`faster-whisper`, int8 on the CPU)
  transcribes the recorded utterance again. Vosk decides *when* you are done,
  Whisper decides *what* you said - on a Bluetooth headset that is the difference
  between "schreibe hallo welt in dient tech editieren" and "Schreibe Hallo Welt in
  den Texteditor." Both live under `~/.local/share/nimbus`. No audio leaves the
  machine. The
  largest installed model for the language wins (`vosk-model-de-0.21` before
  `vosk-model-small-de-0.15`), so a better download is just an `unzip`. Whisper is
  `small` by default (~480 MB, fetched once, ~1.0 s to load, ~1.3 s per sentence);
  `NIMBUS_WHISPER_MODEL=base` is 3x faster at slightly lower accuracy, and without
  `faster-whisper` installed the Vosk text is used, so voice input never depends on
  it.
- The states the capsule shows during voice input: `Mikrofon …` (arming, the
  headset profile is still opening), `Hört zu …` (audio is really streaming),
  `Verstehe …` (the finished sentence is being transcribed) and then the plan.
- The recogniser runs in continuous mode and reports its own mean word confidence.
  The capsule only says "Hört zu …" once audio really streams ("Mikrofon …" while
  a Bluetooth headset profile is still opening), and the confidence travels with
  the sentence to the planner: a sentence the recogniser hardly understood makes
  the model ask back instead of acting on a wrong transcript. Below 45 % mean
  confidence Nimbus asks for a repeat without planning at all.
- A new instruction is planned by the model and the *planning* time is reported
  separately from the *execution* time; a plan without steps says "keine Aktion"
  instead of looking like a 0 ms execution.
- No files outside the DSH profile and `~/.local/share/nimbus` are written, no
  service or autostart entry is installed.
- A global `Escape` grab is held while the capsule is open, so the application
  underneath does not see `Escape` during that time.

## What it understands

Opening applications, typing into the focused or a named window, web searches
(DuckDuckGo, Google, Bing, Ecosia), filling and submitting a form by Tab order,
clicks at coordinates, key combinations and scrolling - in German and English.
Anything else is reported as unsupported instead of guessed; the DSH agent then
takes over with its own tools and can still narrate through the overlay.

## Measured speed

Median of three consecutive runs on a 1280×800 test display, measured by the
engine: open an application 105 ms, type a sentence into the editor 111 ms, web
search 122 ms, fill and submit a four-field form 253 ms, stop via hotkey ~200 ms.
Voice adds the speaking time itself; the action starts ~0.9 s after you stop
talking.

## The planner sees the screen

- Every instruction is planned by the model. Since the sentence alone cannot
  resolve "the best offer" or "the button on the right", the daemon captures the
  whole screen (`import -window root`), scales it to `visionWidth` (1600 px by
  default) and sends it with the sentence. The plugin stores the picture as a
  durable image attachment - the `llm` service only accepts images as attachment
  references - and adds it to the request as an image block.
- The prompt states the image size and asks for `click` coordinates *in image
  pixels*; `lib/vision.mjs` scales them back to screen pixels before the engine
  clicks. Everything else in the plan (typing, keys, scrolling, apps) needs no
  conversion.
- The capsule is visible in the picture; the prompt tells the model that the top
  edge is Nimbus's own UI and to ignore it, which is cheaper than hiding and
  re-showing the capsule for every screenshot.
- Vision is a convenience, never a precondition: without ImageMagick, without a
  screenshot or with `vision: false` the planner works from text (plus
  recognition confidence and the previous instruction) exactly as before.
- Privacy: the screenshot leaves the machine and goes to whichever model the
  profile selects. That is the trade for pointing at things; `vision: false`
  turns it off.

## Requirements and limits

X11 session, `xdotool`, Python 3 with GTK 3 bindings, `python3-venv`, and a
compositing desktop for translucency, shadows and the annotation layer (without
one the capsule is drawn opaque and shaped). On a compositing server the overlay
windows must stay **unshaped** - `shape_combine_region(cairo.Region())` does not
clear a shape, it sets an empty one and the window vanishes (`xwininfo -shape`
then reports `0x0+0+0`); `shape_combine_region(None)` is the call that unsets it.
Native Wayland is not supported. The
overlay only exists while DSH runs. The fast path has no vision, so forms depend
on the Tab order and ordinary widgets; a page that pre-focuses a field needs one
Tab less. Speech uses small offline models: good for commands, weaker for long
dictation. There is no pause-on-user-input, no tray icon and no DSH Web panel.

Install with `scripts/install.sh`, verify with `node bin/nimbus.mjs doctor`.
Configuration lives in this bundle's `config` (hotkey, language, browser command,
step pills, autostart).
