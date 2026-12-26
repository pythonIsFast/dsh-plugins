/**
 * X11 desktop driving primitives for Nimbus.
 *
 * Every function is a thin, measured wrapper around an external tool that is
 * present on a stock Ubuntu/Zorin X11 desktop: `xdotool` for input and window
 * management, the freedesktop `.desktop` database for launching applications,
 * and `xdg-settings` for the default browser. No native module, no daemon.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInput, detectInputBackend } from './uinput.mjs'

/** Wall-clock milliseconds with sub-millisecond resolution. */
export const now = () => Number(process.hrtime.bigint()) / 1e6

/**
 * Run a command and resolve with its exit code and output.
 * @param {string} command
 * @param {string[]} args
 * @param {{input?: string, timeout?: number, env?: NodeJS.ProcessEnv}} [options]
 */
export function run(command, args = [], options = {}) {
  if (process.env.NIMBUS_TRACE) {
    process.stderr.write(`[trace] ${command} ${args.join(' ')}\n`)
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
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
      finish({ code: 124, stdout, stderr: `${stderr}\n[timeout after ${options.timeout}ms]` })
    }, options.timeout ?? 15000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => finish({ code: 127, stdout, stderr: String(error.message) }))
    child.on('close', (code) => finish({ code: code ?? 0, stdout, stderr }))
    if (options.input !== undefined) child.stdin.end(options.input)
    else child.stdin.end()
  })
}

/** xdotool wrapper: one process per action, chained subcommands when possible. */
export async function xdotool(args, options = {}) {
  return run('xdotool', args, { timeout: 8000, ...options })
}

/** Launch a detached process that survives the caller (applications, browsers). */
export function spawnDetached(command, args = []) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.unref()
  return child.pid
}

/** Display geometry in pixels. */
export async function displayGeometry() {
  const result = await xdotool(['getdisplaygeometry'])
  const [width, height] = result.stdout.trim().split(/\s+/).map(Number)
  return { width: width || 1280, height: height || 800 }
}

/** Pointer position. */
export async function pointer() {
  const result = await xdotool(['getmouselocation', '--shell'])
  const values = Object.fromEntries(result.stdout.trim().split('\n').map((line) => {
    const [key, value] = line.split('=')
    return [key, value]
  }))
  return { x: Number(values.X ?? 0), y: Number(values.Y ?? 0) }
}

/** Search visible windows; returns numeric ids in stacking order. */
export async function searchWindows({ className, name, pid }) {
  const args = ['search', '--onlyvisible']
  if (className) args.push('--class', className)
  if (name) args.push('--name', name)
  if (pid) args.push('--pid', String(pid))
  const result = await xdotool(args)
  return result.stdout.trim().split('\n').map((line) => line.trim()).filter(Boolean)
}

/**
 * Find application windows by case-insensitive substring on WM_CLASS or title.
 *
 * xdotool's `--class`/`--name` filters are POSIX regexes without inline flags, so
 * a pattern that has to be case-insensitive cannot be expressed there. Matching
 * happens in JavaScript instead, on the same `visibleWindows()` snapshot.
 */
export async function findWindows({ klass = '', name = '', limit = 6 } = {}) {
  const needleClass = String(klass).toLowerCase()
  const needleName = String(name).toLowerCase()
  const found = []
  for (const id of (await visibleWindows()).reverse()) {
    if (!(await isRealWindow(id))) continue
    const title = (await windowTitle(id)).toLowerCase()
    const className = (await windowClass(id)).toLowerCase()
    if (className.includes('nimbus-overlay')) continue
    const classHit = needleClass && className.includes(needleClass)
    const nameHit = needleName && title.includes(needleName)
    if (!needleClass && !needleName) found.push({ id, title, className })
    else if (classHit || nameHit) found.push({ id, title, className })
    if (found.length >= limit) break
  }
  return found
}

export async function windowTitle(id) {
  const result = await xdotool(['getwindowname', String(id)])
  return result.code === 0 ? result.stdout.trim() : ''
}

