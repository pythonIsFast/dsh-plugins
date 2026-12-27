/* Nimbus overlay actor — GNOME Shell draws the capsule itself.
 *
 * Under Wayland a plain GTK window is not reliably the topmost surface, so the
 * capsule chrome is painted by the Shell instead: one non-interactive chrome
 * actor, drawn with Cairo on St.DrawingArea descendants, no extra process and
 * no extra window.
 *
 * The layout follows overlay/overlay.py: a light-cyan pill at the top centre of
 * the primary monitor (corner radius = height / 2), a six-lobed cyan cloud that
 * grows out of the pill's bottom edge, and the status/answer rows attached
 * below it as one stadium-shaped card.
 *
 * States pushed by the agent (org.nimbus.Helper1.Overlay):
 *
 *   arming | listening | decoding | thinking | acting | done | error |
 *   cancelled | hide
 *
 * "hide" is accepted as a state as well, so callers may either use
 * HideOverlay() or Overlay('hide', '', '').
 *
 * The actor is deliberately click-through: every widget is non-reactive,
 * non-focusable and registered without extending the input region, so no click
 * or keystroke ever lands in the overlay. It also draws no cursor of its own.
 */

import cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const LOG_PREFIX = '[nimbus-helper]';

/* --------------------------------------------------------------- states -- */

export const STATES = Object.freeze({
    ARMING: 'arming',
    LISTENING: 'listening',
    DECODING: 'decoding',
    THINKING: 'thinking',
    ACTING: 'acting',
    DONE: 'done',
    ERROR: 'error',
    CANCELLED: 'cancelled',
    HIDE: 'hide',
});

const KNOWN_STATES = new Set(Object.values(STATES));

// The agent is live: the capsule glows, shimmers and spins.
const ACTIVE_STATES = new Set([
    STATES.ARMING,
    STATES.LISTENING,
    STATES.DECODING,
    STATES.THINKING,
    STATES.ACTING,
]);

// The microphone glyph becomes a waveform only while the mic is open.
const MIC_STATES = new Set([STATES.ARMING, STATES.LISTENING]);

// States in which the status row shows a spinner instead of a static label.
const WORKING_STATES = new Set([
    STATES.ARMING,
    STATES.DECODING,
    STATES.THINKING,
    STATES.ACTING,
]);

// Status row wording, taken from the GTK overlay so both look alike.
const STATUS_TEXT = Object.freeze({
    [STATES.ARMING]: 'Mikrofon …',
    [STATES.LISTENING]: 'Hört zu …',
    [STATES.DECODING]: 'Verstehe …',
    [STATES.THINKING]: 'Denke nach …',
    [STATES.ACTING]: 'Schreibe …',
    [STATES.DONE]: 'Fertig',
    [STATES.ERROR]: 'Fehler',
    [STATES.CANCELLED]: 'Gestoppt',
});

// "1240 ms" as a lone detail is a duration, not a sentence: it belongs on the
// status row ("Fertig · 1240 ms"), not on the answer row.
const DURATION_RE = /^\d+(?:[.,]\d+)?\s*ms$/i;

/* --------------------------------------------------------------- tokens -- */

const rgb = hex => [
    ((hex >> 16) & 0xff) / 255,
    ((hex >> 8) & 0xff) / 255,
    (hex & 0xff) / 255,
];

const CAPSULE_LEFT = rgb(0x70dafd);   // #70DAFD
const CAPSULE_RIGHT = rgb(0x9ee5fe);  // #9EE5FE
const CAPSULE_RIM = rgb(0xb2fdfe);    // #B2FDFE
const TEXT = rgb(0x001016);           // #001016
const PLACEHOLDER = rgb(0x00486d);    // #00486D
const ICON = rgb(0x000000);
const CLOUD_INNER = rgb(0x42c7fc);    // #42C7FC
const CLOUD_OUTER = rgb(0xc7faff);    // #C7FAFF
const CLOUD_RIM = rgb(0x0a8aa3);      // #0A8AA3

const FONT_FAMILY = 'Inter';          // Pango falls back when it is not installed
const CAPSULE_HINT = 'Sprich oder tippe …';

const REPAINT_INTERVAL_MS = 33;
const FADE_IN_MS = 200;
const FADE_OUT_MS = 160;
const CLOUD_GROW_MS = 260;

