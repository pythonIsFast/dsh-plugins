/**
 * Nimbus - DSH host plugin.
 *
 * The plugin owns the lifecycle of the Nimbus daemon: at profile activation it
 * starts `bin/nimbus.mjs serve`, which spawns the GTK overlay (top-centre
 * capsule, blob, annotations, global hotkey) and listens on a UNIX socket. The
 * daemon is also what the agent drives:
 *
 *   nimbus_run      execute a typed or spoken instruction on the desktop
 *   nimbus_stop     cancel immediately (same path as Esc Esc and the Stop dot)
 *   nimbus_status   daemon, overlay, speech and the last measured run
 *   nimbus_show     draw on the overlay: say, annotate, or move the agent cursor
 *
 * Everything is one implementation: the tool, the `/nimbus` command, the
 * overlay's own hotkey and the CLI all call the same engine, so the latency the
 * agent sees is the latency the user sees.
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createIpcClient, ipcRequest } from './lib/ipc.mjs'
import { SYSTEM_PROMPT, VERIFY_PROMPT, parsePlan, parseVerdict, withConfidence, withContext,
  withVision } from './lib/planner.mjs'
import { runtimeDir, sessionType, socketPath } from './lib/driver.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const CLI = join(ROOT, 'bin', 'nimbus.mjs')

/** Resolved options with the documented defaults from cordis.patch.yml. */
function resolveConfig(config = {}) {
  return {
    hotkey: config.hotkey ?? 'Alt+Shift+space',
    escapeDoubleMs: Number(config.escapeDoubleMs ?? 700),
    cursorSpeed: Number(config.cursorSpeed ?? 1),
    language: config.language ?? 'de',
    browserCommand: config.browserCommand ?? '',
    showSteps: config.showSteps ?? true,
    overlayAutoStart: config.overlayAutoStart ?? true,
    alwaysListen: config.alwaysListen ?? false,
    planner: config.planner ?? 'llm',
    plannerProvider: config.plannerProvider ?? '',
    plannerModel: config.plannerModel ?? '',
    plannerEffort: config.plannerEffort ?? '',
    // Whisper size for the final transcript: "small" (default, accurate) or
    // "base" (about twice as fast, noticeably weaker on German).
    whisperModel: config.whisperModel ?? '',
    // "vosk" (live partials + whisper refine) or "whisper" (one recogniser only).
    recognizer: config.recognizer ?? '',
    // Vision: the planner gets a screenshot of the whole screen. On by default
    // because that is what makes "click the best offer" possible at all; the
    // picture goes to the model provider, so it can be switched off.
    vision: config.vision ?? true,
    visionWidth: Number(config.visionWidth ?? 1600),
  }
}

function socketPathFor(display) {
  return socketPath(display)
}