export async function windowGeometry(id) {
  const result = await xdotool(['getwindowgeometry', '--shell', String(id)])
  const values = Object.fromEntries(result.stdout.trim().split('\n').map((line) => {
    const [key, value] = line.split('=')
    return [key, value]
  }))
  return {
    x: Number(values.X ?? 0), y: Number(values.Y ?? 0),
    width: Number(values.WIDTH ?? 0), height: Number(values.HEIGHT ?? 0),
  }
}

/** Focus a window without stealing it through the window manager. */
export async function focusWindow(id) {
  await xdotool(['windowraise', String(id)])
  const activated = await xdotool(['windowactivate', '--sync', String(id)])
  if (activated.code !== 0) await xdotool(['windowfocus', String(id)])
  await xdotool(['windowraise', String(id)])
  return activated.code === 0
}

/** Every window id currently known to the server (mapped or not). */
export async function allWindows() {
  const result = await xdotool(['search', '--name', '.*'])
  return new Set(result.stdout.trim().split('\n').map((line) => line.trim()).filter(Boolean))
}

/**
 * Mapped, reasonably sized windows, newest last.
 * `--class .` matches any window that has a WM_CLASS, which is what real
 * application toplevels have; helper windows usually have none.
 */
export async function visibleWindows() {
  const result = await xdotool(['search', '--onlyvisible', '--class', '.'])
  return result.stdout.trim().split('\n').map((line) => line.trim()).filter(Boolean)
}

/** Whether a window is mapped and large enough to be an application window. */
export async function isRealWindow(id) {
  const geometry = await windowGeometry(id)
  return geometry.width >= 40 && geometry.height >= 40
}

