/**
 * Input backends for Nimbus.
 *
 * Linux offers two doors for synthetic input:
 * - X11 with XTest (`xdotool`), which reaches every X client of one display.
 * - uinput, a kernel-level virtual keyboard and pointer (`dotool`, `ydotool`).
 *
 * A Wayland compositor has no global input injection API by design, so a
 * Wayland client can only be served by uinput tools. Both families are wrapped
 * here behind one interface; every method reports `{ok, detail}` and never
 * throws, because a missing daemon must fail one step, not the whole plan.
 *
 * The module deliberately depends on nothing inside the project (it repeats the
 * session-type rule of `driver.sessionType()`) so it stays importable on its own.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Every backend name this module understands, in preference order per session. */
export const INPUT_BACKENDS = ['xtest', 'ydotool', 'dotool', 'none']

/** Same rule as `driver.sessionType()`, kept local so this file imports no module. */
function sessionKind() {
  if (process.env.XDG_SESSION_TYPE) return process.env.XDG_SESSION_TYPE
  return process.env.WAYLAND_DISPLAY ? 'wayland' : 'x11'
}

/**
 * Absolute path of an executable on `$PATH`, or null.
 *
 * Resolved with `fs.accessSync` instead of `command -v`: detection must not
 * spawn a process, and it has to be cheap enough to run inside `doctor`.
 */
export function executableOnPath(name) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch { /* not here, keep looking */ }
  }
  return null
}

/**
 * Pick the input backend for this session.
 *
 * `NIMBUS_INPUT_BACKEND` overrides detection (useful for a Wayland session that
 * has a working XWayland, or for testing on a machine without uinput); an
 * unknown value is ignored rather than silently produced, so a typo cannot hide
 * behind a working default.
 */
export function detectInputBackend(session = sessionKind()) {
  const override = String(process.env.NIMBUS_INPUT_BACKEND ?? '').trim().toLowerCase()
  if (INPUT_BACKENDS.includes(override)) return override
  if (session === 'x11') return 'xtest'
  if (executableOnPath('dotool')) return 'dotool'
  if (executableOnPath('ydotool')) return 'ydotool'
  return 'none'
}

/** One line for `doctor`: what the backend is and what it needs. */
export function describeBackend(name) {
  if (name === 'xtest') return 'xtest (xdotool, X11)'
  if (name === 'dotool') return 'dotool (uinput, Wayland)'
  if (name === 'ydotool') {
    // ydotool is only a client; without ydotoold even a correct binary fails.
    const socket = process.env.YDOTOOL_SOCKET || '/tmp/.ydotool_socket'
    return `ydotool (uinput, Wayland)${existsSync(socket) ? '' : ` · no daemon at ${socket}`}`
  }
  if (name === 'none') return 'none (install dotool or ydotool)'
  return `unknown backend "${name}" (expected ${INPUT_BACKENDS.join(', ')})`
}

// --------------------------------------------------------------------------- //
// Tool plumbing
// --------------------------------------------------------------------------- //

/** Run one external tool to completion; resolves with code and output, never rejects. */
function execTool(command, args, { input, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: 127, stdout: '', stderr: String(error.message) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish({ code: 124, stdout, stderr: `${stderr}\n[timeout after ${timeout}ms]` })
    }, timeout)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => finish({ code: 127, stdout, stderr: String(error.message) }))
    // Resolve on process exit, not on 'close': tools that fork into the
    // background (wl-copy keeps serving the selection) leave the inherited pipes
    // open, so 'close' would only arrive after a timeout - which is exactly how
    // layout-sensitive text used to fall back to US keycodes.
    child.on('exit', (code, signal) => {
      const stopped = signal ? 128 : (code ?? 0)
      setTimeout(() => finish({ code: stopped, stdout, stderr }), 20)
    })
    child.on('close', (code) => finish({ code: code ?? 0, stdout, stderr }))
    // `input` is the whole command stream for dotool and the typed text for ydotool.
    child.stdin.on('error', () => { /* the tool may exit before reading stdin */ })
    child.stdin.end(input ?? '')
  })
}

/** Flatten a tool result into the `{ok, detail}` shape every method returns. */
function verdict(result, detail) {
  if (result.code === 0) return { ok: true, detail }
  const message = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return { ok: false, detail: message }
}

/** Clamp a scroll amount to a sane number of wheel clicks. */
function wheelSteps(amount) {
  return Math.max(1, Math.min(20, Math.round(Math.abs(Number(amount) || 0))))
}

