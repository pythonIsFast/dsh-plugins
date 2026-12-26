# Nimbus for Linux/X11

A DeepSeek Harness plugin that turns a spoken or typed sentence into real desktop
actions on Linux/X11 and shows every step in an overlay above all windows.

Speak or type, and Nimbus opens applications, types into the window you mean,
searches the web, fills and submits a form, clicks, scrolls and presses keys. The
overlay is a light-cyan capsule at the top centre of the screen with a black Stop
dot, a six-lobed cloud that grows out of the capsule while it listens, white
narration bubbles and Nimbus's own black cursor dot. Nothing is dimmed: the
desktop stays exactly as you left it.

```
        ╭──────────────────────────────────────────╮
        │  ▁▃▅  open the calculator …          ◉ │   ← capsule, top centre
        ╰────────────────────┬─────────────────────╯
                        ☁  ← blob, grows out of the capsule
    ╭───────────────────────╮
    │ 1. Find the app       │   ← green step pill, reference column
    ╰───────────────────────╯
    ╭──────────────────────────────────────────────╮
    │ Opened the calculator in 88 ms              │   ← white narration bubble
    ╰──────────────────────────────────────────────╯
```

## Requirements

| Item | Why |
|---|---|
| X11 session, or Wayland with `uinput` | Typing and clicking go through XTEST on X11 and through `/dev/uinput` on Wayland. Window control and screenshots additionally need the GNOME helper extension - see [`docs/WAYLAND.md`](docs/WAYLAND.md) |
| `xdotool` | All input and window handling (`sudo apt install xdotool`) |
| ImageMagick (`import`) | Screenshot for the vision planner (`sudo apt install imagemagick`). Without it the planner works from text only |
| Python 3 + PyGObject + GTK 3 | The overlay process (`sudo apt install python3-gi gir1.2-gtk-3.0`) |
| `python3-venv` | Private environment for the offline speech recogniser |
| A compositing desktop (GNOME, KDE, XFCE with a compositor) | Translucency, soft shadow, glow, the annotation layer. Without one the capsule is still usable: it is drawn opaque and shaped instead |
| ~50 MB per speech language | Vosk model for the live text, downloaded once. A bigger Vosk model placed next to it in `~/.local/share/nimbus/models/` is preferred automatically |
| ~480 MB for the final transcript | Whisper `small` (int8, CPU), fetched on first use into `~/.local/share/nimbus/whisper`. `NIMBUS_WHISPER_MODEL=base` halves the latency and the RAM at some accuracy |

## Install

```bash
cd /path/to/nimbus
scripts/install.sh
```

That single command checks the prerequisites, adds the bundle to the running DSH
profile, selects it in `dsh.profile.bundles`, and installs the offline speech
recogniser (German and English by default). It backs the profile manifest up as
`package.json.bak-nimbus`.

The official DSH path does the same two profile writes:
**DSH → Plugins → Add plugin → local directory**. Either way, DSH then shows the
row *Nimbus* and loads `index.js`.

After installing, restart DSH once (or call `/nimbus status`). The plugin starts
one daemon which keeps the overlay process (hidden until used) and the global
hotkey for as long as DSH runs.

## Use