/** WM_CLASS of one window (second field), empty when unreadable. */
export async function windowClass(id) {
  const result = await run('xprop', ['-id', String(id), 'WM_CLASS'])
  const match = /= "?([^",]+)"?/.exec(result.stdout)
  if (!match) return ''
  const parts = result.stdout.split(',').map((part) => part.trim().replace(/"/g, ''))
  return (parts[1] ?? match[1] ?? '').trim()
}

/**
 * Wait for any window that was not present in `before`.
 * Universal: works for applications without StartupWMClass and for helper
 * processes that map their real window a second later.
 */
export async function waitForNewWindow(before, { timeout = 8000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const fresh = (await visibleWindows()).filter((id) => !before.has(id))
    const real = []
    for (const id of fresh) {
      if (await isRealWindow(id)) real.push(id)
    }
    if (real.length) {
      const titled = []
      for (const id of real) {
        if (await windowTitle(id)) titled.push(id)
      }
      return (titled.length ? titled : real).pop()
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return null
}

/** Block until a window matching the selector maps, or time out. */
export async function waitForWindow({ className, name, pid, timeout = 6000 }) {
  const args = ['search', '--sync', '--onlyvisible']
  if (className) args.push('--class', className)
  if (name) args.push('--name', name)
  if (pid) args.push('--pid', String(pid))
  const result = await xdotool(args, { timeout })
  const id = result.stdout.trim().split('\n').filter(Boolean).pop()
  return id ? id.trim() : null
}

// --------------------------------------------------------------------------- //
// Input backend
// --------------------------------------------------------------------------- //

// Detected once and cached: the session type does not change while a daemon
// runs, and probing $PATH on every keystroke would be waste.
let cachedBackend = null
let cachedInput = null

/** The input backend in use: 'xtest' | 'ydotool' | 'dotool' | 'none'. */
export function inputBackend() {
  if (!cachedBackend) cachedBackend = detectInputBackend(sessionType())
  return cachedBackend
}

/** Shared backend handle; lazily created so 'none' costs nothing until used. */
function uinput() {
  if (!cachedInput) cachedInput = createInput(inputBackend())
  return cachedInput
}

/**
 * Call one uinput method and reshape its `{ok, detail}` result like the xdotool
 * functions: callers read `error` on failure and `characters` after typing.
 */
async function forward(method, ...args) {
  const result = await uinput()[method](...args)
  return { ...result, error: result.ok ? '' : result.detail }
}

/**
 * Type text through the X keyboard. Long or non-ASCII strings are chunked so a
 * single xdotool invocation never exceeds a sane argument length.
 */
export async function typeText(text, { submit = false, delay = 0 } = {}) {
  // X11 keeps the proven xdotool path below; a Wayland session has no XTest and
  // goes through the uinput backend instead.
  if (inputBackend() !== 'xtest') return forward('typeText', text, { submit })
  const chunks = []
  const limit = 240
  for (const line of String(text).split('\n')) {
    for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit))
    if (line.length === 0) chunks.push('')
  }
  for (const chunk of chunks) {
    if (chunk.length > 0) {
      const result = await xdotool(['type', '--clearmodifiers', `--delay=${delay}`, '--', chunk])
      if (result.code !== 0) return { ok: false, error: result.stderr.trim() || 'xdotool type failed' }
    }
    if (chunks.length > 1) await xdotool(['key', '--clearmodifiers', 'Return'])
  }
  if (submit) await xdotool(['key', '--clearmodifiers', 'Return'])
  return { ok: true, characters: String(text).length }
}

/** Press a key combination, e.g. "ctrl+a", "Return", "Tab". */
export async function pressKey(combination, { repeat = 1 } = {}) {
  if (inputBackend() !== 'xtest') return forward('pressKey', combination, { repeat })
  const result = await xdotool(['key', '--clearmodifiers', '--repeat', String(repeat), combination])
  return { ok: result.code === 0, error: result.stderr.trim() }
}

export async function click(x, y, { button = 1 } = {}) {
  if (inputBackend() !== 'xtest') return forward('click', x, y, { button })
  const result = await xdotool(['mousemove', String(Math.round(x)), String(Math.round(y)),
    'click', String(button)])
  return { ok: result.code === 0 }
}

export async function scroll(amount) {
  if (inputBackend() !== 'xtest') return forward('scroll', amount)
  const button = amount >= 0 ? 5 : 4
  const times = Math.max(1, Math.min(20, Math.round(Math.abs(amount))))
  const args = ['click', '--repeat', String(times), String(button)]
  const result = await xdotool(args)
  return { ok: result.code === 0 }
}

// --------------------------------------------------------------------------- //
// Application database
// --------------------------------------------------------------------------- //

// Honour XDG_DATA_DIRS: a test profile can point this at its own applications
// directory, and a distribution may install entries outside /usr/share.
const DATA_DIRS = (process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share')
  .split(':').map((entry) => entry.trim()).filter(Boolean)
const DESKTOP_DIRS = [
  ...DATA_DIRS.map((dir) => join(dir, 'applications')),
  join(homedir(), '.local/share/applications'),
  '/var/lib/flatpak/exports/share/applications',
  join(homedir(), '.local/share/flatpak/exports/share/applications'),
]

/** Words people actually say mapped to .desktop ids or search terms. */
const ALIASES = {
  browser: ['firefox', 'chromium', 'google-chrome', 'microsoft-edge', 'org.mozilla.firefox'],
  brauser: ['firefox', 'chromium', 'microsoft-edge'],
  internet: ['firefox', 'chromium', 'microsoft-edge'],
  editor: ['gnome-text-editor', 'code', 'gedit', 'kate'],
  texteditor: ['gnome-text-editor', 'gedit'],
  'text editor': ['gnome-text-editor', 'gedit'],
  'text-editor': ['gnome-text-editor', 'gedit'],
  schreibprogramm: ['org.gnome.TextEditor', 'libreoffice-writer'],
  files: ['org.gnome.Nautilus', 'nautilus'],
  dateien: ['org.gnome.Nautilus', 'nautilus'],
  dateimanager: ['org.gnome.Nautilus', 'nautilus'],
  'file manager': ['org.gnome.Nautilus', 'nautilus'],
  terminal: ['org.gnome.Terminal', 'gnome-terminal', 'kitty', 'alacritty'],
  konsole: ['org.gnome.Terminal', 'gnome-terminal'],
  calculator: ['org.gnome.Calculator', 'gnome-calculator'],
  rechner: ['org.gnome.Calculator', 'gnome-calculator'],
  taschenrechner: ['org.gnome.Calculator', 'gnome-calculator'],
  settings: ['org.gnome.Settings', 'gnome-control-center'],
  einstellungen: ['org.gnome.Settings', 'gnome-control-center'],
  clock: ['xclock', 'org.gnome.clocks'],
  uhr: ['xclock', 'org.gnome.clocks'],
  monitor: ['org.gnome.SystemMonitor', 'gnome-system-monitor'],
  vscode: ['code', 'com.visualstudio.code'],
  code: ['code', 'com.visualstudio.code'],
  steam: ['steam', 'com.valvesoftware.Steam'],
  music: ['org.gnome.Music'],
  fotos: ['org.gnome.Shotwell', 'org.gnome.eog'],
}

let desktopCache = null

/** Read every visible desktop entry once and keep the fields Nimbus needs. */
export function desktopEntries() {
  if (desktopCache) return desktopCache
  const entries = []
  for (const dir of DESKTOP_DIRS) {
    let names = []
    try { names = readdirSync(dir) } catch { continue }
    for (const file of names) {
      if (!file.endsWith('.desktop')) continue
      const path = join(dir, file)
      let raw
      try {
        if (!statSync(path).isFile()) continue
        raw = readFileSync(path, 'utf8')
      } catch { continue }
      const fields = {}
      for (const line of raw.split('\n')) {
        const match = /^([A-Za-z0-9-]+(?:\[[^\]]+\])?)=(.*)$/.exec(line.trim())
        if (!match) continue
        if (!(match[1] in fields)) fields[match[1]] = match[2]
      }
      if (fields.Hidden === 'true') continue
      entries.push({
        id: file.replace(/\.desktop$/, ''),
        path,
        name: fields['Name[de]'] || fields.Name || file,
        nameEn: fields.Name || file,
        generic: fields['GenericName[de]'] || fields.GenericName || '',
        exec: fields.Exec || '',
        wmClass: fields.StartupWMClass || '',
        noDisplay: fields.NoDisplay === 'true',
        terminal: fields.Terminal === 'true',
        categories: fields.Categories || '',
      })
    }
  }
  desktopCache = entries
  return entries
}

/** Split a desktop Exec line into an argv, dropping field codes. */
export function execArgv(exec) {
  const argv = []
  const tokens = exec.match(/"[^"]*"|\S+/g) ?? []
  for (const token of tokens) {
    const value = token.replace(/^"|"$/g, '')
    if (/^%[fFuUdDnNickvm]$/.test(value)) continue
    argv.push(value)
  }
  return argv
}

/** Case-insensitive scoring for one spoken app name against one entry. */
function scoreEntry(entry, query) {
  const q = query.toLowerCase().trim()
  if (!q) return 0
  const name = entry.name.toLowerCase()
  const id = entry.id.toLowerCase()
  const generic = entry.generic.toLowerCase()
  if (name === q || id === q) return 100
  if (name.startsWith(q) || id.startsWith(q)) return 80
  if (name.includes(q) || id.includes(q)) return 60
  if (generic && generic.includes(q)) return 40
  const words = q.split(/\s+/).filter((w) => w.length > 2)
  if (words.length && words.every((w) => name.includes(w) || id.includes(w))) return 35
  return 0
}

/**
 * Resolve a spoken application name to a launchable desktop entry.
 * @param {string} query
 * @param {{includeHidden?: boolean}} [options]
 */
export function resolveApp(query, options = {}) {
  const entries = desktopEntries()
  const alias = ALIASES[query.toLowerCase().trim()]
  if (alias) {
    for (const wanted of alias) {
      const hit = entries.find((entry) => entry.id === wanted || entry.id.toLowerCase() === wanted.toLowerCase())
      if (hit) return { ...hit, matchedBy: 'alias' }
    }
  }
  const ranked = entries
    .filter((entry) => options.includeHidden || !entry.noDisplay || scoreEntry(entry, query) >= 80)
    .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.length - b.entry.name.length)
  if (!ranked.length) return null
  return { ...ranked[0].entry, matchedBy: 'name', score: ranked[0].score }
}