// --------------------------------------------------------------------------- //
// ydotool: keycodes, because the tool speaks Linux input event codes
// --------------------------------------------------------------------------- //

/**
 * Modifiers and keys Nimbus reaches for, mapped to Linux keycodes
 * (`/usr/include/linux/input-event-codes.h`). Only ydotool 1.x speaks these;
 * 0.1.x wants key names, see YDOTOOL_NAMES.
 */
const YDOTOOL_KEYCODES = {
  ctrl: 29, control: 29, alt: 56, shift: 42, super: 125, meta: 125, win: 125,
  return: 28, enter: 28, escape: 1, esc: 1, tab: 15, backspace: 14, delete: 111,
  space: 57, up: 103, down: 108, left: 105, right: 106,
  home: 102, end: 107, pageup: 104, pagedown: 109,
  xf86audiolowervolume: 114, xf86audioraisevolume: 115, xf86audiomute: 113,
  a: 30, b: 48, c: 46, d: 32, e: 18, f: 33, g: 34, h: 35, i: 23, j: 36,
  k: 37, l: 38, m: 50, n: 49, o: 24, p: 25, q: 16, r: 19, s: 31, t: 20,
  u: 22, v: 47, w: 17, x: 45, y: 21, z: 44,
  0: 11, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10,
}

/** Keycode for one element of a combination, or a message explaining the gap. */
function ydotoolKeycode(part) {
  const code = YDOTOOL_KEYCODES[part.trim().toLowerCase()]
  if (code === undefined) return { error: `ydotool: no keycode mapped for "${part}"` }
  return { code }
}

/**
 * `ydotool key` arguments for "ctrl+shift+t": modifiers and key are pressed in
 * order and released in reverse, which is what a real chord looks like.
 */
function ydotoolKeyArgs(combination) {
  const parts = String(combination).split('+').map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return { error: 'ydotool: empty key combination' }
  const codes = []
  for (const part of parts) {
    const { code, error } = ydotoolKeycode(part)
    if (error) return { error }
    codes.push(code)
  }
  const args = ['key']
  for (const code of codes) args.push(`${code}:1`)
  for (const code of [...codes].reverse()) args.push(`${code}:0`)
  return { args }
}

/** ydotool button codes: 0xC0 left, 0xC1 middle, 0xC2 right, 0xC4/0xC5 wheel. */
const YDOTOOL_BUTTONS = { 1: '0xC0', 2: '0xC1', 3: '0xC2' }

/**
 * The same keys as names, which ydotool 0.1.x expects: `key ctrl+a` instead of
 * `key 29:1 30:1 30:0 29:0`. Uppercase letters and digits pass through.
 */
const YDOTOOL_NAMES = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift',
  super: 'super', meta: 'super', win: 'super',
  return: 'enter', enter: 'enter', escape: 'esc', esc: 'esc', tab: 'tab',
  backspace: 'backspace', delete: 'delete', space: 'space',
  up: 'up', down: 'down', left: 'left', right: 'right',
  home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown',
  xf86audiolowervolume: 'volumedown', xf86audioraisevolume: 'volumeup',
  xf86audiomute: 'mute',
}

/** One `key` argument for ydotool 0.1.x, e.g. "ctrl+shift+t". */
function ydotoolSequence(combination) {
  const parts = String(combination).split('+').map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return { error: 'ydotool: empty key combination' }
  const names = []
  for (const part of parts) {
    const key = part.toLowerCase()
    if (YDOTOOL_NAMES[key]) {
      names.push(YDOTOOL_NAMES[key])
    } else if (/^f\d{1,2}$/.test(key) || /^[a-z0-9]$/.test(key)) {
      names.push(key)
    } else {
      return { error: `ydotool: no key mapped for "${part}"` }
    }
  }
  return { sequence: names.join('+') }
}

/**
 * Which ydotool generation is installed. 0.1.x presses key *names* and takes
 * buttons 1/2/3; 1.x presses `keycode:state` pairs and 0xC0 button codes. The
 * two are not compatible, so every call has to know which one it talks to.
 */
let ydotoolFlavorPromise = null
function ydotoolFlavor() {
  if (!ydotoolFlavorPromise) {
    // Probing with a real call is not an option: both generations open
    // /dev/uinput before they parse their arguments, and `--help` is unknown to
    // 0.1.x. The bundled help text inside the binary is unambiguous instead.
    ydotoolFlavorPromise = Promise.resolve().then(() => {
      const binary = executableOnPath('ydotool')
      if (!binary) return 'modern'
      try {
        const text = readFileSync(binary).toString('latin1')
        if (text.includes('<key sequence>')) return 'legacy'
        return 'modern'
      } catch {
        return 'modern'
      }
    })
  }
  return ydotoolFlavorPromise
}

