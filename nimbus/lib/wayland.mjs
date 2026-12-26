/**
 * D-Bus client for the Nimbus GNOME Shell helper.
 *
 * On Wayland a normal process can neither list/focus windows nor read the
 * framebuffer. The Nimbus extension (`wayland/gnome-extension/`) does that
 * inside the Shell and exports one small interface:
 *
 *   bus name   org.nimbus.Helper
 *   object     /org/nimbus/Helper
 *   interface  org.nimbus.Helper1
 *   methods    ListWindows()      -> (s) JSON [{id,title,class,focused}]
 *              ActiveWindow()    -> (s) JSON {id,title,class} or {}
 *              FocusWindow(u id) -> (b)
 *              Screenshot()      -> (s) base64 PNG of the current monitor
 *              Toggle()          -> () the signal the daemon listens to
 *
 * There is deliberately no npm dependency: `gdbus` (glib2) is spawned with an
 * argument list, never through a shell, and every call has a timeout. No
 * function here throws; a missing extension degrades to `{ok: false}` or null
 * so that callers can keep working without it.
 */

import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

/** Session-bus identity of the helper; keep in sync with the extension. */
export const BUS_NAME = 'org.nimbus.Helper'
export const OBJECT_PATH = '/org/nimbus/Helper'
export const INTERFACE = 'org.nimbus.Helper1'

// The probe only answers "is the extension there", so it must be short: it runs
// on the daemon's hot path (window lookup, typing into a window).
const PROBE_TIMEOUT_MS = 1500
const CALL_TIMEOUT_MS = 3000
// The extension answers Screenshot() from its own 3 s timer; leave the round
// trip a little more room before the gdbus child is killed.
const SCREENSHOT_TIMEOUT_MS = 6000
// A keystroke must not spawn gdbus, but an extension enabled later should be
// picked up without a restart. Five seconds is short enough for both.
const PROBE_CACHE_MS = 5000
// A 4K PNG is a few megabytes; base64 adds a third on top of that.
const MAX_OUTPUT = 4 * 1024 * 1024
const SCREENSHOT_MAX_OUTPUT = 64 * 1024 * 1024

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

// --------------------------------------------------------------------------- //
// gdbus process
// --------------------------------------------------------------------------- //

let gdbusPath

/** Absolute path of the gdbus binary, or null when it is not installed. */
export function gdbusExecutable() {
  if (gdbusPath !== undefined) return gdbusPath
  gdbusPath = null
  for (const directory of String(process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, 'gdbus')
    try {
      accessSync(candidate, constants.X_OK)
      gdbusPath = candidate
      break
    } catch { /* not in this directory */ }
  }
  return gdbusPath
}

/** Whether the gdbus client (package libglib2.0-bin) is available. */
export function gdbusAvailable() {
  return gdbusExecutable() !== null
}

/** One short, human-readable line out of a failed gdbus run. */
function describeFailure(error, stderr) {
  const text = `${stderr ?? ''}\n${error?.message ?? ''}`.trim()
  if (/not provided by any \.service files|ServiceUnknown|NameHasNoOwner/i.test(text)) {
    return `${BUS_NAME} is not on the session bus`
  }
  if (/GDBus\.Error:org\.freedesktop\.DBus\.Error\.(AccessDenied|AuthFailed)/i.test(text)) {
    return `access to ${BUS_NAME} denied`
  }
  if (/ENOENT/.test(text)) return 'gdbus could not be run'
  const line = text.split('\n').map((entry) => entry.trim()).filter(Boolean).pop() ?? ''
  return line.replace(/^Error:\s*/, '').slice(0, 240) || 'gdbus failed'
}

/**
 * Invoke one helper method.
 *
 * @param {string} method method name of `org.nimbus.Helper1`
 * @param {string[]} [args] GVariant text for the in-arguments
 * @param {{timeout?: number, maxBuffer?: number}} [options]
 * @returns {Promise<{ok: true, stdout: string, stderr: string}
 *   | {ok: false, error: string}>}
 */