/** The user's default browser, as an executable argv. */
export async function defaultBrowser() {
  const settings = await run('xdg-settings', ['get', 'default-web-browser'], { timeout: 3000 })
  const id = settings.stdout.trim().replace(/\.desktop$/, '')
  if (id) {
    const entry = desktopEntries().find((candidate) => candidate.id === id)
    if (entry?.exec) return { argv: execArgv(entry.exec), id, name: entry.name }
  }
  const fallback = desktopEntries().find((entry) =>
    /WebBrowser/i.test(entry.categories) && !entry.noDisplay)
  if (fallback?.exec) return { argv: execArgv(fallback.exec), id: fallback.id, name: fallback.name }
  return { argv: ['xdg-open'], id: 'xdg-open', name: 'xdg-open' }
}

/** Launch a resolved desktop entry and return immediately. */
export function launchEntry(entry) {
  const argv = execArgv(entry.exec)
  const [command, ...rest] = argv
  const pid = spawnDetached(command, rest)
  return { pid, command: argv.join(' ') }
}

/** Launch an arbitrary argv detached. */
export function launchArgv(argv) {
  const [command, ...rest] = argv
  return { pid: spawnDetached(command, rest), command: argv.join(' ') }
}

/** Whether an executable exists on PATH. */
export async function hasExecutable(name) {
  const result = await run('sh', ['-lc', `command -v ${JSON.stringify(name)}`], { timeout: 3000 })
  return result.code === 0 && result.stdout.trim().length > 0
}

