# dsh-plugins

Plugins for [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) — the harness
this repository is built for. Each directory is one self-contained plugin bundle
that adds tools, commands, a client UI part or a background process to DSH.

| Plugin | What it does | Directory |
|---|---|---|
| **Nimbus** | Voice-first desktop agent for Linux: speak or type a sentence, Nimbus opens apps, types, searches, clicks and scrolls — with an always-on-top overlay that shows every step. Runs an LLM planner, a local speech recogniser and a screenshot-based vision planner. Full feature set on X11; on GNOME Wayland input works through `uinput` and window control/screenshots come from a bundled GNOME Shell extension. | [`nimbus/`](nimbus/README.md) |

More plugins are planned; the layout stays one directory per bundle.

## Install a plugin

DSH profiles load bundles from a local path. For a plugin in this repository:

```bash
cd dsh-plugins/nimbus
scripts/install.sh            # links the bundle into the DSH profile
scripts/setup-asr.sh          # optional: offline speech (Vosk + Whisper)
```

The installer is idempotent: it adds the directory as a profile dependency and
selects the bundle, with a backup of the profile file. Afterwards restart DSH (or
toggle the bundle in DSH's plugin manager) so the profile picks it up. The official
path without a script is DSH → Plugins → Add plugin → this directory.

Every plugin documents its own requirements, configuration keys and tests in its
own `README.md` — see [nimbus/README.md](nimbus/README.md).

## Requirements

- Linux with an X11 session (full feature set) or a GNOME Wayland session (input
  through `uinput`, window control and screenshots through the bundled GNOME Shell
  extension)
- DeepSeek Harness with the profile that should load the bundle
- The per-plugin requirements listed in each plugin's README

## License

MIT — see [LICENSE](LICENSE). Each plugin may state additional notes about
third-party components (models, libraries) in its own README.