export function apply(ctx, config = {}) {
  const options = resolveConfig(config)
  const display = process.env.DISPLAY ?? ':0'
  const socketFile = socketPathFor(display)
  const logFile = join(runtimeDir(), 'daemon.log')
  let daemonChild = null
  let startedAt = 0
  // Once per plugin lifetime, not per request: the missing Wayland capabilities
  // are a property of the session, not of the instruction.
  let waylandNoticeLogged = false

  // The plugin runs inside DSH, whose stderr is not where a user looks; keep a
  // small log next to the daemon's for planner and lifecycle diagnosis.
  const pluginLog = join(runtimeDir(), 'plugin.log')
  const log = (line) => {
    process.stderr.write(`[nimbus] ${line}\n`)
    try { appendFileSync(pluginLog, `${new Date().toISOString()} ${line}\n`) } catch { /* read-only */ }
  }

  /** Everything that must be released when the plugin unloads. */
  const disposers = []

  async function daemonStatus(timeout = 800) {
    return ipcRequest(socketFile, { type: 'status' }, { timeout })
  }

  /**
   * The optional Wayland input layer (`lib/uinput.mjs`).
   *
   * Loaded lazily and tolerantly: on X11 typing goes through xdotool and the
   * module may be absent, which must not keep the plugin from loading.
   */
  async function inputModule() {
    try { return await import('./lib/uinput.mjs') } catch { return null }
  }

  /**
   * What this session can do.
   *
   * Typing and clicking work on Wayland through uinput; window control and
   * screenshots stay X11-only until the GNOME helper extension answers D-Bus.
   */
  async function capabilities() {
    const session = sessionType()
    const uinput = await inputModule()
    let inputBackend = process.env.NIMBUS_INPUT_BACKEND || null
    if (!inputBackend) {
      try { inputBackend = uinput?.detectInputBackend?.() ?? null } catch { inputBackend = null }
    }
    // 'none' means nothing usable was found; report it as "no backend" so the
    // daemon log and the status output stay honest instead of naming a backend.
    if (inputBackend === 'none') inputBackend = null
    if (!inputBackend && session === 'x11') inputBackend = 'xdotool'
    // Windows and screenshots are not an X11 privilege any more: the GNOME
    // helper answers them on Wayland. Probing it here keeps the reported
    // capabilities honest instead of repeating the session type.
    const wayland = await import('./lib/wayland.mjs').catch(() => null)
    const helper = wayland ? await wayland.helperAvailable().catch(() => false) : false
    const windowControl = session === 'x11' || helper
    return {
      sessionType: session,
      inputBackend,
      windows: windowControl,
      screenshots: windowControl,
    }
  }

  /** Start the daemon unless one is already answering on this display. */
  async function ensureDaemon() {
    const probe = await daemonStatus(500)
    if (probe?.type === 'status') return { running: true, status: probe, started: false }
    if (!existsSync(CLI)) return { running: false, reason: `missing ${CLI}` }
    const caps = await capabilities()
    if (caps.sessionType !== 'x11' && !waylandNoticeLogged) {
      waylandNoticeLogged = true
      log(`session type is ${caps.sessionType}: typing and clicking use `
        + `${caps.inputBackend ?? 'no input backend (see docs/WAYLAND.md)'}; `
        + 'window focus and screenshots need the GNOME helper extension')
    }
    try { mkdirSync(runtimeDir(), { recursive: true }) } catch { /* exists */ }
    const out = openSync(logFile, 'a')
    daemonChild = spawn(process.execPath, [CLI, 'serve',
      '--display', display,
      '--hotkey', options.hotkey,
      '--escape-double-ms', String(options.escapeDoubleMs),
      '--language', options.language,
      '--always-listen', String(options.alwaysListen),
      '--planner', String(options.planner),
      '--vision', String(options.vision),
      '--vision-width', String(options.visionWidth),
      ...(options.whisperModel ? ['--whisper-model', String(options.whisperModel)] : []),
      ...(options.recognizer ? ['--recognizer', String(options.recognizer)] : []),
      ...(caps.inputBackend ? ['--input-backend', caps.inputBackend] : []),
      ...(options.browserCommand ? ['--browser-command', options.browserCommand] : []),
    ], {
      detached: false,
      stdio: ['ignore', out, out],
      env: process.env,
    })
    daemonChild.on('exit', (code, signal) => {
      if (code !== 0 && code !== null) log(`daemon exited with ${code} ${signal ?? ''}`)
      daemonChild = null
    })
    startedAt = Date.now()
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status = await daemonStatus(300)
      if (status?.type === 'status') return { running: true, status, started: true }
      await new Promise((done) => setTimeout(done, 60))
    }
    return { running: false, reason: `daemon did not answer within 3 s (see ${logFile})` }
  }

  function stopDaemon() {
    ipcRequest(socketFile, { type: 'shutdown' }, { timeout: 600 }).catch(() => {})
    if (daemonChild) {
      try { daemonChild.kill('SIGTERM') } catch { /* already gone */ }
      daemonChild = null
    }
  }

  /** One tool-facing request with a friendly error instead of a throw. */
  async function request(message, timeout) {
    const ensured = await ensureDaemon()
    if (!ensured.running) return { ok: false, error: ensured.reason }
    const reply = await ipcRequest(socketFile, message, { timeout })
    return reply ?? { ok: false, error: 'no reply' }
  }

  // ------------------------------------------------------------------------ //
  // Planner: every spoken sentence is planned by the model
  // ------------------------------------------------------------------------ //

  const llm = ctx.get?.('llm')
  const defaultModel = ctx.get?.('agentDefaultModel')
  const attachments = ctx.get?.('attachments')
  let plannerClient = null

  /**
   * Store one screenshot as a durable attachment and return its image block.
   *
   * The llm service accepts images only as attachment references, so the bytes
   * have to go through the attachment service: it validates and normalises the
   * raster, and the request serializer picks the variant the model route allows.
   */
  async function imageBlock(image) {
    if (!attachments || !image?.data) return null
    try {
      const ref = await attachments.saveImage({
        data: Buffer.from(String(image.data), 'base64'),
        mediaType: image.mediaType || 'image/jpeg',
        name: 'nimbus-screen.jpg',
      })
      return { type: 'image', attachment: ref }
    } catch (error) {
      log(`vision: attachment refused: ${error?.message ?? error}`)
      return null
    }
  }

  /** Ask the configured model to turn one sentence into a JSON plan. */
  async function askModel(text, confidence = null, engine = null, context = null,
                          image = null, screen = null, mode = 'plan') {
    if (!llm) return null
    const selection = defaultModel?.currentSelection?.() ?? {}
    log(`planner selection: ${JSON.stringify(selection)}`)
    const provider = options.plannerProvider || selection.provider
    const model = options.plannerModel || selection.model
    if (!provider || !model) {
      log('planner: no provider/model selected')
      return null
    }
    let effort
    try {
      const info = await llm.resolveModelInfo(provider, model)
      const supported = (info?.reasoning?.efforts ?? []).map((entry) => entry.id)
      effort = options.plannerEffort || (supported.includes('low') ? 'low' : undefined)
    } catch { /* model metadata optional */ }
    const picture = await imageBlock(image)
    const verifying = mode === 'verify'
    const system = verifying ? VERIFY_PROMPT : SYSTEM_PROMPT
    const prompt = verifying
      ? `Ziel: ${text}\nBisher ausgeführt: ${context || 'nichts'}`
        + (picture ? '\nEin Screenshot des aktuellen Bildschirms liegt bei.' : '')
      : withVision(withContext(withConfidence(text, confidence, engine), context),
                   picture ? image : null, screen)
    let output = ''
    const stream = llm.stream({
      provider,
      model,
      ...(effort ? { reasoningEffort: effort } : {}),
      system,
      messages: [{ role: 'user',
                   content: [{ type: 'text', text: prompt },
                             ...(picture ? [picture] : [])] }],
      maxTokens: verifying ? 400 : 600,
      temperature: 0,
    })
    const started = Date.now()
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') output += chunk.text
    }
    log(`model ${provider}/${model} answered in ${Date.now() - started} ms (${output.length} chars)`)
    if (!output.trim()) log('model returned no text')
    const parsed = verifying ? parseVerdict(output) : parsePlan(output)
    // A silent "null" makes the daemon fall back to the local patterns without a
    // trace; keep the rejected answer so the reason is visible in the log.
    if (!parsed) log(`model answer rejected (${verifying ? 'verdict' : 'plan'}): `
      + `${output.replace(/\s+/g, ' ').slice(0, 200)}`)
    return parsed
  }

  if (llm && options.planner === 'llm') {
    plannerClient = createIpcClient({
      path: socketFile,
      log: (line) => log(`planner: ${line}`),
      hello: { type: 'hello', role: 'planner', pid: process.pid, capabilities: { llm: true } },
      onMessage: (message) => {
        if (message.type !== 'interpret') {
          if (message.type !== 'welcome' && message.type !== 'planner-ready') {
            log(`planner: message ${message.type}`)
          }
          return
        }
        log(`planner: interpret ${message.id}: ${String(message.text).slice(0, 60)}` +
          (message.confidence == null ? '' : ` (${Math.round(message.confidence * 100)} %)`) +
          (message.image ? ` + ${message.image.width}x${message.image.height} screenshot` : ''))
        askModel(String(message.text ?? ''), message.confidence ?? null,
                 message.engine ?? null, message.context ?? null,
                 message.image ?? null, message.screen ?? null,
                 message.mode === 'verify' ? 'verify' : 'plan')
          .then((plan) => plannerClient?.send({ type: 'plan', id: message.id, plan }))
          .catch((error) => {
            log(`planner failed: ${error?.message ?? error}`)
            plannerClient?.send({ type: 'plan', id: message.id, plan: null })
          })
      },
    })
    disposers.push(() => plannerClient?.close())
  }

  // ------------------------------------------------------------------------ //
  // Tools
  // ------------------------------------------------------------------------ //

  const tools = ctx.get?.('tools')

  if (tools && options.overlayAutoStart) {
    const runTool = {
      name: 'nimbus_run',
      description: 'Drive the Linux desktop from one natural-language instruction and show it in the Nimbus overlay. Handles opening applications, typing text into the focused or named window, web searches, filling a form with Tab order, clicks, keys and scrolling. Returns the plan with per-step measured milliseconds. When the result says the instruction is unsupported, perform the task with your own tools instead - the overlay can still be used for narration.',
      parameters: {
        type: 'object',
        properties: {
          instruction: {
            type: 'string',
            description: 'One imperative instruction, for example "open the files app", "type Hello world into the text editor", "search the web for xdotool", "fill the form with name: Anna, email: anna@example.com", "click 640 400", "press ctrl+l".',
          },
          timeoutMs: {
            type: 'number',
            description: 'How long to wait for the run before answering with a timeout. Defaults to 30000.',
          },
        },
        required: ['instruction'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            intent: { type: 'string' },
            totalMs: { type: 'number' },
            steps: { type: 'array', items: { type: 'object' } },
            reason: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const timeout = Number(args.timeoutMs ?? 30000)
        const reply = await request({ type: 'run', text: String(args.instruction ?? ''),
                                      source: 'tool' }, timeout + 5000)
        if (reply.type === 'result') return reply.result
        return { ok: false, reason: reply.error ?? 'no result from the Nimbus daemon' }
      },
    }

    const stopTool = {
      name: 'nimbus_stop',
      description: 'Stop the running Nimbus task immediately. Identical to pressing Escape twice, the overlay Stop dot, or the start hotkey again.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute() {
        const reply = await request({ type: 'cancel', reason: 'tool' }, 3000)
        return { ok: reply.ok !== false, stopped: true }
      },
    }

    const statusTool = {
      name: 'nimbus_status',
      description: 'Report the Nimbus daemon: whether the overlay is up, the configured hotkey and language, whether speech recognition is available, and the last instruction with its measured total time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute() {
        const capabilitiesResult = await capabilities()
        const reply = await daemonStatus(1500)
        if (reply?.type !== 'status') {
          const ensured = await ensureDaemon()
          return {
            running: ensured.running,
            socket: socketFile,
            display,
            options,
            capabilities: capabilitiesResult,
            reason: ensured.reason ?? null,
          }
        }
        return { running: true, socket: socketFile, options, ...reply,
          capabilities: capabilitiesResult }
      },
    }

    const showTool = {
      name: 'nimbus_show',
      description: 'Use the Nimbus overlay to tell the user something or point at the screen: action "say" shows a narration bubble, "annotate" draws a rectangle or circle with an optional label, "cursor" moves the agent dot and can click. Coordinates are screen pixels.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['say', 'annotate', 'cursor', 'hide'] },
          text: { type: 'string', description: 'Text for action say.' },
          shape: { type: 'string', enum: ['rect', 'circle'], description: 'Shape for action annotate.' },
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
          label: { type: 'string' },
          kind: { type: 'string', enum: ['move', 'click'], description: 'Cursor intent.' },
          ttlMs: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        const ensured = await ensureDaemon()
        if (!ensured.running) return { ok: false, reason: ensured.reason }
        const message = args.action === 'say'
          ? { type: 'say', text: args.text ?? '', ttlMs: args.ttlMs ?? 5000 }
          : args.action === 'annotate'
            ? { type: 'annotate', shape: args.shape ?? 'rect', x: args.x ?? 0, y: args.y ?? 0,
                w: args.w ?? 120, h: args.h ?? 60, label: args.label ?? '', ttlMs: args.ttlMs ?? 4000 }
            : args.action === 'cursor'
              ? { type: 'cursor', x: args.x ?? 0, y: args.y ?? 0, kind: args.kind ?? 'move' }
              : { type: 'hide' }
        const reply = await ipcRequest(socketFile, message, { timeout: 2500 })
        return { ok: reply.ok !== false, action: args.action }
      },
    }

    for (const tool of [runTool, stopTool, statusTool, showTool]) {
      disposers.push(tools.register(tool))
    }
  }

  // ------------------------------------------------------------------------ //
  // /nimbus command: same implementation as the tools, for the user
  // ------------------------------------------------------------------------ //

  const commands = ctx.get?.('commands')
  log(`services: tools=${Boolean(tools)} commands=${Boolean(commands)} llm=${Boolean(llm)} defaultModel=${Boolean(defaultModel)}`)
  if (commands && typeof commands.register === 'function') {
    const disposer = commands.register({
      definitionId: '@local/dsh-nimbus',
      name: 'nimbus',
      description: 'Drive the desktop: /nimbus <instruction>, /nimbus on|off, /nimbus stop, /nimbus status',
      input: { hint: '<instruction> | stop | status' },
      recordInput: true,
      async handler(invocation) {
        const raw = String(invocation?.rawInput ?? '').trim()
        log(`command /nimbus ${JSON.stringify(raw)} (session ${invocation?.agent?.session?.id ?? '?'})`)
        if (!raw) {
          return { kind: 'error', text: 'usage: /nimbus open the files app | /nimbus stop | /nimbus status' }
        }
        if (/^(stop|stopp|cancel|abbrechen)$/i.test(raw)) {
          const reply = await request({ type: 'cancel', reason: 'command' }, 3000)
          return reply.ok === false
            ? { kind: 'error', text: `Nimbus did not answer: ${reply.error}` }
            : { kind: 'success', text: 'Nimbus stopped.' }
        }
        if (/^(on|an|start|listen)$/i.test(raw)) {
          try {
            const reply = await request({ type: 'on' }, 6000)
            if (reply.ok === false) {
              log(`command on failed: ${reply.error}`)
              return { kind: 'error', text: `Nimbus did not answer: ${reply.error ?? 'unknown'}` }
            }
            return { kind: 'success', text: 'Nimbus is listening.' }
          } catch (error) {
            log(`command on threw: ${error?.message ?? error}`)
            return { kind: 'error', text: `Nimbus error: ${error?.message ?? error}` }
          }
        }
        if (/^(off|aus|sleep|mute)$/i.test(raw)) {
          try {
            const reply = await request({ type: 'off' }, 6000)
            if (reply.ok === false) {
              log(`command off failed: ${reply.error}`)
              return { kind: 'error', text: `Nimbus did not answer: ${reply.error ?? 'unknown'}` }
            }
            return { kind: 'success', text: 'Nimbus is off.' }
          } catch (error) {
            log(`command off threw: ${error?.message ?? error}`)
            return { kind: 'error', text: `Nimbus error: ${error?.message ?? error}` }
          }
        }
        if (/^status$/i.test(raw)) {
          const reply = await daemonStatus(1500)
          return { kind: 'success', text: JSON.stringify(reply, null, 2) }
        }
        const reply = await request({ type: 'run', text: raw }, 60000)
        if (reply?.type !== 'result') {
          return { kind: 'error', text: `Nimbus did not answer: ${reply.error ?? 'unknown error'}` }
        }
        const result = reply.result
        const head = result.ok ? 'ok' : (result.cancelled ? 'cancelled' : 'failed')
        // Planning time and executed steps are separate facts: a plan without
        // steps used to be printed as "llm_plan, 0 ms", which reads as if the
        // model had answered instantly instead of deciding not to act.
        const count = result.plannedCount ?? result.steps?.length ?? 0
        const bits = [result.intent]
        if (result.plannedMs != null) bits.push(`plan ${Math.round(result.plannedMs)} ms`)
        bits.push(count ? `${count} step${count === 1 ? '' : 's'}` : 'no action')
        if (count) bits.push(`ran ${Math.round(result.totalMs)} ms`)
        if (result.confidence != null) bits.push(`heard ${Math.round(result.confidence * 100)} %`)
        const lines = [`${head} (${bits.join(', ')})`]
        if (result.say) lines.push(`  answer: ${String(result.say).slice(0, 200)}`)
        for (const step of result.steps ?? []) {
          lines.push(`  ${step.ok ? '-' : 'x'} ${Math.round(step.ms)} ms  ${step.label}`)
        }
        if (!result.ok && result.reason) lines.push(`reason: ${result.reason}`)
        return { kind: result.ok ? 'success' : 'error', text: lines.join('\n') }
      },
    })
    if (typeof disposer === 'function') disposers.push(disposer)
    log('command /nimbus registered')
  } else {
    log('command /nimbus NOT registered: commands service missing')
  }

  // ------------------------------------------------------------------------ //
  // Lifecycle
  // ------------------------------------------------------------------------ //

  if (options.overlayAutoStart) {
    ensureDaemon().then((ensured) => {
      if (!ensured.running) log(`daemon not running: ${ensured.reason}`)
      else if (ensured.started) log(`daemon ready on ${display}; hotkey ${options.hotkey}`)
    })
  }

  const dispose = () => {
    for (const disposer of disposers) {
      try { disposer?.() } catch { /* best effort */ }
    }
    if (daemonChild) stopDaemon()
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'nimbus: daemon and tool lifecycle')
  }
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', dispose)
  }
  return dispose
}

export const name = '@local/dsh-nimbus'
// Hardware dependencies: apply() registers the tools and /nimbus at load time,
// so it must run after these services exist. Without the declaration Cordis
// applies the plugin in parallel and ctx.get() returns undefined on a cold
// start - the tools and the command then silently never register.
export const inject = ['tools', 'commands', 'llm']
