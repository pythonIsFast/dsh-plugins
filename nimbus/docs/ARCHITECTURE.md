# Nimbus for Linux/X11 — architecture and interfaces

Status: living document. Owner: lead agent. English only.

## Product goal

A DSH bundle that gives Linux/X11 a voice-first desktop agent:
speak or type an instruction, watch the desktop being driven in real time by an
on-screen overlay that looks and moves like the reference, stop everything instantly.

Design tokens (see `overlay/overlay.py` and `docs/DETAIL.md`):
2026-11. Key facts used here:

- Input is speech **or** text, switchable inside one session; Nimbus starts acting
  while the sentence is still being spoken.
- The agent sees a live screen feed and clicks/types with the real cursor.
- Nimbus draws an overlay **on top of the screen** to show what it does, to
  annotate, and to answer with on-screen text. Colors of that overlay are
  user-changeable.
- Stop is immediate: on-screen stop button, **Escape twice**, or the same hotkey
  that started the session.
- Cursor speed is configurable; user input always wins over agent input.

## Runtime layout (three processes, one product)

```
+-------------------------------+        JSON lines over a UNIX socket
| DSH host plugin  (index.js)   |<---------------------------------------+
|  - Config, tools, lifecycle   |                                        |
|  - engine.mjs: plan + act     |------ state / steps / transcripts ---> |
|  - xdotool driver, IPC server |                                        |
+-------------------------------+                                        |
        | spawns, supervises                                  +----------+-----------+
        v                                                     | overlay/overlay.py   |
+-------------------------------+                             | GTK3 + cairo, X11    |
| python3 overlay process       |-----------------------------+  pills / steps /   |
|  - chrome window (pill)       |  submit, cancel, toggle     |  cursor / annotate  |
|  - cursor + annotation layer  |                             +---------------------+
|  - key grabs (hotkeys)        |
+-------------------------------+
        ^
        | spawns via `nimbus` CLI (same engine)
+-------------------------------+
| test harness (test/harness.py)|  Xephyr display, fixtures, assertions
+-------------------------------+
```

The overlay never executes desktop actions itself; it renders state and sends user
intent. The engine never draws; it acts and reports. That keeps the latency budget
clean: overlay input -> engine (local, ~ms) -> xdotool -> overlay update.

## Latency budget (measured, ms)

| Stage | Target | Instrumentation |
|---|---|---|
| key press -> overlay visible | < 40 | overlay logs `t0` at grab, `t1` first frame |
| submit -> first action | < 60 | engine step `parse` |
| per action | as fast as xdotool allows | engine per-step `ms` |
| action -> overlay step update | < 20 | socket write |

All steps are measured by the engine and printed by the CLI as JSON; the README
quotes real numbers from `test/results/`.

## Directory contract

| Path | Purpose |
|---|---|
| `package.json`, `cordis.patch.yml` | DSH bundle manifest and loader row |
| `index.js` | host plugin entry (`apply(ctx, config)`, exports tools) |
| `client.js` | Web client panel (status, typed instruction, stop) |
| `lib/engine.mjs` | intent planning + action execution, no DSH imports |
| `lib/driver.mjs` | xdotool/X11 primitives (launch, type, key, click, search window) |
| `lib/ipc.mjs` | UNIX socket server + client, newline-delimited JSON |
| `bin/nimbus.mjs` | CLI: `run`, `serve`, `overlay`, `status`, `stop` |
| `overlay/overlay.py` | GTK3 overlay process |
| `locale/{en,de}.json`, `icon.svg`, `docs/DETAIL.md` | DSH display metadata |

| `test/` | Xephyr harness, fixtures, screenshots, results |
| `README.md`, `PROGRESS.md` | user documentation and decision log |

## CLI contract (stable, used by tests and by the host plugin)

```
node bin/nimbus.mjs run --instruction "open settings" [--json] [--display :90]
  -> stdout JSON: {"ok":true,"instruction":"...","intent":"open_app",
                   "totalMs":412,"steps":[{"id":"resolve","label":"Resolve app",
                   "ms":3,"ok":true}, ...]}
node bin/nimbus.mjs serve --socket <path>     # IPC server used by overlay
node bin/nimbus.mjs overlay [--socket <path>] # start overlay only
```

Exit codes: 0 ok, 2 unsupported intent, 3 action failed, 130 cancelled.

## Overlay protocol (newline-delimited JSON over UNIX socket)

overlay -> host:

```
{"type":"hello","pid":123,"display":":90","caps":{"compositor":false}}
{"type":"submit","text":"open the calculator","source":"voice|text"}
{"type":"cancel","reason":"escape"|"hotkey"|"stop-button"}
{"type":"user-takeover"}
```

host -> overlay:

```
{"type":"state","state":"idle|listening|thinking|acting|done|error|cancelled",
 "transcript":"...","partial":"...","detail":"..."}
{"type":"plan","steps":[{"id":"a","label":"Open Files"}],"intent":"open_app"}
{"type":"step","id":"a","status":"running|ok|failed","ms":37}
{"type":"cursor","x":640,"y":400,"kind":"move|click|type"}
{"type":"annotate","shape":"rect|circle","x":..,"y":..,"w":..,"h":..,"label":"Click here"}
{"type":"say","text":"I could not find that app","ttlMs":4000}
```

Unknown types are ignored by both sides; the protocol is versioned by `hello`.

## Design tokens (from the reference)

`overlay/overlay.py` is the single source of truth for the measured values.

| Token | Value |
|---|---|
| `--sky-surface` | `#11161D` at 0.72 alpha (fallback opaque `#151A22`) |
| `--sky-surface-raised` | `#1B2431` |
| `--sky-stroke` | `rgba(255,255,255,0.14)` |
| `--sky-text` | `#F2F5F9` |
| `--sky-muted` | `#8A94A6` |
| `--sky-accent` | `#4C9BFF` |
| `--sky-accent-2` | `#8B5CF6` |
| `--sky-ok` | `#34D399` |
| `--sky-danger` | `#F87171` |
| font | Inter, 15px pill / 13px steps, sentence case |

## Decisions and their reasons

1. **Overlay is a separate Python/GTK3 process, not the Web UI.** The DSH Web GUI
   cannot paint above other applications' windows; X11 requires its own always-on-top
   window. GTK3 + cairo + PyGObject is present on the target system and needs no build.
2. **No full-screen dim.** The verified reference keeps the desktop at full brightness
   and only floats chrome: a top-centre command pill, step rows below it, annotations
   and a drawn cursor. This also removes the dependency on a compositing manager for
   the core look; translucency degrades to opaque when no compositor is present.
3. **Engine is plain Node ESM with no DSH imports** so the same code runs in the plugin,
   in the CLI, and in the test harness.
4. **Actions go through `xdotool`** (present on the target, scriptable, supports
   `windowactivate`/`type`/`key`/`mousemove`), with a persistent `xdotool -` session
   for the hot path.
5. **Fast local intents first, agent second.** Four intent families (open app, type
   text, web search, fill form) run deterministically in tens of milliseconds. Anything
   else escalates to the DSH agent through the `nimbus_run` tool, so the product stays
   usable when the fast path does not know an instruction.
6. **Speech** goes through DSH's own `speechToText` service when a provider is
   configured; the overlay records 16 kHz mono PCM and the host transcribes. If no
   provider is available the overlay falls back to typed input and says so.
7. **Workspace location.** The sandbox allows writes only inside this workspace, so the
   bundle is developed at `System-Doku/nimbus/` and installed from there with
   `plugin_manager install_bundle` (a local installation links the directory).