/**
 * Type text through the clipboard.
 *
 * ydotool 0.1.x types US keycodes only: umlauts, "ß" and most punctuation come
 * out as the wrong characters. Putting the text on the Wayland clipboard and
 * pressing ctrl+v is exact, layout independent and fast; the previous clipboard
 * content is restored afterwards.
 */
async function typeViaClipboard(text) {
  if (!executableOnPath('wl-copy')) {
    process.stderr.write('[nimbus] wl-copy missing; typing keycodes\n')
    return null
  }
  const previous = await execTool('wl-paste', ['--no-newline'], { timeout: 1500 })
  const copied = await execTool('wl-copy', [], { input: String(text), timeout: 4000 })
  if (copied.code !== 0) {
    process.stderr.write(`[nimbus] wl-copy failed (${copied.code}): `
      + `${(copied.stderr || '').trim().slice(0, 120)}; typing keycodes\n`)
    return null
  }
  return {
    restore: async () => {
      if (previous.code !== 0 || !previous.stdout) return
      await execTool('wl-copy', [], { input: previous.stdout, timeout: 3000 })
    },
  }
}

/** Type one line of text through ydotool's stdin, which avoids quoting problems. */
async function ydotoolTypeLine(line) {
  const result = await execTool('ydotool', ['type', '--file', '-'], { input: line })
  return result.code === 0 ? null : (result.stderr.trim() || 'ydotool type failed')
}

/** Type one line with ydotool 0.1.x, which has no stdin mode (`--file -`). */
async function legacyTypeLine(line) {
  const result = await execTool('ydotool', ['type', '--key-delay', '6', line])
  return result.code === 0 ? null : (result.stderr.trim() || 'ydotool type failed')
}