/* ------------------------------------------------------------- helpers -- */

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const clamp01 = value => clamp(value, 0, 1);
const easeOutCubic = t => 1 - Math.pow(1 - t, 3);

function rgba(color, alpha) {
    return [color[0], color[1], color[2], alpha];
}

function roundedRect(cr, x, y, w, h, radius) {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

/* Six-lobed scalloped cloud: r(t) = R * (1 + depth * cos(lobes * t + phase)),
 * the same silhouette overlay/overlay.py draws. */
function cloudPath(cr, cx, cy, radius, phase) {
    const steps = 132;
    const lobes = 6;
    const depth = 0.15;
    for (let i = 0; i <= steps; i++) {
        const t = (2 * Math.PI * i) / steps;
        const rr = radius * (1 + depth * Math.cos(lobes * t + phase));
        const x = cx + rr * Math.cos(t) * 1.05;
        const y = cy + rr * Math.sin(t);
        if (i === 0)
            cr.moveTo(x, y);
        else
            cr.lineTo(x, y);
    }
    cr.closePath();
}

function fontDescription(sizePx, weight) {
    const desc = Pango.FontDescription.from_string(FONT_FAMILY);
    desc.set_absolute_size(Math.max(1, sizePx) * Pango.SCALE);
    desc.set_weight(weight ?? Pango.Weight.NORMAL);
    return desc;
}

/* Draws one line of text; the layout origin is the text's top-left corner. */
function drawText(cr, text, x, y, sizePx, color, options = {}) {
    if (!text)
        return [0, 0];

    const layout = PangoCairo.create_layout(cr);
    layout.set_font_description(fontDescription(sizePx, options.weight));
    layout.set_text(text, -1);
    layout.set_ellipsize(Pango.EllipsizeMode.END);
    if (options.width)
        layout.set_width(Math.max(1, Math.round(options.width * Pango.SCALE)));
    if (options.lines)
        layout.set_height(-Math.abs(Math.round(options.lines)));

    cr.setSourceRGBA(color[0], color[1], color[2], color[3]);
    cr.moveTo(x, y);
    PangoCairo.show_layout(cr, layout);
    return layout.get_pixel_size();
}

/* A throw-away surface only exists to measure text before the actor is sized. */
let measureSurface = null;
let measureContext = null;

function textWidth(text, sizePx, weight) {
    if (!text)
        return 0;
    try {
        if (!measureContext) {
            measureSurface = new cairo.ImageSurface(cairo.Format.ARGB32, 8, 8);
            measureContext = new cairo.Context(measureSurface);
        }
        const layout = PangoCairo.create_layout(measureContext);
        layout.set_font_description(fontDescription(sizePx, weight));
        layout.set_text(text, -1);
        return layout.get_pixel_size()[0];
    } catch (e) {
        console.error(`${LOG_PREFIX} measuring text failed: ${e}`);
        return text.length * sizePx * 0.55;
    }
}

/* All sizes are ratios of the capsule height, as in overlay/overlay.py. */
function metricsFor(screenWidth, screenHeight) {
    const h = Math.round(clamp(screenHeight * 0.058, 44, 66));
    return {
        h,
        radius: h / 2,
        top: Math.round(screenHeight * 0.061),
        padLeft: 0.41 * h,
        padRight: 0.17 * h,
        font: 0.38 * h,
        gap: 0.20 * h,
        micWidth: 0.31 * h,
        micHeight: 0.40 * h,
        cloudDiameter: 1.55 * h,
        minWidth: Math.max(0.26 * screenWidth, 240),
        maxWidth: screenWidth * 0.73,
    };
}

/* ------------------------------------------------------------- the actor -- */

export default class NimbusOverlay {
    constructor() {
        this._actor = null;        // St.Widget container, added as chrome
        this._cardActor = null;    // St.DrawingArea: capsule + status/answer
        this._cloudActor = null;   // St.DrawingArea: the cloud below the card

        this._cardRepaintId = 0;
        this._cloudRepaintId = 0;
        this._monitorsChangedId = 0;
        this._tickerId = 0;

        this._state = STATES.HIDE;
        this._transcript = '';
        this._detail = '';
        this._stateSince = 0;      // monotonic seconds of the last state change
        this._shown = false;
        this._destroyed = false;
        this._geometry = null;     // last layout, in stage coordinates

        try {
            this._monitorsChangedId = Main.layoutManager.connect(
                'monitors-changed', () => {
                    try {
                        this._relayout();
                        this._cardActor?.queue_repaint();
                    } catch (e) {
                        console.error(`${LOG_PREFIX} following monitors failed: ${e}`);
                    }
                });
        } catch (e) {
            console.error(`${LOG_PREFIX} watching monitors-changed failed: ${e}`);
        }
    }

    /* Public API -------------------------------------------------------- */

    /**
     * Show or update the capsule.
     *
     * @param {string} state one of STATES
     * @param {object} [params] {transcript, detail}
     *   transcript - what was heard or asked, drawn on the capsule row
     *   detail     - progress text while thinking/acting ("Schritt 2/4 · …"),
     *                a duration for done ("1240 ms"), otherwise the answer row
     * @returns {boolean} whether the state was accepted
     */
    setState(state, params = {}) {
        if (this._destroyed)
            return false;

        const next = typeof state === 'string' ? state.trim().toLowerCase() : '';
        if (!KNOWN_STATES.has(next)) {
            console.error(`${LOG_PREFIX} ignoring unknown overlay state "${state}"`);
            return false;
        }
        if (next === STATES.HIDE) {
            this.hide();
            return true;
        }

        const transcript = typeof params.transcript === 'string' ? params.transcript : '';
        const detail = typeof params.detail === 'string' ? params.detail : '';

        const wasShown = this._shown;
        const changed = next !== this._state;

        this._state = next;
        this._transcript = transcript;
        this._detail = detail;
        if (changed || !wasShown)
            this._stateSince = this._now();

        try {
            this._ensureActor();
            this._relayout();
            this._actor.show();
            this._shown = true;
            this._startTicker();
            if (wasShown)
                this._animateCloudSide(false);
            else
                this._animateIn();
            this._cardActor?.queue_repaint();
            this._cloudActor?.queue_repaint();
        } catch (e) {
            console.error(`${LOG_PREFIX} showing the overlay failed: ${e}`);
        }
        return true;
    }

    /* Fades the capsule out and drops the actor once the animation is done. */
    hide() {
        if (this._destroyed) {
            this._removeActor();
            return;
        }

        const wasShown = this._shown;
        this._state = STATES.HIDE;
        this._transcript = '';
        this._detail = '';
        this._shown = false;
        this._stopTicker();

        if (!this._actor) {
            this._geometry = null;
            return;
        }

        try {
            this._actor.remove_all_transitions();
        } catch (e) {
            console.error(`${LOG_PREFIX} cancelling overlay transitions failed: ${e}`);
        }

        if (!wasShown) {
            this._removeActor();
            return;
        }

        try {
            this._actor.ease({
                opacity: 0,
                duration: FADE_OUT_MS,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                onComplete: () => {
                    if (!this._destroyed && !this._shown)
                        this._removeActor();
                },
            });
        } catch (e) {
            console.error(`${LOG_PREFIX} fading the overlay out failed: ${e}`);
            this._removeActor();
        }
    }

    /* Called from disable(): no animation, no timer, no actor left behind. */
    destroy() {
        if (this._destroyed && !this._actor)
            return;
        this._destroyed = true;
        this._shown = false;
        this._state = STATES.HIDE;
        this._stopTicker();

        if (this._monitorsChangedId) {
            try {
                Main.layoutManager.disconnect(this._monitorsChangedId);
            } catch (e) {
                console.error(`${LOG_PREFIX} disconnecting monitors-changed failed: ${e}`);
            }
            this._monitorsChangedId = 0;
        }

        this._removeActor();
    }

    get state() {
        return this._state;
    }

    get visible() {
        return this._shown && this._actor !== null;
    }

    /* Actor plumbing ---------------------------------------------------- */

    _now() {
        return GLib.get_monotonic_time() / 1e6;
    }

    _ensureActor() {
        if (this._actor)
            return;

        const container = new St.Widget({
            name: 'nimbusOverlay',
            reactive: false,
            can_focus: false,
            track_hover: false,
            clip_to_allocation: false,
            opacity: 0,
        });

        const cloud = new St.DrawingArea({
            reactive: false,
            can_focus: false,
            track_hover: false,
            visible: false,
        });
        const card = new St.DrawingArea({
            reactive: false,
            can_focus: false,
            track_hover: false,
        });

        this._cloudRepaintId = cloud.connect('repaint', () => {
            try {
                this._drawCloud(cloud);
            } catch (e) {
                console.error(`${LOG_PREFIX} drawing the cloud failed: ${e}`);
            }
        });
        this._cardRepaintId = card.connect('repaint', () => {
            try {
                this._drawCard(card);
            } catch (e) {
                console.error(`${LOG_PREFIX} drawing the capsule failed: ${e}`);
            }
        });

        // Card first, cloud second: the cloud's lower lobes overlap the capsule
        // row and must paint on top of it, as in the GTK overlay.
        container.add_child(card);
        container.add_child(cloud);

        this._actor = container;
        this._cloudActor = cloud;
        this._cardActor = card;

        try {
            // affectsInputRegion: false is what keeps the capsule click-through;
            // a chrome actor would otherwise swallow clicks on its rectangle.
            Main.layoutManager.addChrome(container, {
                affectsInputRegion: false,
                affectsStruts: false,
                trackFullscreen: false,
            });
        } catch (e) {
            console.error(`${LOG_PREFIX} addChrome failed: ${e}`);
        }
    }

    _removeActor() {
        this._stopTicker();

        const actor = this._actor;
        this._actor = null;

        if (this._cardActor && this._cardRepaintId) {
            try {
                this._cardActor.disconnect(this._cardRepaintId);
            } catch (e) {
                console.error(`${LOG_PREFIX} disconnecting card repaint failed: ${e}`);
            }
        }
        if (this._cloudActor && this._cloudRepaintId) {
            try {
                this._cloudActor.disconnect(this._cloudRepaintId);
            } catch (e) {
                console.error(`${LOG_PREFIX} disconnecting cloud repaint failed: ${e}`);
            }
        }

        this._cardRepaintId = 0;
        this._cloudRepaintId = 0;
        this._cardActor = null;
        this._cloudActor = null;
        this._geometry = null;

        if (!actor)
            return;

        try {
            actor.remove_all_transitions();
        } catch (e) {
            console.error(`${LOG_PREFIX} cancelling transitions failed: ${e}`);
        }
        try {
            Main.layoutManager.removeChrome(actor);
        } catch (e) {
            console.error(`${LOG_PREFIX} removeChrome failed: ${e}`);
        }
        try {
            actor.destroy();
        } catch (e) {
            console.error(`${LOG_PREFIX} destroying the overlay actor failed: ${e}`);
        }
    }

    /* Fade in (~200 ms) plus a short slide, done with Clutter so the Shell's
     * frame clock owns it instead of the repaint ticker. */
    _animateIn() {
        if (!this._actor)
            return;
        try {
            this._actor.remove_all_transitions();
            this._actor.set({ opacity: 0, translation_y: -12 });
            this._actor.ease({
                opacity: 255,
                translation_y: 0,
                duration: FADE_IN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._animateCloudSide(true);
        } catch (e) {
            console.error(`${LOG_PREFIX} fading the overlay in failed: ${e}`);
            this._actor?.set({ opacity: 255, translation_y: 0 });
        }
    }

    /* The cloud grows out of the card's bottom edge: it is scaled up from a
     * point on that edge, so it reads as one blob spilling out of the capsule
     * rather than as a fade. */
    _animateCloudSide(force) {
        const cloud = this._cloudActor;
        if (!cloud || !this._geometry)
            return;

        const {cloudDiameter, cloudSize} = this._geometry;
        // Grows out of the capsule row, which the cloud's lower part overlaps.
        const pivotY = clamp(1 - 0.40 * this._geometry.metrics.h / Math.max(1, cloudSize), 0, 1);

        try {
            cloud.set_pivot_point(0.5, pivotY);
            if (cloud.visible && !force)
                return;
            cloud.remove_all_transitions();
            cloud.set({ scale_x: 0.25, scale_y: 0.25, opacity: 0 });
            cloud.show();
            cloud.ease({
                scale_x: 1,
                scale_y: 1,
                opacity: 255,
                duration: CLOUD_GROW_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } catch (e) {
            console.error(`${LOG_PREFIX} growing the cloud failed: ${e}`);
            cloud.set({ scale_x: 1, scale_y: 1, opacity: 255, visible: true });
        }
    }

    /* Repaint ticker: only alive while the capsule is visible. */
    _startTicker() {
        if (this._tickerId || this._destroyed)
            return;
        this._tickerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, REPAINT_INTERVAL_MS, () => {
                try {
                    this._cardActor?.queue_repaint();
                    if (this._cloudActor?.visible)
                        this._cloudActor.queue_repaint();
                } catch (e) {
                    console.error(`${LOG_PREFIX} repaint tick failed: ${e}`);
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopTicker() {
        if (!this._tickerId)
            return;
        try {
            GLib.source_remove(this._tickerId);
        } catch (e) {
            console.error(`${LOG_PREFIX} removing the repaint ticker failed: ${e}`);
        }
        this._tickerId = 0;
    }

    /* Text and layout --------------------------------------------------- */

    _capsuleText() {
        return this._transcript.trim();
    }

    _lines() {
        const state = this._state;
        const detail = this._detail.trim();
        let status = STATUS_TEXT[state] ?? '';
        let answer = detail;

        if (state === STATES.THINKING || state === STATES.ACTING) {
            // Progress replaces the generic label; there is no answer yet.
            if (detail)
                status = detail;
            answer = '';
        } else if (state === STATES.DONE && detail && DURATION_RE.test(detail)) {
            status = `${status} · ${detail}`;
            answer = '';
        }

        return {status, answer};
    }

    _cardSize(metrics) {
        const {status, answer} = this._lines();
        const h = metrics.h;
        const capsuleText = this._capsuleText() || CAPSULE_HINT;

        const textPx = textWidth(capsuleText, metrics.font);
        const chromeExtra = metrics.micWidth + metrics.gap;
        const width = Math.round(clamp(
            metrics.padLeft + textPx + chromeExtra + metrics.padRight + h * 0.25,
            metrics.minWidth, metrics.maxWidth));

        const rowTop = h + h * 0.03;
        const statusHeight = status ? h * 0.62 : 0;
        let answerHeight = 0;
        if (answer) {
            const available = Math.max(120, width - h * 0.60);
            const oneLine = textWidth(answer, metrics.font) <= available;
            answerHeight = h * (oneLine ? 1.02 : 1.62);
        }
        const height = status || answer
            ? Math.round(rowTop + statusHeight + answerHeight + h * 0.14)
            : h;

        return {width, height, rowTop, statusHeight, answerHeight};
    }

    _primaryMonitor() {
        try {
            const monitor = Main.layoutManager.primaryMonitor;
            if (monitor && monitor.width > 0 && monitor.height > 0)
                return monitor;
        } catch (e) {
            console.error(`${LOG_PREFIX} reading primaryMonitor failed: ${e}`);
        }
        try {
            const display = global.display;
            return display.get_monitor_geometry(display.get_primary_monitor());
        } catch (e) {
            console.error(`${LOG_PREFIX} reading the primary monitor geometry failed: ${e}`);
            return null;
        }
    }

    _relayout() {
        if (!this._actor || !this._cardActor || !this._cloudActor)
            return;

        const monitor = this._primaryMonitor();
        if (!monitor) {
            this._geometry = null;
            return;
        }

        const metrics = metricsFor(monitor.width, monitor.height);
        const card = this._cardSize(metrics);
        const cloudDiameter = Math.round(metrics.cloudDiameter);
        const cloudSize = Math.round(cloudDiameter * 1.9);
        // The glow and the state ring paint outside the card, so the drawing
        // surface keeps a margin around it.
        const margin = Math.round(metrics.h * 0.6);

        // The cloud floats above the capsule and dips h * 0.40 into it; the
        // capsule sits below by blob_d * 0.92. Same geometry as overlay.py
        // (`chrome_top = m.top + blob_d * 0.92`, cloud at
        // `chrome_top + h * 0.40 - cloudSize`).
        const cloudY = margin;
        const cardTop = Math.round(cloudY + cloudSize - metrics.h * 0.40);

        const actorWidth = Math.max(card.width + margin * 2, cloudSize);
        const actorHeight = Math.round(cardTop + card.height + margin);
        const actorX = Math.round(monitor.x + (monitor.width - actorWidth) / 2);
        // Never let the cloud slide off the top of the screen.
        const actorY = Math.round(Math.max(monitor.y + 2 - cloudY,
            monitor.y + metrics.top + cloudDiameter * 0.92 - cardTop));

        this._geometry = {
            metrics,
            margin,
            cloudDiameter,
            cloudSize,
            width: card.width,
            height: card.height,
            rowTop: card.rowTop,
            statusHeight: card.statusHeight,
            answerHeight: card.answerHeight,
            actorWidth,
            actorHeight,
        };

        this._actor.set_position(actorX, actorY);
        this._actor.set_size(actorWidth, actorHeight);

        this._cardActor.set_position(Math.round((actorWidth - card.width) / 2) - margin,
            cardTop - margin);
        this._cardActor.set_size(card.width + margin * 2, card.height + margin * 2);

        // The cloud floats above the capsule, its lower lobes touching the row.
        this._cloudActor.set_position(Math.round((actorWidth - cloudSize) / 2), cloudY);
        this._cloudActor.set_size(cloudSize, cloudSize);
    }

    /* Drawing ----------------------------------------------------------- */

    /* Cairo works in device pixels while the layout is in stage pixels: on
     * HiDPI the two differ by the monitor scale factor, so every paint scales
     * the context instead of duplicating the geometry maths. */
    _surfaceScale(area) {
        try {
            const [surfaceWidth] = area.get_surface_size();
            const width = area.width;
            if (surfaceWidth > 0 && width > 0)
                return surfaceWidth / width;
        } catch (e) {
            console.error(`${LOG_PREFIX} reading the surface size failed: ${e}`);
        }
        return 1;
    }

    _clearSurface(cr) {
        try {
            cr.save();
            cr.setOperator(cairo.Operator.CLEAR);
            cr.paint();
            cr.restore();
            cr.setOperator(cairo.Operator.OVER);
        } catch (e) {
            console.error(`${LOG_PREFIX} clearing the drawing surface failed: ${e}`);
        }
    }

    _drawCard(area) {
        const geometry = this._geometry;
        const cr = area.get_context();
        try {
            this._clearSurface(cr);
            if (!geometry)
                return;

            const scale = this._surfaceScale(area);
            const now = this._now();
            const m = geometry.metrics;

            cr.save();
            cr.scale(scale, scale);
            cr.translate(geometry.margin, geometry.margin);
            this._paintGlow(cr, 0, 0, geometry.width, geometry.height, m, now);
            this._paintCard(cr, 0, 0, geometry.width, geometry.height, m, now);
            this._paintCapsuleRow(cr, geometry.width, m, now);
            this._paintRows(cr, geometry, m, now);
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    _drawCloud(area) {
        const geometry = this._geometry;
        const cr = area.get_context();
        try {
            this._clearSurface(cr);
            if (!geometry || !this._shown)
                return;

            const scale = this._surfaceScale(area);
            const {cloudDiameter, cloudSize} = geometry;
            const now = this._now();
            const listening = MIC_STATES.has(this._state);
            const centre = cloudSize / 2;
            const radius = cloudDiameter / 2;

            cr.save();
            cr.scale(scale, scale);

            // Outer glow while the microphone is live.
            if (listening) {
                const pulse = 0.5 + 0.5 * Math.sin(now * Math.PI * 2 / 1.25);
                const glow = new cairo.RadialGradient(
                    centre, centre, radius * 0.6,
                    centre, centre, radius * 1.85);
                glow.addColorStopRGBA(0, CLOUD_RIM[0], CLOUD_RIM[1], CLOUD_RIM[2],
                    0.30 + 0.10 * pulse);
                glow.addColorStopRGBA(1, CLOUD_RIM[0], CLOUD_RIM[1], CLOUD_RIM[2], 0);
                cr.setSource(glow);
                cr.arc(centre, centre, radius * 1.85, 0, Math.PI * 2);
                cr.fill();
            }

            // Soft halo in the cloud colour.
            const breathe = 0.5 + 0.5 * Math.sin(now * 1.9);
            const halo = new cairo.RadialGradient(
                centre, centre, radius * 0.72,
                centre, centre, radius * 1.6);
            halo.addColorStopRGBA(0, 0.62, 0.94, 1.0, listening ? 0.44 : 0.26);
            halo.addColorStopRGBA(1, 0.45, 0.85, 0.99, 0);
            cr.setSource(halo);
            cr.arc(centre, centre, radius * 1.45, 0, Math.PI * 2);
            cr.fill();

            // The scalloped cloud itself, breathing slowly.
            const shapeScale = 1 + 0.025 * breathe;
            cr.save();
            cr.translate(centre, centre);
            cr.scale(shapeScale, shapeScale);
            cr.translate(-centre, -centre);

            cloudPath(cr, centre, centre, radius, now * 0.45);
            const fill = new cairo.RadialGradient(
                centre - radius * 0.22, centre - radius * 0.30, radius * 0.12,
                centre, centre, radius * 1.15);
            fill.addColorStopRGBA(0, CLOUD_INNER[0], CLOUD_INNER[1], CLOUD_INNER[2], 1);
            fill.addColorStopRGBA(0.45, 0.14, 0.78, 0.96, 1);
            fill.addColorStopRGBA(0.82, 0.50, 0.92, 0.99, 1);
            fill.addColorStopRGBA(1, CLOUD_OUTER[0], CLOUD_OUTER[1], CLOUD_OUTER[2], 1);
            cr.setSource(fill);
            cr.fillPreserve();
            cr.setSourceRGBA(0.90, 1.0, 1.0, 0.42);
            cr.setLineWidth(Math.max(1.0, radius * 0.02));
            cr.stroke();
            cr.restore();

            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    /* Ambient light: the capsule breathes while the agent is working. */
    _paintGlow(cr, x, y, width, height, m, now) {
        if (!ACTIVE_STATES.has(this._state))
            return;

        const breathe = 0.5 + 0.5 * Math.sin(now * 2.2);

        // Concentric stadium halos: cheap, and they stay inside the margin.
        for (let ring = 4; ring >= 1; ring--) {
            const grow = m.h * 0.055 * ring;
            const alpha = (0.052 * ring) * (0.65 + 0.35 * breathe);
            cr.setSourceRGBA(0.55, 0.93, 1.0, alpha);
            cr.setLineWidth(1.4 + 1.6 * ring);
            roundedRect(cr, x - grow, y - grow, width + grow * 2,
                Math.min(height, m.h) + grow * 2, m.radius + grow);
            cr.stroke();
        }

        // A quick ring travels outwards right after a state change.
        const age = now - this._stateSince;
        if (age > 0 && age < 0.45) {
            const progress = age / 0.45;
            const grow = 10 * progress;
            cr.setLineWidth(2.4 * (1 - progress) + 0.4);
            cr.setSourceRGBA(0.70, 0.96, 1.0, 0.55 * (1 - progress));
            roundedRect(cr, x - 4 - grow, y - 4 - grow,
                width + 8 + grow * 2, Math.min(height, m.h) + 8 + grow * 2,
                m.radius + 4 + grow);
            cr.stroke();
        }
    }

    /* The capsule surface: one stadium, gradient fill, light rim, sheen. */
    _paintCard(cr, x, y, width, height, m, now) {
        const gradient = new cairo.LinearGradient(x, y, x + width, y);
        gradient.addColorStopRGBA(0, CAPSULE_LEFT[0], CAPSULE_LEFT[1], CAPSULE_LEFT[2], 0.985);
        gradient.addColorStopRGBA(1, CAPSULE_RIGHT[0], CAPSULE_RIGHT[1], CAPSULE_RIGHT[2], 0.985);
        cr.setSource(gradient);
        roundedRect(cr, x, y, width, height, m.radius);
        cr.fillPreserve();

        cr.setSourceRGBA(CAPSULE_RIM[0], CAPSULE_RIM[1], CAPSULE_RIM[2], 0.95);
        cr.setLineWidth(1.6);
        cr.stroke();

        // A soft light sweep while something is happening.
        if (ACTIVE_STATES.has(this._state)) {
            cr.save();
            roundedRect(cr, x, y, width, height, m.radius);
            cr.clip();
            const sweep = ((now * 0.45) % 1.6) - 0.3;
            const sheenX = x + sweep * width * 1.2;
            const sheen = new cairo.LinearGradient(
                sheenX, y, sheenX + width * 0.28, y + height);
            sheen.addColorStopRGBA(0, 1, 1, 1, 0);
            sheen.addColorStopRGBA(0.5, 1, 1, 1, 0.16);
            sheen.addColorStopRGBA(1, 1, 1, 1, 0);
            cr.setSource(sheen);
            cr.rectangle(x, y, width, height);
            cr.fill();
            cr.restore();
        }
    }

    _paintCapsuleRow(cr, width, m, now) {
        const text = this._capsuleText();
        const isHint = text.length === 0;
        const micRight = width - m.padRight;

        const textX = m.padLeft + 0.42 * m.h;
        const textY = (m.h - m.font * 1.32) / 2;
        const textMax = Math.max(40, micRight - m.micWidth - m.gap - textX);
        drawText(cr, isHint ? CAPSULE_HINT : text, textX, textY, m.font,
            rgba(isHint ? PLACEHOLDER : TEXT, 0.95),
            {width: textMax, weight: Pango.Weight.MEDIUM});

        this._paintMic(cr, micRight - m.micWidth, (m.h - m.micHeight) / 2,
            m.micWidth, m.micHeight, now);
    }

    /* Microphone glyph; a moving waveform while the microphone is open. */
    _paintMic(cr, x, y, w, h, now) {
        const cx = x + w / 2;
        const cy = y + h / 2;
        cr.setSourceRGBA(ICON[0], ICON[1], ICON[2], 0.92);

        if (MIC_STATES.has(this._state)) {
            const bars = 4;
            const barWidth = Math.max(1.6, w * 0.13);
            const gap = barWidth * 1.15;
            const total = bars * barWidth + (bars - 1) * gap;
            for (let i = 0; i < bars; i++) {
                const phase = now * Math.PI * 2 / 1.25 + i * 0.8;
                const amplitude = 0.30 + 0.70 * Math.abs(Math.sin(phase));
                const barHeight = Math.max(2, amplitude * h * 0.9);
                roundedRect(cr,
                    cx - total / 2 + i * (barWidth + gap), cy - barHeight / 2,
                    barWidth, barHeight, barWidth / 2);
                cr.fill();
            }
            return;
        }

        const strokeHeight = h * 0.52;
        cr.setLineWidth(Math.max(1.4, h * 0.075));
        cr.setLineCap(cairo.LineCap.ROUND);
        roundedRect(cr, cx - strokeHeight * 0.30, cy - strokeHeight * 0.72,
            strokeHeight * 0.60, strokeHeight * 0.94, strokeHeight * 0.30);
        cr.stroke();
        cr.arc(cx, cy - strokeHeight * 0.02, strokeHeight * 0.52,
            0.12 * Math.PI, 0.88 * Math.PI);
        cr.stroke();
        cr.moveTo(cx, cy + strokeHeight * 0.52);
        cr.lineTo(cx, cy + strokeHeight * 0.82);
        cr.stroke();
    }

    /* Status row (state or progress) and the answer row underneath. */
    _paintRows(cr, geometry, m, now) {
        const {status, answer} = this._lines();
        const appear = clamp01((now - this._stateSince) / 0.16);
        const alpha = easeOutCubic(appear);
        if (alpha <= 0.01)
            return;

        const h = m.h;
        let cursor = geometry.rowTop + h * 0.02;

        if (status) {
            const working = WORKING_STATES.has(this._state);
            if (working)
                this._paintSpinner(cr, h * 0.34, cursor + geometry.statusHeight / 2, m, alpha);

            drawText(cr, status,
                h * (working ? 0.52 : 0.30),
                cursor + (geometry.statusHeight - m.font * 0.84 * 1.32) / 2,
                m.font * 0.84,
                [0.05, 0.10, 0.16, 0.80 * alpha],
                {width: geometry.width - h * 0.8, weight: Pango.Weight.SEMIBOLD});
            cursor += geometry.statusHeight;
        }

        if (answer && geometry.answerHeight) {
            drawText(cr, answer,
                h * 0.30,
                cursor + (geometry.answerHeight - m.font * 1.32) / 2,
                m.font,
                rgba(TEXT, 0.95 * alpha),
                {width: geometry.width - h * 0.60, lines: 2});
        }
    }

    _paintSpinner(cr, cx, cy, m, alpha) {
        const radius = Math.max(4, m.h * 0.075);
        cr.save();
        cr.translate(cx, cy);
        cr.rotate(-this._now() * 5.0);
        cr.setLineWidth(Math.max(2.0, radius * 0.42));
        cr.setLineCap(cairo.LineCap.ROUND);
        cr.setSourceRGBA(0.05, 0.18, 0.30, 0.85 * alpha);
        cr.arc(0, 0, radius, 0, Math.PI * 1.35);
        cr.stroke();
        cr.restore();
    }
}