function call(method, args = [], options = {}) {
  const timeout = options.timeout ?? CALL_TIMEOUT_MS
  const maxBuffer = options.maxBuffer ?? MAX_OUTPUT
  return new Promise((resolve) => {
    if (!gdbusAvailable()) {
      resolve({ ok: false, error: 'gdbus not on PATH (package libglib2.0-bin)' })
      return
    }
    // execFile takes an argv: no shell, so ids and titles can never turn into
    // commands. `call` itself takes no untrusted text, but this stays true even
    // if the helper interface grows an argument that comes from an instruction.
    execFile('gdbus', ['call', '--session',
      '--dest', BUS_NAME,
      '--object-path', OBJECT_PATH,
      '--method', `${INTERFACE}.${method}`,
      ...args], {
      timeout,
      maxBuffer,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ ok: false, error: 'helper reply too large for the output buffer' })
          return
        }
        if (error.killed) {
          resolve({ ok: false, error: `no reply within ${timeout} ms` })
          return
        }
        resolve({ ok: false, error: describeFailure(error, stderr) })
        return
      }
      resolve({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

// --------------------------------------------------------------------------- //
// Availability (cached probe)
// --------------------------------------------------------------------------- //

let probeCache = { at: 0, promise: null }

/**
 * Ask the helper whether it is there, at most once per cache window.
 *
 * The probe is `ActiveWindow()`: it is the cheapest method that proves both the
 * bus name and the interface are served by a working extension. The promise is
 * cached (not just the result) so concurrent callers share one gdbus process.
 *
 * @param {{force?: boolean}} [options]
 * @returns {Promise<{ok: boolean, error: string}>} never rejects
 */
export function helperStatus({ force = false } = {}) {
  const now = Date.now()
  if (!force && probeCache.promise && now - probeCache.at < PROBE_CACHE_MS) {
    return probeCache.promise
  }
  probeCache = { at: now, promise: probeOnce() }
  return probeCache.promise
}

async function probeOnce() {
  try {
    if (!gdbusAvailable()) {
      return { ok: false, error: 'gdbus not on PATH (package libglib2.0-bin)' }
    }
    const reply = await call('ActiveWindow', [], { timeout: PROBE_TIMEOUT_MS })
    if (!reply.ok) return { ok: false, error: reply.error }
    return { ok: true, error: '' }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** Whether the GNOME helper answers on the session bus; cached for 5 s. */
export async function helperAvailable() {
  try {
    return (await helperStatus()).ok === true
  } catch {
    return false
  }
}

// --------------------------------------------------------------------------- //
// GVariant text parsing
// --------------------------------------------------------------------------- //

/**
 * Split the inside of a GVariant tuple into its top-level elements.
 *
 * Commas, brackets and braces inside a quoted string must not split; both quote
 * characters occur in gdbus output (see decodeStringReply).
 */
function splitElements(text) {
  const elements = []
  let current = ''
  let depth = 0
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quote) {
      current += character
      if (character === '\\' && index + 1 < text.length) {
        current += text[index + 1]
        index += 1
        continue
      }
      if (character === quote) quote = null
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      current += character
      continue
    }
    if (character === '(' || character === '[' || character === '{') depth += 1
    else if (character === ')' || character === ']' || character === '}') depth -= 1
    if (character === ',' && depth === 0) {
      elements.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (current.trim()) elements.push(current)
  return elements.map((element) => element.trim())
}

/** First element of a printed tuple, e.g. `('x',)` -> `'x'`; null otherwise. */
function firstElement(reply) {
  const text = String(reply ?? '').trim()
  if (!text.startsWith('(') || !text.endsWith(')')) return null
  const elements = splitElements(text.slice(1, -1))
  return elements.length ? elements[0] : null
}

/** Resolve GVariant text escapes (`\\`, `\"`, `\n`, `\uXXXX`, ...). */
function unescapeVariantString(body) {
  let out = ''
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]
    if (character !== '\\') {
      out += character
      continue
    }
    const next = body[index + 1]
    if (next === undefined) break
    index += 1
    if (next === 'u' || next === 'U') {
      const width = next === 'u' ? 4 : 8
      const code = Number.parseInt(body.slice(index + 1, index + 1 + width), 16)
      if (Number.isFinite(code)) {
        out += String.fromCodePoint(code)
        index += width
        continue
      }
      out += next
      continue
    }
    const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', 0: '\0' }
    out += simple[next] ?? next
  }
  return out
}

/** Decode one tuple element: a quoted string, or the raw text as a fallback. */
function decodeElement(element) {
  const value = String(element).trim()
  const quote = value[0]
  if ((quote === "'" || quote === '"') && value.length >= 2 && value.endsWith(quote)) {
    // The closing quote must not be escaped (a printed reply never does that).
    let backslashes = 0
    for (let index = value.length - 2; index >= 0 && value[index] === '\\'; index -= 1) {
      backslashes += 1
    }
    if (backslashes % 2 === 0) return unescapeVariantString(value.slice(1, -1))
  }
  return value
}

/**
 * Decode the string returned by a `(s)` method.
 *
 * gdbus prints replies with `g_variant_print(value, TRUE)`, i.e. a tuple whose
 * string is single-quoted, or double-quoted when the JSON itself contains a
 * single quote: `('{"id":1}',)` or `("Tom's \"x\"",)`. Both forms are decoded
 * here, including backslash escapes and non-ASCII text.
 *
 * Exported for tests: the parser is the part that can be checked without a
 * running Shell.
 *
 * @param {string} reply stdout of `gdbus call`
 * @returns {string|null} null when the reply is not a printable tuple
 */
export function decodeStringReply(reply) {
  const element = firstElement(reply)
  if (element === null) return null
  return decodeElement(element)
}

/**
 * Decode the boolean returned by a `(b)` method (`(true,)` / `(false,)`).
 * Exported for tests, like decodeStringReply.
 *
 * @param {string} reply stdout of `gdbus call`
 * @returns {boolean|null} null when the reply is not a boolean tuple
 */
export function decodeBooleanReply(reply) {
  const element = firstElement(reply)
  if (element === null) return null
  const value = String(element).replace(/^(?:boolean|@b)\s+/, '').trim()
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

/**
 * Width/height of a PNG from its IHDR chunk.
 *
 * PNG layout: 8 byte signature, 4 byte chunk length, the ASCII type "IHDR",
 * then width and height as big-endian uint32 at offsets 16 and 20.
 *
 * @param {Buffer} data
 * @returns {{width: number, height: number}|null} null when it is not a PNG
 */
export function pngSize(data) {
  if (!Buffer.isBuffer(data) || data.length < 24) return null
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (data[index] !== PNG_SIGNATURE[index]) return null
  }
  if (data.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  if (!width || !height) return null
  return { width, height }
}

// --------------------------------------------------------------------------- //
// Methods
// --------------------------------------------------------------------------- //

/** Keep only what Nimbus uses; ids leave as strings, like xdotool's ids. */
function normaliseWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  // Meta window ids are positive integers; 0 and null mean "no window".
  const id = Number(raw.id)
  if (!Number.isInteger(id) || id <= 0) return null
  return {
    id: String(Math.trunc(id)),
    title: typeof raw.title === 'string' ? raw.title : '',
    class: typeof raw.class === 'string' ? raw.class : '',
    focused: raw.focused === true,
  }
}

/**
 * Every application window the Shell knows, bottom-to-top.
 *
 * @returns {Promise<{ok: boolean, windows: Array<{id: string, title: string,
 *   class: string, focused: boolean}>, error?: string}>} never rejects
 */
export async function listWindows() {
  const reply = await call('ListWindows', [], { timeout: CALL_TIMEOUT_MS })
  if (!reply.ok) return { ok: false, windows: [], error: reply.error }
  const payload = decodeStringReply(reply.stdout)
  if (payload === null) return { ok: false, windows: [], error: 'unparsable ListWindows reply' }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch {
    return { ok: false, windows: [], error: 'ListWindows did not return JSON' }
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, windows: [], error: 'ListWindows did not return an array' }
  }
  return { ok: true, windows: parsed.map(normaliseWindow).filter(Boolean) }
}

/**
 * The focused window, or `{ok: true, window: null}` when nothing has focus.
 *
 * @returns {Promise<{ok: boolean, window: {id: string, title: string,
 *   class: string, focused: boolean}|null, error?: string}>} never rejects
 */
export async function activeWindow() {
  const reply = await call('ActiveWindow', [], { timeout: PROBE_TIMEOUT_MS })
  if (!reply.ok) return { ok: false, window: null, error: reply.error }
  const payload = decodeStringReply(reply.stdout)
  if (!payload) return { ok: true, window: null }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch {
    return { ok: false, window: null, error: 'ActiveWindow did not return JSON' }
  }
  const window = normaliseWindow(parsed)
  if (!window && parsed && typeof parsed === 'object' && Object.keys(parsed).length) {
    return { ok: false, window: null, error: 'ActiveWindow returned an unusable window' }
  }
  return { ok: true, window }
}

/**
 * Activate one window by the id from listWindows().
 *
 * @param {string|number} id
 * @returns {Promise<{ok: boolean, error?: string}>} never rejects
 */
export async function focusWindow(id) {
  const numeric = Number(id)
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return { ok: false, error: `invalid window id ${JSON.stringify(String(id))}` }
  }
  // uint32: the explicit type annotation keeps the argument unambiguous even
  // when gdbus cannot introspect the remote method.
  const reply = await call('FocusWindow', [`uint32 ${Math.trunc(numeric)}`], {
    timeout: CALL_TIMEOUT_MS,
  })
  if (!reply.ok) return { ok: false, error: reply.error }
  const focused = decodeBooleanReply(reply.stdout)
  if (focused === null) return { ok: false, error: 'unparsable FocusWindow reply' }
  return focused ? { ok: true } : { ok: false, error: 'the helper did not find that window' }
}

/**
 * PNG screenshot of the current monitor, taken by the Shell.
 *
 * @returns {Promise<{ok: true, data: Buffer, width: number, height: number}
 *   | {ok: false, error: string}>} never rejects
 */
export async function screenshotPng() {
  const reply = await call('Screenshot', [], {
    timeout: SCREENSHOT_TIMEOUT_MS,
    maxBuffer: SCREENSHOT_MAX_OUTPUT,
  })
  if (!reply.ok) return { ok: false, error: reply.error }
  const base64 = decodeStringReply(reply.stdout)
  if (!base64) return { ok: false, error: 'the helper returned no screenshot' }
  // Buffer.from ignores whitespace and aborts on junk; pngSize then rejects
  // anything that is not a real PNG, so a truncated reply cannot be used.
  const data = Buffer.from(base64, 'base64')
  if (!data.length) return { ok: false, error: 'the helper returned an unreadable screenshot' }
  const size = pngSize(data)
  if (!size) return { ok: false, error: 'the helper reply is not a PNG' }
  return { ok: true, data, width: size.width, height: size.height }
}
