/* Nimbus Helper — GNOME Shell 45+ extension (ESM).
 *
 * Runs inside GNOME Shell and exposes what a normal program is not allowed to
 * do under Wayland: list/focus windows, capture the screen, receive a toggle
 * from a Shell-owned keybinding, and draw the agent's capsule (see
 * overlayActor.js) as a chrome actor instead of a GTK window.
 *
 * Session bus: name org.nimbus.Helper, object /org/nimbus/Helper,
 * interface org.nimbus.Helper1.
 *
 * All handlers are short and synchronous except Screenshot(), which is
 * asynchronous by nature (Shell.Screenshot) and therefore uses the
 * "ScreenshotAsync" convention of Gio.DBusExportedObject: it replies later
 * instead of blocking the Shell's main loop. Overlay() only touches actors and
 * integer state, so it stays synchronous.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import NimbusOverlay from './overlayActor.js';

const BUS_NAME = 'org.nimbus.Helper';
const OBJECT_PATH = '/org/nimbus/Helper';
const SCHEMA_ID = 'org.gnome.shell.extensions.nimbus-helper';
const KEYBINDING = 'toggle-nimbus';
const SCREENSHOT_TIMEOUT_MS = 3000;

const IFACE_XML = `
<node>
  <interface name="org.nimbus.Helper1">
    <method name="ListWindows">
      <arg type="s" direction="out" name="windows"/>
    </method>
    <method name="ActiveWindow">
      <arg type="s" direction="out" name="window"/>
    </method>
    <method name="FocusWindow">
      <arg type="u" direction="in" name="id"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <method name="Screenshot">
      <arg type="s" direction="out" name="png_base64"/>
    </method>
    <method name="Overlay">
      <arg type="s" direction="in" name="state"/>
      <arg type="s" direction="in" name="transcript"/>
      <arg type="s" direction="in" name="detail"/>
    </method>
    <method name="HideOverlay"/>
    <method name="Toggle"/>
    <signal name="Toggle"/>
  </interface>
</node>`;

export default class NimbusHelperExtension extends Extension {
    enable() {
        this._dbus = null;
        this._nameId = 0;
        this._overlay = null;
        this._settings = null;
        this._windowTypes = [
            Meta.WindowType.NORMAL,
            Meta.WindowType.DIALOG,
            Meta.WindowType.MODAL_DIALOG,
        ];

        // The capsule is drawn by the Shell: a GTK window is not reliably the
        // topmost surface under Wayland. Failures here must not stop the rest
        // of the helper (window list, screenshot, hotkey) from working.
        try {
            this._overlay = new NimbusOverlay();
        } catch (e) {
            console.error(`[nimbus-helper] creating the overlay failed: ${e}`);
            this._overlay = null;
        }

        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
        this._nameId = Gio.bus_own_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            connection => {
                try {
                    this._dbus.export(connection, OBJECT_PATH);
                } catch (e) {
                    console.error(`[nimbus-helper] exporting ${OBJECT_PATH} failed: ${e}`);
                }
            },
            null,
            () => console.error(`[nimbus-helper] could not own ${BUS_NAME} on the session bus`));

        this._enableKeybinding();
    }

    disable() {
        try {
            this._overlay?.destroy();
        } catch (e) {
            console.error(`[nimbus-helper] destroying the overlay failed: ${e}`);
        }
        this._overlay = null;

        try {
            Main.wm.removeKeybinding(KEYBINDING);
        } catch (e) {
            console.error(`[nimbus-helper] removeKeybinding failed: ${e}`);
        }
        this._settings = null;

        try {
            this._dbus?.unexport();
        } catch (e) {
            console.error(`[nimbus-helper] unexport failed: ${e}`);
        }
        this._dbus = null;

        if (this._nameId) {
            try {
                Gio.bus_unown_name(this._nameId);
            } catch (e) {
                console.error(`[nimbus-helper] bus_unown_name failed: ${e}`);
            }
            this._nameId = 0;
        }
    }

    /* ---------------------------------------------------------------- hotkey */

    _enableKeybinding() {
        // metadata.json carries no "settings-schema", so the schema is loaded
        // from the installed extension directory (install.sh compiles it there).
        let schema = null;
        try {
            const dir = GLib.build_filenamev([this.path, 'schemas']);
            const source = Gio.SettingsSchemaSource.new_from_directory(
                dir, Gio.SettingsSchemaSource.get_default(), false);
            schema = source.lookup(SCHEMA_ID, true);
        } catch (e) {
            console.error(`[nimbus-helper] loading schema failed: ${e}`);
        }

        if (!schema) {
            console.error('[nimbus-helper] schema not found, hotkey disabled (run install.sh again)');
            return;
        }

        try {
            this._settings = new Gio.Settings({settings_schema: schema});
            Main.wm.addKeybinding(
                KEYBINDING,
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.ALL,
                () => this._emitToggle());
        } catch (e) {
            console.error(`[nimbus-helper] addKeybinding failed: ${e}`);
            this._settings = null;
        }
    }

    _emitToggle() {
        try {
            this._dbus?.emit_signal('Toggle', null);
        } catch (e) {
            console.error(`[nimbus-helper] emitting Toggle failed: ${e}`);
        }
    }

    /* ------------------------------------------------------ D-Bus methods */

    ListWindows() {
        const windows = [];
        try {
            for (const actor of this._windowActors()) {
                const win = actor?.meta_window;
                if (!win)
                    continue;
                try {
                    if (!this._windowTypes.includes(win.get_window_type()))
                        continue;
                    windows.push(this._info(win));
                } catch (e) {
                    console.error(`[nimbus-helper] skipping window: ${e}`);
                }
            }
        } catch (e) {
            console.error(`[nimbus-helper] ListWindows failed: ${e}`);
        }
        return JSON.stringify(windows);
    }

    ActiveWindow() {
        try {
            const win = this._focusWindow();
            if (!win || !this._windowTypes.includes(win.get_window_type()))
                return '{}';
            const {id, title, class: wmClass} = this._info(win);
            return JSON.stringify({id, title, class: wmClass});
        } catch (e) {
            console.error(`[nimbus-helper] ActiveWindow failed: ${e}`);
            return '{}';
        }
    }

    FocusWindow(id) {
        try {
            for (const actor of this._windowActors()) {
                const win = actor?.meta_window;
                if (!win || win.get_id() !== id)
                    continue;
                if (win.minimized)
                    win.unminimize();
                win.activate(global.get_current_time());
                return true;
            }
        } catch (e) {
            console.error(`[nimbus-helper] FocusWindow(${id}) failed: ${e}`);
        }
        return false;
    }

    Toggle() {
        this._emitToggle();
    }

    /* Overlay(state, transcript, detail): show or update the capsule that the
     * Shell draws. Known states are listed in overlayActor.js
     * (arming, listening, decoding, thinking, acting, done, error, cancelled,
     * hide). Unknown states are logged and ignored instead of throwing. */
    Overlay(state, transcript, detail) {
        try {
            const options = {
                transcript: typeof transcript === 'string' ? transcript : '',
                detail: typeof detail === 'string' ? detail : '',
            };
            this._overlay?.setState(String(state ?? ''), options);
        } catch (e) {
            console.error(`[nimbus-helper] Overlay(${state}) failed: ${e}`);
        }
    }

    HideOverlay() {
        try {
            this._overlay?.hide();
        } catch (e) {
            console.error(`[nimbus-helper] HideOverlay failed: ${e}`);
        }
    }

    // Async variant: Gio.DBusExportedObject passes (params, invocation) and we
    // must reply ourselves, so the Shell's main loop is never blocked.
    ScreenshotAsync(_params, invocation) {
        let replied = false;
        const reply = b64 => {
            if (replied)
                return;
            replied = true;
            try {
                invocation.return_value(new GLib.Variant('(s)', [b64 ?? '']));
            } catch (e) {
                console.error(`[nimbus-helper] screenshot reply failed: ${e}`);
            }
        };

        this._screenshotBase64()
            .then(b64 => reply(b64))
            .catch(e => {
                console.error(`[nimbus-helper] Screenshot failed: ${e}`);
                reply('');
            });
    }

    /* ----------------------------------------------------------- internals */

    _windowActors() {
        try {
            if (global.display?.get_window_actors)
                return global.display.get_window_actors();
        } catch (e) {
            console.error(`[nimbus-helper] display.get_window_actors failed: ${e}`);
        }
        try {
            return global.get_window_actors();
        } catch (e) {
            console.error(`[nimbus-helper] global.get_window_actors failed: ${e}`);
            return [];
        }
    }

    _focusWindow() {
        const display = global.display;
        try {
            if (display.get_focus_window)
                return display.get_focus_window();
        } catch (e) {
            console.error(`[nimbus-helper] get_focus_window failed: ${e}`);
        }
        return display.focus_window ?? null;
    }

    _info(win) {
        let title = '';
        let wmClass = '';
        try {
            title = win.get_title() ?? '';
        } catch (e) {
            console.error(`[nimbus-helper] get_title failed: ${e}`);
        }
        try {
            wmClass = win.get_wm_class() ?? '';
        } catch (e) {
            console.error(`[nimbus-helper] get_wm_class failed: ${e}`);
        }
        let focused = false;
        try {
            focused = win.has_focus();
        } catch (e) {
            console.error(`[nimbus-helper] has_focus failed: ${e}`);
        }
        return {id: win.get_id(), title, class: wmClass, focused};
    }

    _monitorRect() {
        const display = global.display;
        let index = -1;
        try {
            index = display.get_current_monitor();
        } catch (e) {
            console.error(`[nimbus-helper] get_current_monitor failed: ${e}`);
        }
        if (!Number.isInteger(index) || index < 0) {
            try {
                index = display.get_primary_monitor();
            } catch (e) {
                console.error(`[nimbus-helper] get_primary_monitor failed: ${e}`);
                index = 0;
            }
        }
        const geom = display.get_monitor_geometry(index >= 0 ? index : 0);
        return {x: geom.x, y: geom.y, width: geom.width, height: geom.height};
    }

    async _screenshotBase64() {
        const file = await this._captureFile(this._monitorRect());
        if (!file) {
            console.error('[nimbus-helper] no screenshot API available, returning empty string');
            return '';
        }
        const [ok, bytes] = file.load_contents(null);
        if (!ok || !bytes)
            return '';
        return GLib.base64_encode(bytes);
    }

    /* Shell.Screenshot changed between GNOME versions: some releases expose
     * static helpers on the class, others an instance with a
     * "screenshot-taken" signal. Try both shapes, never throw, resolve null
     * after a short timeout. */
    _captureFile(rect) {
        return new Promise(resolve => {
            let settled = false;
            let timerId = 0;
            const finish = file => {
                if (settled)
                    return;
                settled = true;
                if (timerId) {
                    GLib.source_remove(timerId);
                    timerId = 0;
                }
                resolve(file ?? null);
            };
            timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SCREENSHOT_TIMEOUT_MS, () => {
                timerId = 0;
                finish(null);
                return GLib.SOURCE_REMOVE;
            });

            for (const shoot of [() => this._shootStatic(rect, finish),
                                 () => this._shootInstance(rect, finish)]) {
                try {
                    if (shoot())
                        return;
                } catch (e) {
                    console.error(`[nimbus-helper] screenshot variant failed: ${e}`);
                }
            }
            finish(null);
        });
    }

    _shootStatic(rect, finish) {
        const api = Shell.Screenshot;
        if (!api)
            return false;
        if (typeof api.screenshot_area === 'function') {
            this._consume(api.screenshot_area(rect.x, rect.y, rect.width, rect.height), finish);
            return true;
        }
        if (typeof api.screenshot_stage_to_content === 'function') {
            this._consume(api.screenshot_stage_to_content(), finish);
            return true;
        }
        return false;
    }

    _shootInstance(rect, finish) {
        if (typeof Shell.Screenshot !== 'function')
            return false;
        const shot = new Shell.Screenshot();
        let hooked = false;
        if (typeof shot.connect === 'function') {
            try {
                shot.connect('screenshot-taken', (_obj, file) => finish(this._asFile(file)));
                hooked = true;
            } catch (e) {
                console.error(`[nimbus-helper] screenshot-taken hook failed: ${e}`);
            }
        }
        if (typeof shot.screenshot_area === 'function') {
            this._consume(shot.screenshot_area(rect.x, rect.y, rect.width, rect.height), finish);
            return true;
        }
        if (typeof shot.screenshot_stage_to_content === 'function') {
            this._consume(shot.screenshot_stage_to_content(), finish);
            return true;
        }
        // A "screenshot-taken" signal alone cannot trigger a capture.
        console.error(`[nimbus-helper] Shell.Screenshot instance has no capture method (hooked=${hooked})`);
        return false;
    }

    // Accepts Gio.File, Promise<...>, [success, Gio.File] or a GLib-like tuple.
    _consume(result, finish) {
        if (!result)
            return; // signal-based variant reports through "screenshot-taken"
        if (typeof result.then === 'function') {
            result.then(value => finish(this._asFile(value)))
                .catch(e => {
                    console.error(`[nimbus-helper] screenshot promise failed: ${e}`);
                    finish(null);
                });
            return;
        }
        finish(this._asFile(result));
    }

    _asFile(value) {
        if (!value)
            return null;
        if (typeof value.load_contents === 'function' || typeof value.get_path === 'function')
            return value;
        if (typeof value.length === 'number' && value.length >= 2)
            return this._asFile(value[1]);
        return null;
    }
}
