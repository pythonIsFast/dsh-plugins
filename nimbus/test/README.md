# Test harness

Everything here drives the real product: `bin/nimbus.mjs serve`, the GTK overlay
and the engine that the plugin uses. Nothing is mocked; the assertions read the
actual desktop state.

```bash
python3 test/run_tests.py --list
python3 test/run_tests.py --scenario all --repeat 3        # acceptance list
python3 test/run_tests.py --scenario fill_form --repeat 1 --verbose
python3 test/run_tests.py --online --scenario web_search   # DuckDuckGo instead of the fixture
```

Each run starts its own `Xephyr` display (nested inside the real one, default
`:110`, never the live session), starts a daemon on it, runs the scenario, and
writes screenshots, `result.json` and `SUMMARY.md` into
`test/results/<timestamp>-<label>/`. The display and every process it started are
torn down afterwards, also on failure.

## What each scenario proves

| Scenario | Assertion (real state, not log output) |
|---|---|
| `open_program` | a `gnome-text-editor` window is mapped with a usable size after the instruction |
| `type_text` | the sentence is in the editor: select-all + copy, then read the X clipboard |
| `web_search` | the browser window title carries the search phrase (local fixture, or DuckDuckGo with `--online`) |
| `fill_form` | the fixture page submits and its title contains the spoken field values |
| `stop_hotkey` | a running instruction is cancelled after the hotkey, and the stop is observed within the harness timeout |
| `voice` | a recorded German WAV (`fixtures/audio/`) is fed to the recogniser; the resulting instruction opens the editor |
| `overlay` | screenshots of the listening, working and finished overlay states |

## Environment quirks worth knowing

- There is no window manager inside Xephyr, so windows are raised and focused with
  `xdotool` explicitly, and the overlay re-raises itself. `xdotool
  getactivewindow` does not work there; the engine uses `getwindowfocus`.
- There is no compositing manager inside Xephyr, so the overlay uses its opaque,
  shaped fallback: no soft shadow, no translucency, and the annotation layer is
  skipped. That is expected and documented in the README.
- `/tmp` is private per shell call in the development sandbox, therefore all
  scripts write into the workspace.
- `test/venv` + `test/models` hold the Vosk runtime and the German model used by
  the `voice` scenario; `scripts/setup-asr.sh` recreates both.