/** ydotool backend: one short-lived client process per action. */
function ydotoolInput() {
  /** Press Return: a chord with no modifier, syntax depending on the generation. */
  async function returnPress() {
    const flavor = await ydotoolFlavor()
    if (flavor === 'legacy') {
      const { sequence, error } = ydotoolSequence('Return')
      if (error) return error
      const result = await execTool('ydotool', ['key', '--key-delay', '6', sequence])
      return result.code === 0 ? null : (result.stderr.trim() || 'ydotool key failed')
    }
    const { args, error } = ydotoolKeyArgs('Return')
    if (error) return error
    const result = await execTool('ydotool', args)
    return result.code === 0 ? null : (result.stderr.trim() || 'ydotool key failed')
  }

  return {
    name: 'ydotool',

    async typeText(text, { submit = false } = {}) {
      const content = String(text)
      let typed = 0
      let typedVia = 'keycodes'
      // The clipboard path is exact for umlauts and punctuation on both
      // generations, so it is tried first.
      const clipboard = await typeViaClipboard(content)
      if (clipboard) {
        try {
          const { sequence } = ydotoolSequence('ctrl+v')
          const flavor = await ydotoolFlavor()
          const args = flavor === 'legacy'
            ? ['key', '--key-delay', '6', sequence]
            : ydotoolKeyArgs('ctrl+v').args
          const pasted = await execTool('ydotool', args)
          if (pasted.code !== 0) return verdict(pasted, 'ydotool ctrl+v')
          typed = content.length
          typedVia = 'clipboard'
          // The target reads the selection asynchronously: restoring it in the
          // same tick made the app paste the *previous* clipboard content (which
          // is exactly how the mangled URL above ended up in a search field).
          await new Promise((done) => setTimeout(done, 300))
        } finally {
          await clipboard.restore()
        }
      } else {
        const flavor = await ydotoolFlavor()
        const lines = content.split('\n')
        for (const [index, line] of lines.entries()) {
          if (line.length) {
            const failure = flavor === 'legacy'
              ? await legacyTypeLine(line)
              : await ydotoolTypeLine(line)
            if (failure) return { ok: false, detail: failure }
            typed += line.length
          }
          if (index < lines.length - 1) {
            const failure = await returnPress()
            if (failure) return { ok: false, detail: failure }
          }
        }
      }
      if (submit) {
        const failure = await returnPress()
        if (failure) return { ok: false, detail: failure }
      }
      return { ok: true, detail: `${typed} characters via ydotool (${typedVia})`, characters: typed }
    },

    async pressKey(combination, { repeat = 1 } = {}) {
      const flavor = await ydotoolFlavor()
      let args
      if (flavor === 'legacy') {
        const { sequence, error } = ydotoolSequence(combination)
        if (error) return { ok: false, detail: error }
        args = ['key', '--key-delay', '6', sequence]
      } else {
        const built = ydotoolKeyArgs(combination)
        if (built.error) return { ok: false, detail: built.error }
        args = built.args
      }
      for (let i = 0; i < Math.max(1, repeat); i += 1) {
        const result = await execTool('ydotool', args)
        if (result.code !== 0) return verdict(result, `ydotool key ${combination}`)
      }
      return { ok: true, detail: `key ${combination} via ydotool` }
    },

    async click(x, y, { button = 1 } = {}) {
      const flavor = await ydotoolFlavor()
      let moved
      if (flavor === 'legacy') {
        // ydotool 0.1.x only moves *relative* to the current pointer and has no
        // --absolute. Push the pointer into the top-left corner first (the
        // compositor clamps it there), then the offset is the absolute target.
        const home = await execTool('ydotool', ['mousemove', '-20000', '-20000'])
        if (home.code !== 0) return verdict(home, 'ydotool mousemove home')
        moved = await execTool('ydotool',
          ['mousemove', String(Math.round(x)), String(Math.round(y))])
      } else {
        moved = await execTool('ydotool',
          ['mousemove', '--absolute', String(Math.round(x)), String(Math.round(y))])
      }
      if (moved.code !== 0) return verdict(moved, 'ydotool mousemove')
      let code
      if (flavor === 'legacy') {
        // 1 left, 2 right, 3 middle.
        code = button === 2 ? '3' : button === 3 ? '2' : '1'
      } else {
        code = YDOTOOL_BUTTONS[button]
      }
      if (!code) return { ok: false, detail: `ydotool: unsupported mouse button ${button}` }
      const clicked = await execTool('ydotool', ['click', code])
      return verdict(clicked, `click ${button} at ${Math.round(x)},${Math.round(y)} via ydotool`)
    },

    async scroll(amount) {
      const flavor = await ydotoolFlavor()
      const steps = wheelSteps(amount)
      const up = Number(amount) >= 0
      if (flavor === 'legacy') {
        // Wheel is buttons 4 (up) and 5 (down); 0.1.x has no --repeat.
        for (let i = 0; i < steps; i += 1) {
          const result = await execTool('ydotool', ['click', up ? '4' : '5'])
          if (result.code !== 0) return verdict(result, 'ydotool wheel')
        }
        return { ok: true, detail: `scroll ${steps} via ydotool` }
      }
      const code = up ? '0xC4' : '0xC5'
      const result = await execTool('ydotool', ['click', '--repeat', String(steps), code])
      return verdict(result, `scroll ${Math.round(Number(amount) || 0)} via ydotool`)
    },
  }
}


function dotoolInput() {
  return {
    name: 'dotool',

    async typeText(text, { submit = false } = {}) {
      // dotool reads one command per line, so a newline inside the text has to
      // become an explicit Return instead of being part of the `type` argument.
      const lines = String(text).split('\n')
      const script = []
      let typed = 0
      for (const [index, line] of lines.entries()) {
        if (line.length) {
          script.push(`type ${line}`)
          typed += line.length
        }
        if (index < lines.length - 1) script.push('key Return')
      }
      if (submit) script.push('key Return')
      if (!script.length) return { ok: true, detail: '0 characters via dotool', characters: 0 }
      const result = await dotoolRun(script, `${typed} characters via dotool`)
      return result.ok ? { ...result, characters: typed } : result
    },

    async pressKey(combination) {
      // dotool takes key names directly ("key ctrl+shift+t", "key Return").
      return dotoolRun([`key ${combination}`], `key ${combination} via dotool`)
    },

    async click(x, y, { button = 1 } = {}) {
      const name = DOTOOL_BUTTONS[button]
      if (!name) return { ok: false, detail: `dotool: unsupported mouse button ${button}` }
      const script = [
        `mouseto ${Math.round(x)} ${Math.round(y)}`,
        `click ${name}`,
      ]
      return dotoolRun(script, `click ${button} at ${Math.round(x)},${Math.round(y)} via dotool`)
    },

    async scroll(amount) {
      const direction = Number(amount) >= 0 ? 'up' : 'down'
      const script = Array.from({ length: wheelSteps(amount) }, () => `wheel ${direction}`)
      return dotoolRun(script, `scroll ${Math.round(Number(amount) || 0)} via dotool`)
    },
  }
}