| Gesture | Result |
|---|---|
| **Nimbus switch in the composer** (bottom left, next to the preset control) | the real on/off: on = capsule listens, off = capsule gone, microphone released, headset back on A2DP |
| `Alt+Shift+space` (Win+Shift+Space is taken by GNOME) | same on/off from the keyboard |
| Type into the capsule, `Enter` | submit a typed instruction - no microphone involved |
| Click the mic glyph | start / stop listening |
| `Escape` | while listening: stop listening. A second `Escape` within 700 ms stops the task |
| `Escape` twice, or the black Stop dot | stop immediately (the reference's stop gesture) |
| `/nimbus <instruction>` in a DSH session | run an instruction and print the measured plan |
| `/nimbus stop`, `/nimbus status` | cancel / report |

The agent-facing tools are `nimbus_run`, `nimbus_stop`, `nimbus_status` and
`nimbus_show` (narration bubble, annotation, cursor). Asking the agent in plain
language works too, because the model can call those tools itself.

### How a sentence becomes an action

With `planner: llm` (default) the recognised sentence goes to the DSH model, which
answers with a small JSON plan (`open_app`, `type_text`, `web_search`, `fill_form`,
`click`, `key`, `scroll`, `wait`) plus an optional spoken-style reply. The engine
executes the plan step by step and shows every step as a numbered pill.

```
[nimbus] planner answered in 542 ms
{"say":"Ich öffne den Texteditor.","steps":[{"action":"open_app","app":"texteditor"}]}
```

Measured: 0.5–1.1 s for one to three steps on the configured model with
`reasoningEffort: low`. Chat is answered without acting ("wie geht es dir" → a
reply, no steps). If no model answers within 20 s, the deterministic patterns
below take over.

### Instructions the pattern fallback understands (German and English)

| Intent | Examples |
|---|---|
| open a program | `open the text editor` · `öffne den Rechner` · `starte Firefox` |
| type text | `type Hello world into the text editor` · `schreibe Hallo Welt in den Texteditor` |
| web search | `search the web for xdotool` · `suche nach xdotool Handbuch` (DuckDuckGo, Google, Bing, Ecosia) |
| fill a form | `fill the form with name: Anna, email: anna@example.com` · `fülle das Formular aus: Vorname: Anna, E-Mail: …` |
| others | `click 640 400` · `press ctrl+l` · `scroll down` |

Anything else returns `intent: unsupported` with a reason instead of guessing; the
DSH agent then takes over with its own tools and can still use `nimbus_show` to
narrate or point at the screen.

## Measured speed

Median of the three consecutive release runs
(`test/results/*-release/`), measured by the engine itself on a 1280×800 Xephyr
display:

| Scenario | Engine total | Per step (examples) |
|---|---|---|
| open the text editor | **88-122 ms** (325 ms on a busy machine) | resolve 17 ms · launch 6 ms · wait for window 60-190 ms |
| type a German sentence into the editor | **111 ms** | focus 18-44 ms · type 6 ms |
| search the web for a phrase | **122 ms** | build URL 0.1 ms · hand to browser 108 ms |
| fill and submit a 4-field form | **300-334 ms** | focus 18 ms · 4 × (Tab + type) 37-85 ms · submit 24-37 ms |
| stop with the hotkey | **200-240 ms** | cancellation observed before the next step |
| German voice instruction | **~2.4 s** after the sentence ends (0.9 s end silence + ~1.3 s Whisper + ~0.2 s screenshot) | Vosk transcribes live while you speak; Whisper transcribes the finished sentence again for accuracy |
| “click the best offer” on a page | **~1 s** planning on top of that | the model sees a screenshot and answers with image coordinates, which are scaled back to screen pixels |

The spread is the target application's own reaction time, not the engine: the
same build produced 88 ms and 325 ms for "open the text editor" depending on
whether the editor had a warm start and the machine was busy.

Where the time goes: the capsule appears in one frame, the planner is
synchronous, and a step is one `xdotool` process. The slowest parts are the
application's own start-up and the app's reaction to a click - not the overlay.

### What it looks like

Design change after user feedback: the overlay is now **one capsule surface** at
the top (command row + a message row for status and reply), with the cyan cloud
floating **above** it, and **no** green step pills over the desktop. Motion: soft
glow, a light sweep while it works, a rotating spinner for the running step, a
breathing cloud and a short ring on every state change.

![The capsule surface with the cloud above it](docs/screenshots/01-listening.png)

Captured with `python3 test/capture_overlay.py` on the throwaway Xephyr display.
That display has no compositing manager, so the capsule renders opaque and the
annotation layer is shaped instead of blended; on a real GNOME/KDE session the
capsule is translucent with a soft shadow and the annotations blend over the app.
The capsule colours were pixel-checked against the reference: `#71DAFD` … `#99E4FE`
measured, `#70DAFD` … `#9EE5FE` in the specification.

## Configuration

The row's `config` in the profile patch (`cordis.patch.yml`):

| Key | Default | Meaning |
|---|---|---|
| `hotkey` | `Alt+Shift+space` | global toggle accelerator (X11 keysym syntax). If another client already owns it, the overlay falls back to `Control+Alt+space` and then `Super+Shift+d`, and reports which one it holds |
| `escapeDoubleMs` | `700` | window for the double-Escape stop |
| `cursorSpeed` | `1` | reserved for the drawn cursor animation |
| `language` | `de` | speech recogniser language (`de`, `en`) |
| `browserCommand` | `""` | command to prefix the URL with; empty uses the default browser |
| `showSteps` | `true` | show the numbered step pills |
| `overlayAutoStart` | `true` | start the daemon with the plugin |
| `alwaysListen` | `false` | `true` keeps the capsule listening from DSH start; the default starts silent until the composer switch or the hotkey turns it on |
| `planner` | `llm` | `llm` lets the model plan every sentence; `fast` uses only the deterministic patterns |
| `plannerProvider` / `plannerModel` | `""` | empty uses the DSH default model |
| `plannerEffort` | `""` | empty picks `low` when the model supports it, which keeps plans around half a second |
| `vision` | `true` | send a downscaled screenshot of the whole screen with every instruction, so the model can point at things (“klicke auf das beste Angebot”). The picture goes to the model provider - set `false` to plan from text only |
| `visionWidth` | `1600` | width the screenshot is scaled to; the model answers in those pixels and Nimbus scales the click back to the screen |
| — | `~/.config/nimbus/speech-vocabulary.txt` | words the recogniser should spell correctly: product names, app names, your colleagues. One term per line, `#` for comments. They go into the model's prompt, so “ChatGPT” stops arriving as “Chansgpt” |

## Troubleshooting

```bash
node bin/nimbus.mjs doctor     # prerequisites, models, daemon
node bin/nimbus.mjs status     # daemon, overlay, language, last run
node bin/nimbus.mjs plan "öffne den Rechner"   # how an instruction parses
node bin/nimbus.mjs run --json "open the text editor"   # no daemon, raw timing
tail -f "${XDG_RUNTIME_DIR:-$HOME/.cache}/nimbus/daemon.log"
```

- *Nothing appears on the hotkey*: run `python3 test/probe_hotkey.py` - a grab
  that GNOME or IBus already owns fails silently at the X level. Stock GNOME owns
  `<Shift><Super>space` (previous input source) and IBus owns `Control+space`, so
  neither is a usable default; `Alt+Shift+space` is. `nimbus status` prints the
  hotkey that is actually held.
- *"Voice input unavailable"* in the overlay: run `scripts/setup-asr.sh`.
- *Typed text lands in the wrong window*: name the target
  (`… in den Texteditor`); without a target Nimbus types into the window you used
  last.
- *A code change in this bundle does nothing*: the overlay process is a child of
  the daemon and does not hot-reload. Toggle the plugin row off and on in
  **Plugins**, or restart DSH - `set_plugin` on an already-enabled row recomposes
  but keeps the running daemon.

## Honest limitations

Read this before judging the result; it is the complete list of what is missing.

1. **Wayland is second class.** Typing and clicking work there through
   `/dev/uinput`, but window focus and screenshots need the GNOME helper
   extension, the overlay is not guaranteed to stay above every window, and
   Xwayland windows are only addressed approximately. Setup and the full list:
   [`docs/WAYLAND.md`](docs/WAYLAND.md).
2. **The model sees pixels, not the DOM.** The planner gets a screenshot, so it
   can point at a button and click it - but it cannot read hidden structure:
   form filling still walks the Tab order and submits with `Enter`, a page that
   pre-focuses a field needs one Tab less, and custom widgets (date pickers, rich
   selects) stay out of scope. Clicks are a guess at coordinates: they land on
   what the screenshot showed, not on what the page would call the element.
   Without ImageMagick or with `vision: false` there is no picture at all.
3. **Four intents plus primitives.** Everything else is reported as unsupported
   rather than guessed.
4. **Speech runs locally.** Two models do the work: Vosk streams the live text
   (~50 MB) and Whisper re-transcribes the finished sentence (`small`, ~480 MB,
   int8 on the CPU) - much better on a headset microphone, but long dictation is
   still weaker than a cloud model. Recognition happens while you speak, the
   action starts when you pause (~0.9 s of silence plus ~1.3 s Whisper). There is
   no cloud fallback for audio: DSH's own
   `speechToText` service is not enabled in this profile and is not used.
5. **User-input preemption is missing.** The reference pauses when you move the
   mouse; this build only stops on `Escape`, the hotkey or the Stop dot.
6. **The overlay is not a standalone app.** It lives in the plugin's daemon, so
   it exists only while DSH runs. There is no tray icon, no dock icon and no
   drag-to-corner.
7. **Overlay chrome text is English** (`Control computer`, `Press Escape twice to
   stop`), like the reference; the DSH metadata and its descriptions are English
   and German.
8. **Annotations, ripples and the cursor layer need a compositing manager.** They
   are skipped on a bare X server, where the capsule is drawn opaque and shaped;
   the capsule height is 5.8 % of the screen height and the pill auto-sizes, but
   the "gooey" capsule-to-blob morph is an approximation with a neck path, not a
   real metaball filter.
9. **The daemon runs with your privileges**, unsandboxed, and types into whatever
   window has focus. That is inherent to a desktop agent: there is no per-app
   permission prompt.
10. **A global `Escape` grab is held while the capsule is open**, so the
    application underneath does not see `Escape` during that time. The reference
    has the same trade-off.
11. **No DSH Web panel.** A panel in the chat composer was prototyped and dropped:
    the overlay is the product's surface, and shipping an unverified React half
    would have risked the whole Web UI. The plan and the measurements are printed
    by the CLI and the `/nimbus` command instead.
12. **Only verified on this machine** (Zorin OS 18.2, GNOME X11, 1280×800 test
    display): other distributions, multi-monitor layouts (the overlay uses the
    primary monitor), HiDPI scaling and non-GTK themes are untested.

## How it works

```
DSH host plugin (index.js)      tools · /nimbus command · daemon lifecycle
        │ spawns and supervises
        ▼
bin/nimbus.mjs serve           socket + overlay supervisor + speech worker
        │                                   ▲
        │ state / plan / step / cursor      │ submit / cancel / listen
        ▼                                   │
overlay/overlay.py              GTK3 + cairo, always on top, X11 key grabs
        │ xdotool
        ▼
your desktop
```

`lib/engine.mjs` holds the planner and the measured steps and has no DSH import,
so the plugin, the CLI and the test harness run exactly the same code. Details in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and
[`docs/DETAIL.md`](docs/DETAIL.md).

## Testing

```bash
python3 test/run_tests.py --list
python3 test/run_tests.py --scenario all --repeat 3     # the acceptance list
python3 test/run_tests.py --scenario type_text --repeat 1 --verbose
python3 test/run_tests.py --online --scenario web_search
```

The harness starts its own Xephyr display (nested inside the real one), starts the
real daemon, and asserts on real desktop state: the mapped window, the clipboard
content of the editor, the browser window title, the submitted form values, and
the cancellation after the hotkey. Screenshots and `SUMMARY.md` land in
`test/results/<timestamp>-<label>/`. It needs `test/venv` (Vosk) only for the
voice scenario; `scripts/setup-asr.sh` creates the same environment.

## Repository layout

| Path | Contents |
|---|---|
| `index.js` | host plugin: tools, `/nimbus` command, daemon lifecycle |
| `lib/engine.mjs`, `lib/driver.mjs`, `lib/ipc.mjs` | planner, X11 driver, socket protocol |
| `bin/nimbus.mjs` | CLI and daemon (`serve`, `run`, `send`, `status`, `toggle`, `stop`, `asr`, `doctor`) |
| `overlay/overlay.py`, `overlay/asr.py` | GTK3 overlay and the offline recogniser |
| `test/` | Xephyr acceptance harness, fixtures, results |
| `docs/` | architecture and the bundle's detail page |
| `docs/WAYLAND.md` | what works under Wayland, and the setup steps |
| `scripts/` | `install.sh`, `setup-asr.sh` |

## Credits

Built on [DeepSeek Harness](https://github.com/deepseek-ai), GTK3/cairo, XTest via
`xdotool`, [Vosk](https://alphacephei.com/vosk/) for the live transcript and
[Whisper](https://github.com/SYSTRAN/faster-whisper) for the final one. The overlay
palette and the capsule/cloud shapes are this project's own; the visual direction
was inspired by the recent wave of desktop-agent demos.