/** X11 or Wayland? Nimbus's driver needs X11 semantics. */
export function sessionType() {
  if (process.env.XDG_SESSION_TYPE) return process.env.XDG_SESSION_TYPE
  return process.env.WAYLAND_DISPLAY ? 'wayland' : 'x11'
}

/** Every place the daemon socket may live, most specific first. */
export function runtimeDirCandidates() {
  const candidates = []
  if (process.env.NIMBUS_RUNTIME_DIR) candidates.push(process.env.NIMBUS_RUNTIME_DIR)
  if (process.env.XDG_RUNTIME_DIR) candidates.push(join(process.env.XDG_RUNTIME_DIR, 'nimbus'))
  candidates.push(join(process.env.HOME || homedir(), '.cache', 'nimbus'))
  candidates.push(join(tmpdir(), `nimbus-${process.getuid?.() ?? 0}`))
  return candidates
}

/**
 * The daemon socket for one display.
 *
 * A caller can be sandboxed away from the directory the daemon actually uses
 * (read-only $XDG_RUNTIME_DIR), so an existing socket wins over the first
 * writable directory: connecting needs no write permission.
 */
export function socketPath(display) {
  const safe = String(display).replace(/[^0-9A-Za-z]/g, '') || 'x0'
  for (const directory of runtimeDirCandidates()) {
    const candidate = join(directory, `daemon-${safe}.sock`)
    if (existsSync(candidate)) return candidate
  }
  return join(runtimeDir(), `daemon-${safe}.sock`)
}

/**
 * A writable directory for the daemon socket and its log.
 *
 * `$XDG_RUNTIME_DIR` is the correct place, but it is not always writable (a
 * sandboxed caller, a read-only /run for another user), and a socket cannot be
 * created through a read-only mount, so each candidate is probed for real.
 */
export function runtimeDir() {
  const candidates = []
  if (process.env.NIMBUS_RUNTIME_DIR) candidates.push(process.env.NIMBUS_RUNTIME_DIR)
  if (process.env.XDG_RUNTIME_DIR) candidates.push(join(process.env.XDG_RUNTIME_DIR, 'nimbus'))
  candidates.push(join(process.env.HOME || homedir(), '.cache', 'nimbus'))
  candidates.push(join(tmpdir(), `nimbus-${process.getuid?.() ?? 0}`))
  for (const directory of candidates) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      accessSync(directory, constants.W_OK)
      return directory
    } catch { /* try the next candidate */ }
  }
  return candidates[candidates.length - 1]
}