// --------------------------------------------------------------------------- //
// XTest and the empty backend
// --------------------------------------------------------------------------- //

/** X11 backend, the same xdotool calls the driver has always made. */
function xtestInput() {
  return {
    name: 'xtest',

    async typeText(text, { submit = false } = {}) {
      const value = String(text)
      const result = await execTool('xdotool',
        ['type', '--clearmodifiers', '--delay=0', '--', value])
      if (result.code !== 0) return verdict(result, 'xdotool type')
      if (submit) {
        const enter = await execTool('xdotool', ['key', '--clearmodifiers', 'Return'])
        if (enter.code !== 0) return verdict(enter, 'xdotool key Return')
      }
      return { ok: true, detail: `${value.length} characters via xdotool`, characters: value.length }
    },

    async pressKey(combination, { repeat = 1 } = {}) {
      const result = await execTool('xdotool',
        ['key', '--clearmodifiers', '--repeat', String(Math.max(1, repeat)), String(combination)])
      return verdict(result, `key ${combination} via xdotool`)
    },

    async click(x, y, { button = 1 } = {}) {
      const result = await execTool('xdotool', ['mousemove', String(Math.round(x)),
        String(Math.round(y)), 'click', String(button)])
      return verdict(result, `click ${button} at ${Math.round(x)},${Math.round(y)} via xdotool`)
    },

    async scroll(amount) {
      const button = Number(amount) >= 0 ? 5 : 4
      const result = await execTool('xdotool',
        ['click', '--repeat', String(wheelSteps(amount)), String(button)])
      return verdict(result, `scroll ${Math.round(Number(amount) || 0)} via xdotool`)
    },
  }
}

/**
 * The last resort: a session without an input path still plans and speaks, it
 * just cannot touch keyboards. Every method explains what is missing, so the
 * step executor can show that instead of a stack trace.
 */
function noneInput() {
  // Async like the real backends, so `await` and `.catch()` behave the same.
  const refusal = async () => ({
    ok: false,
    detail: 'no input backend: install dotool or ydotool for uinput, or set NIMBUS_INPUT_BACKEND',
  })
  return {
    name: 'none',
    typeText: refusal,
    pressKey: refusal,
    click: refusal,
    scroll: refusal,
  }
}

/** Wrap one backend behind the four methods the driver needs. */
/** Path of the absolute-pointer helper shipped next to the overlay. */
const POINTER_HELPER = fileURLToPath(new URL('../overlay/pointer.py', import.meta.url))

/**
 * Click at an absolute position through /dev/uinput.
 *
 * Relative motion is unusable for an agent: the compositor scales it by the
 * pointer acceleration curve, so "move to 960,540" lands somewhere else. The
 * helper creates a virtual pointer with absolute axes, which maps linearly onto
 * the screen. Coordinates are the 0..32767 range libinput expects.
 */
export async function clickAbsolutely(absX, absY, { button = 1 } = {}) {
  if (process.env.NIMBUS_TRACE) {
    process.stderr.write(`[trace] absolute click ${absX},${absY}\n`)
  }
  const python = executableOnPath('python3')
  if (!python) return { ok: false, detail: 'python3 missing for the absolute pointer' }
  const result = await execTool(python, [POINTER_HELPER, 'click',
    String(Math.round(absX)), String(Math.round(absY)), String(button)], { timeout: 6000 })
  return verdict(result, `absolute click ${Math.round(absX)},${Math.round(absY)}`)
}

/** Scroll through the same absolute pointer (wheel buttons 4 and 5). */
export async function scrollAbsolutely(up, steps) {
  const python = executableOnPath('python3')
  if (!python) return { ok: false, detail: 'python3 missing for the absolute pointer' }
  const result = await execTool(python, [POINTER_HELPER, 'scroll',
    up ? 'up' : 'down', String(Math.max(1, steps))], { timeout: 8000 })
  return verdict(result, `absolute scroll ${up ? 'up' : 'down'} ${steps}`)
}

export function createInput(backend = detectInputBackend()) {
  if (backend === 'ydotool') return ydotoolInput()
  if (backend === 'dotool') return dotoolInput()
  if (backend === 'xtest') return xtestInput()
  return noneInput()
}
