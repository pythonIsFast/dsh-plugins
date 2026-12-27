#!/usr/bin/env node
/**
 * Nimbus command line.
 *
 *   nimbus serve     engine + overlay daemon (hotkey, voice, IPC)
 *   nimbus run       execute one instruction without a daemon
 *   nimbus send      push one protocol message to a running daemon
 *   nimbus toggle    flip the daemon's listening state (keyboard shortcut)
 *   nimbus overlay   run only the overlay process
 *   nimbus status    report daemon state and configuration
 *   nimbus stop      cancel whatever is running
 *   nimbus asr       transcribe one WAV file, or list installed speech models
 *   nimbus doctor    check the machine prerequisites
 *
 * `serve` is what the DSH plugin starts. Everything it does goes through the
 * same engine the tests measure, so the reported milliseconds are the product's.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { createEngine } from '../lib/engine.mjs'
import { createIpcServer, ipcRequest } from '../lib/ipc.mjs'
import { click, run, runtimeDir, sessionType, socketPath, typeText } from '../lib/driver.mjs'
import { captureScreen, scaleClickPlan } from '../lib/vision.mjs'
import { gdbusAvailable, helperStatus } from '../lib/wayland.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OVERLAY = join(ROOT, 'overlay', 'overlay.py')
const ASR = join(ROOT, 'overlay', 'asr.py')

// Below this mean word confidence the transcript is treated as "not understood"
// instead of being planned: a wrong action is worse than asking again. Clean
// fixture audio scores 0.88-0.94 with the small model, the Bluetooth headset's
// microphone around 0.5-0.7.
const LOW_CONFIDENCE = 0.45

const argv = process.argv.slice(2)
const command = argv[0] ?? 'status'

const BOOLEAN_FLAGS = new Set(['json', 'quiet', 'list', 'opaque', 'no-grab', 'replace',
  'no-overlay', 'help', 'online'])

/** `--flag`, `--flag value` and `--flag=value`; positionals keep their order. */
function parseArgs(list) {
  const options = { _: [] }
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i]
    if (!token.startsWith('--')) { options._.push(token); continue }
    const body = token.slice(2)
    const eq = body.indexOf('=')
    if (eq > 0) { options[body.slice(0, eq)] = body.slice(eq + 1); continue }
    const next = list[i + 1]
    if (BOOLEAN_FLAGS.has(body) || next === undefined || next.startsWith('--')) {
      options[body] = true
    } else {
      options[body] = next
      i += 1
    }
  }
  return options
}

const options = parseArgs(argv.slice(1))
const display = options.display ?? process.env.DISPLAY ?? ':0'
const socketFile = options.socket ?? daemonSocket(display)

function daemonSocket(targetDisplay) {
  return socketPath(targetDisplay)
}

const log = (line) => {
  if (options.quiet) return
  process.stderr.write(`[nimbus] ${line}\n`)
}

/**
 * The optional Wayland input layer.
 *
 * It is imported lazily and tolerantly: on X11 typing goes through xdotool and
 * the module may be absent, and `doctor` must never crash over a missing
 * backend. Returns null when the module is not installed (yet).
 */
async function inputModule() {
  try { return await import('../lib/uinput.mjs') } catch { return null }
}

function asrPython() {
  if (process.env.NIMBUS_ASR_PYTHON) return process.env.NIMBUS_ASR_PYTHON
  const venv = join(process.env.HOME ?? '', '.local', 'share', 'nimbus', 'venv', 'bin', 'python')
  return existsSync(venv) ? venv : 'python3'
}

function engineConfig() {
  return {
    cursorSpeed: Number(options['cursor-speed'] ?? 1),
    language: options.language ?? 'de',
    browserCommand: options['browser-command'] ?? '',
    searchBaseUrl: options['search-base'] ?? '',
  }
}

const exitCodeFor = (result) => {
  if (result.cancelled) return 130
  if (result.ok) return 0
  if (result.intent === 'unsupported') return 2
  return 3
}

/**
 * One line for the overlay's status row.
 *
 * A model plan used to be described as "llm plan · <execution> ms", so a plan
 * without steps read as "llm plan · 0 ms" - as if the model had answered in no
 * time, when in fact it needed a second and decided not to act. Planning time and
 * executed steps are separate facts and are reported separately.
 */
function describeResult(result) {
  const executed = Math.round(result.totalMs ?? 0)
  if (result.intent !== 'llm_plan') return `${result.intent.replace(/_/g, ' ')} · ${executed} ms`
  const count = result.plannedCount ?? result.steps?.length ?? 0
  const planned = result.plannedMs == null ? 'Plan' : `Plan ${Math.round(result.plannedMs)} ms`
  if (!count) return `${planned} · keine Aktion`
  return `${planned} · ${count} Schritt${count === 1 ? '' : 'e'} · ${executed} ms`
}

function summarize(result) {
  const lines = []
  const head = result.ok ? 'ok' : result.cancelled ? 'cancelled' : 'failed'
  lines.push(`${head}  ${describeResult(result)}  "${result.instruction}"` +
    (result.confidence == null ? ''
      : `  (heard at ${Math.round(result.confidence * 100)} %)`))
  if (result.say) lines.push(`  say: ${String(result.say).slice(0, 120)}`)
  for (const step of result.steps) {
    const mark = step.ok ? '·' : 'x'
    lines.push(`  ${mark} ${String(Math.round(step.ms)).padStart(4)} ms  ${step.label}` +
      (step.detail ? `  -> ${String(step.detail).slice(0, 90)}` : ''))
  }
  if (!result.ok && result.reason) lines.push(`  reason: ${result.reason}`)
  return lines.join('\n')
}

// --------------------------------------------------------------------------- //
// run: one instruction, no daemon
// --------------------------------------------------------------------------- //

async function commandRun() {
  const instruction = options._.join(' ') || options.instruction
  if (!instruction || instruction === true) {
    process.stderr.write('usage: nimbus run "open the files app"\n')
    return 1
  }
  const engine = createEngine({
    display,
    config: engineConfig(),
    onStep: options.json ? undefined : (step) => {
      if (step.status === 'ok') log(`${Math.round(step.ms)} ms  ${step.label}`)
      else if (step.status === 'failed') log(`failed    ${step.label}`)
    },
  })
  const result = await engine.execute(String(instruction))
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`${summarize(result)}\n`)
  return exitCodeFor(result)
}

// --------------------------------------------------------------------------- //
// serve: the daemon
// --------------------------------------------------------------------------- //

async function commandServe() {
  const hotkey = options.hotkey ?? 'Alt+Shift+space'
  const escapeDoubleMs = Number(options['escape-double-ms'] ?? 700)
  const language = options.language ?? 'de'
  const withOverlay = options['no-overlay'] !== true
  const alwaysListen = options['always-listen'] !== 'false'
  // Vision: the planner gets a downscaled screenshot of the whole screen, so it
  // can point at things instead of asking which one is meant. Off with
  // --vision false; the picture leaves the machine to the model provider.
  const visionEnabled = options.vision !== 'false'
  // Runtime flag owned by the switch and the hotkey; `alwaysListen` only decides
  // whether the capsule starts switched on with DSH.
  let listening = alwaysListen
  const plannerMode = options.planner ?? 'llm'
  const visionMaxWidth = Number(options['vision-width'] ?? 1600)
  const plannerPeers = new Map()
  let plannerSeq = 0
  let lastPlanner = null
  const session = sessionType()
  // Wayland input goes through /dev/uinput, passed in by the plugin as
  // --input-backend. What is genuinely missing there is window control and
  // screenshots, which only the GNOME helper extension can provide.
  const inputBackend = options['input-backend'] ?? process.env.NIMBUS_INPUT_BACKEND ?? null
  if (session === 'x11') {
    if (inputBackend) log(`input backend: ${inputBackend}`)
  } else {
    log(`session type is "${session}": typing and clicking need an input backend `
      + `(${inputBackend ?? 'none detected'}), see docs/WAYLAND.md`)
    log('wayland: window focus and screenshots need the GNOME helper extension; '
      + 'the overlay is not guaranteed to stay above every window')
  }

  let shuttingDown = false
  // On Wayland the capsule is a GNOME Shell actor: there is no X11 window that
  // could stay above every window, so the state is pushed over D-Bus instead of
  // spawning the Python overlay.
  const shellOverlay = session !== 'x11' && withOverlay
  let shellOverlayPushed = null
  let shellOverlayHidden = false
  let overlayProcess = null
  let overlayRestarts = 0
  let asrProcess = null
  let asrAvailable = true
  let asrReason = null
  let asrSilenceTimer = null
  let asrStopping = false
  // True while the worker is really delivering audio. "Listening" is announced
  // only then, see the "streaming" branch of the ASR handler.
  let asrStreaming = false
  // Mean word confidence of the utterance currently being recognised.
  let voiceConfidence = null
  let busy = false
  let lastResult = null
  let activeHotkey = hotkey
  let lastInstruction = ''
  let voiceBuffer = ''
  const queue = []

  const engine = createEngine({
    display,
    config: { ...engineConfig(), language },
    onEvent: (event) => {
      if (event.type === 'step') {
        if (event.status === 'running') broadcast({ type: 'state', state: 'acting' })
        broadcast(event)
      }
    },
  })

  const TRACE = process.env.NIMBUS_TRACE_STATE === '1'
  const trace = (direction, payload) => {
    const interesting = payload.type === 'state' || payload.type === 'asr'
      || payload.type === 'open'
      || (direction === 'in' && ['cancel', 'listen-start', 'listen-stop', 'submit']
        .includes(payload.type))
    if (!interesting && !TRACE) return
    const bits = [payload.type]
    if (payload.state) bits.push(`state=${payload.state}`)
    if (payload.reason) bits.push(`reason=${payload.reason}`)
    if (payload.type === 'submit') bits.push(`text=${String(payload.state ?? '').slice(0, 40)}`)
    log(`${direction === 'in' ? 'overlay ->' : 'daemon  ->'} ${bits.join(' ')}`)
  }

  const ipc = createIpcServer({
    path: socketFile,
    log,
    onMessage: (message, reply, peer) => {
      trace('in', { type: message.type, state: message.text ?? message.reason ?? message.state })
      switch (message.type) {
        case 'hello': {
          if (message.role === 'planner') {
            log(`planner connected (llm=${Boolean(message.capabilities?.llm)})`)
            peer.role = 'planner'
            peer.reply = reply
            plannerPeers.set(peer, reply)
            peer.socket?.once('close', () => {
              plannerPeers.delete(peer)
              log('planner disconnected')
            })
            reply({ type: 'planner-ready', mode: plannerMode })
            break
          }
          log(`overlay connected pid=${message.pid ?? '?'} `
            + `compositor=${message.capabilities?.compositor} hotkey=${message.hotkey ?? hotkey}`)
          peer.role = 'overlay'
          if (message.hotkey) activeHotkey = message.hotkey
          if (message.hotkeyFallbackFrom) {
            log(`hotkey ${message.hotkeyFallbackFrom} is owned by another client; `
              + `using ${message.hotkey} instead`)
          }
          reply({ type: 'state', state: busy ? 'acting' : 'idle' })
          break
        }
        case 'submit':
          reply({ type: 'ok' })
          runInstruction(String(message.text ?? ''), message.source ?? 'text')
          break
        case 'listen-start':
          listening = true
          startAsr()
          // "arming" until the worker really streams, see the ASR handler
          broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                      transcript: '' })
          reply({ type: 'ok' })
          break
        case 'on':
          listening = true
          startAsr()
          // "arming" until the worker really streams, see the ASR handler
          broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                      transcript: '' })
          reply({ type: 'ok' })
          break
        case 'off':
          listening = false
          stopAsr()
          restorePlayback()
          broadcast({ type: 'hide' })
          reply({ type: 'ok' })
          break
        case 'toggle':
          // One message for the keyboard-shortcut path: flip listening on or off.
          listening = !listening
          if (listening) {
            startAsr()
            // "arming" until the worker really streams, see the ASR handler
            broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                        transcript: '' })
          } else {
            stopAsr()
            restorePlayback()
            broadcast({ type: 'hide' })
          }
          reply({ type: 'ok', listening })
          break
        case 'listen-stop':
          // The overlay owns its own visibility; broadcasting a state here used to
          // reopen the capsule right after the user closed it.
          stopAsr()
          reply({ type: 'ok' })
          break
        case 'cancel':
          cancelEverything(message.reason ?? 'cancel')
          reply({ type: 'ok' })
          if (listening) {
            setTimeout(() => {
              if (shuttingDown || busy) return
              startAsr()
              // "arming" until the worker really streams, see the ASR handler
              broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                          transcript: '' })
            }, 700)
          }
          break
        case 'run': {
          const promise = runInstruction(String(message.text ?? ''), message.source ?? 'ipc')
          promise.then((result) => reply({ type: 'result', result }))
          break
        }
        case 'status':
          reply({
            type: 'status',
            busy,
            display,
            socket: socketFile,
            hotkey: activeHotkey,
            hotkeyRequested: hotkey,
            language,
            overlay: Boolean(overlayProcess) || shellOverlay,
            alwaysListen,
            listening,
            planner: { mode: plannerMode, connected: plannerPeers.size > 0, last: lastPlanner },
            asr: { available: asrAvailable, running: Boolean(asrProcess), reason: asrReason },
            last: lastResult ? {
              instruction: lastResult.instruction,
              intent: lastResult.intent,
              ok: lastResult.ok,
              cancelled: lastResult.cancelled ?? false,
              totalMs: lastResult.totalMs,
              reason: lastResult.reason ?? null,
            } : null,
          })
          break
        case 'say':
          broadcast({ type: 'say', text: String(message.text ?? ''), ttlMs: message.ttlMs ?? 4500 })
          reply({ type: 'ok' })
          break
        case 'annotate':
          ipc.broadcast({ type: 'annotate', ...message, type: 'annotate' })
          reply({ type: 'ok' })
          break
        case 'cursor':
          ipc.broadcast({ type: 'cursor', x: message.x, y: message.y, kind: message.kind ?? 'move' })
          reply({ type: 'ok' })
          break
        case 'hide':
          ipc.broadcast({ type: 'hide' })
          reply({ type: 'ok' })
          break
        case 'type':
          // Type one literal string through the configured input backend. Used by
          // `nimbus type` and by the test harness, so the exact path (clipboard or
          // keycodes) is observable instead of being inferred from the screen.
          typeText(String(message.text ?? '')).then((outcome) => {
            reply({ type: 'ok', ok: outcome.ok !== false,
                    detail: outcome.detail ?? outcome.error ?? '' })
          })
          break
        case 'click':
          // Same for the pointer: proves whether a planned coordinate really lands
          // where it was aimed on this desktop.
          click(Number(message.x ?? 0), Number(message.y ?? 0),
            { button: Number(message.button ?? 1) }).then((outcome) => {
            reply({ type: 'ok', ok: outcome.ok !== false, detail: outcome.error ?? '' })
          })
          break
        case 'interpret': {
          // Preview only: ask the planner what a sentence means, execute nothing.
          const text = String(message.text ?? '')
          const planPromise = plannerMode === 'llm'
            ? askPlanner(text, { confidence: message.confidence ?? null,
                                 engine: message.engine ?? null,
                                 context: message.context ?? plannerContext(),
                                 image: message.image
                                   ? { data: Buffer.from(String(message.image.data ?? ''), 'base64'),
                                       mediaType: message.image.mediaType ?? 'image/jpeg',
                                       width: message.image.width, height: message.image.height }
                                   : null,
                                 screen: message.screen ?? null })
            : Promise.resolve(null)
          planPromise.then(
            (plan) => reply({ type: 'plan-preview', text, plan }),
            () => reply({ type: 'plan-preview', text, plan: null }),
          )
          break
        }
        case 'plan': {
          const pending = plannerPending.get(message.id)
          if (pending) {
            plannerPending.delete(message.id)
            clearTimeout(pending.timer)
            pending.resolve(message.plan ?? null)
          }
          break
        }
        case 'shutdown':
          reply({ type: 'ok' })
          shutdown('requested')
          break
        default:
          break
      }
    },
  })

  /**
   * Mirror one overlay message into the GNOME Shell extension.
   *
   * The daemon re-broadcasts the listening state on every frame, so only real
   * changes are sent: each gdbus call is a process spawn and a bus round trip.
   */
  function pushShellOverlay(message) {
    if (!shellOverlay) return
    if (message.type === 'hide') {
      if (shellOverlayHidden) return
      shellOverlayHidden = true
      shellOverlayPushed = null
      run('gdbus', ['call', '--session', '--dest', 'org.nimbus.Helper',
        '--object-path', '/org/nimbus/Helper',
        '--method', 'org.nimbus.Helper1.HideOverlay'], { timeout: 3000 })
        .catch(() => {})
      return
    }
    if (message.type !== 'open' && message.type !== 'state' && message.type !== 'say') return
    const state = message.state ?? shellOverlayPushed?.state ?? 'listening'
    const transcript = String(message.transcript ?? '')
    const detail = String(message.detail ?? message.text ?? '')
    const key = `${state}|${transcript}|${detail}`
    if (key === shellOverlayPushed?.key) return
    shellOverlayPushed = { key, state }
    shellOverlayHidden = false
    run('gdbus', ['call', '--session', '--dest', 'org.nimbus.Helper',
      '--object-path', '/org/nimbus/Helper',
      '--method', 'org.nimbus.Helper1.Overlay',
      state, transcript, detail], { timeout: 3000 }).catch(() => {})
  }

  const broadcast = (message) => {
    trace('out', { type: message.type, state: message.state, detail: message.detail })
    ipc.broadcast(message)
    try { pushShellOverlay(message) } catch { /* the overlay is never critical */ }
  }

  const plannerPending = new Map()

  /**
   * What the model needs to resolve "es", "das", "dort".
   *
   * The focused window is not usable here - the capsule holds keyboard focus
   * while listening - so the previous instruction and what it actually did serve
   * as the context. Without it every sentence is planned in a vacuum and a
   * follow-up ("lege es in den Warenkorb") gets a "which product?" back.
   */
  function plannerContext() {
    if (!lastInstruction || !lastResult) return null
    const labels = (lastResult.steps ?? []).map((step) => step.label).slice(0, 4)
    return `vorheriger Auftrag: "${String(lastInstruction).slice(0, 140)}"`
      + (labels.length
        ? `; ausgeführt: ${labels.join('; ')}`
        : '; dabei wurde nichts ausgeführt')
  }

  /**
   * Ask the connected planner (the DSH plugin) what the sentence means.
   *
   * `confidence` is the recogniser's own mean word confidence. It travels with
   * the sentence so the model can tell "the user wants something I did not
   * understand" from "the microphone heard nonsense" and ask back instead of
   * acting on a wrong sentence.
   */
  function askPlanner(text, { timeoutMs = 20000, confidence = null, asrEngine = null,
                              context = null, image = null, screen = null,
                              mode = null } = {}) {
    // Two plugin instances can be connected at once (one per open DSH session),
    // and a reloaded plugin reconnects last, so the newest live peer is asked
    // first and the next one only when it stays silent. Without this a stale
    // instance answered with code that no longer matched the daemon.
    const candidates = [...plannerPeers.entries()]
      .filter(([peer]) => peer.role === 'planner' && peer.socket && !peer.socket.destroyed)
      .reverse()
    log(`askPlanner: ${plannerPeers.size} peer(s) known, asking ${candidates.length}`)
    if (!candidates.length) return Promise.resolve(null)

    const payload = (id) => ({ type: 'interpret', id, text,
      ...(confidence === null ? {} : { confidence }),
      ...(asrEngine === null ? {} : { engine: asrEngine }),
      ...(context === null ? {} : { context }),
      ...(mode === null ? {} : { mode }),
      ...(image === null ? {} : {
        image: { data: image.data.toString('base64'), mediaType: image.mediaType,
                 width: image.width, height: image.height },
        screen,
      }),
    })

    const ask = (reply, index) => new Promise((resolve) => {
      const id = `p${++plannerSeq}`
      const started = Date.now()
      // Later peers get the remaining time, never more than one full timeout.
      const timer = setTimeout(() => {
        plannerPending.delete(id)
        log(`planner timed out (peer ${index + 1}/${candidates.length})`)
        resolve(false)
      }, timeoutMs)
      plannerPending.set(id, {
        timer,
        resolve: (plan) => {
          lastPlanner = { ms: Date.now() - started, ok: Boolean(plan) }
          log(`planner answered in ${Date.now() - started} ms`)
          resolve(plan)
        },
      })
      const sent = reply(payload(id))
      log(`askPlanner: interpret ${id} sent=${sent} to peer ${index + 1}`)
      if (sent === false) {
        plannerPending.delete(id)
        clearTimeout(timer)
        resolve(false)
      }
    })

    const next = async (index) => {
      if (index >= candidates.length) return null
      const answer = await ask(candidates[index][1], index)
      // false means "no answer at all"; a null plan is a real answer.
      return answer === false ? next(index + 1) : answer
    }
    return next(0)
  }

  async function runInstruction(text, source, confidence = null, asrEngine = null) {
    const instruction = String(text ?? '').trim()
    if (!instruction) return { ok: false, reason: 'empty instruction', steps: [], totalMs: 0 }
    if (busy) {
      // Nimbus lets the user redirect mid-task: keep the newest instruction.
      queue.push({ text: instruction, source })
      return { ok: false, reason: 'queued', steps: [], totalMs: 0 }
    }
    // A transcript the recogniser itself does not trust is worse than no
    // transcript: acting on it looks like Nimbus misunderstood the user. The
    // threshold is calibrated for vosk's word confidence only - whisper reports
    // exp(mean log probability), which sits far lower for perfectly good text, so
    // gating whisper here rejected correct sentences ("asking back" at 0.39).
    if (source === 'voice' && asrEngine !== 'whisper'
        && confidence !== null && confidence < LOW_CONFIDENCE) {
      const detail = `unsicher erkannt (${Math.round(confidence * 100)} %)`
      log(`heard "${instruction}" at ${Math.round(confidence * 100)} % confidence - asking back`)
      broadcast({ type: 'say', text: 'Das habe ich nicht sicher verstanden – sag es bitte noch einmal.',
                  ttlMs: 6000 })
      const result = { instruction, intent: 'unclear', ok: false, cancelled: false,
                       reason: detail, steps: [], totalMs: 0, confidence }
      lastResult = result
      // Stay ready to listen: the worker keeps running, so the capsule must not
      // fall back to "thinking" or a silent "ready" row.
      ipc.broadcast({ type: 'state', state: asrStreaming ? 'listening' : 'arming',
                      transcript: '', detail, ttlMs: 6000 })
      return result
    }
    const context = plannerContext()
    // Vision: "click the best offer" can only be answered when the model sees the
    // page. The whole screen is captured, downscaled and sent with the sentence;
    // the capsule is part of the picture and the prompt tells the model to ignore
    // its own UI instead of hiding it (a flickering capsule is worse).
    let shot = null
    let geometry = null
    if (visionEnabled && plannerMode === 'llm') {
      geometry = await engine.geometry().catch(() => null)
      shot = await captureScreen({ display, path: join(runtimeDir(), 'vision.jpg'),
                                   maxWidth: visionMaxWidth })
      if (!shot) log('vision: screenshot failed, planning without a picture')
    }
    busy = true
    lastInstruction = instruction
    broadcast({ type: 'open', state: 'thinking', transcript: instruction })
    let result
    try {
      let plan = plannerMode === 'llm'
        ? await askPlanner(instruction, { confidence, asrEngine, context, image: shot,
                                          screen: geometry })
        : null
      if (plan && shot) plan = scaleClickPlan(plan, shot, geometry ?? await engine.geometry())
      if (plan && (plan.steps?.length || plan.say)) {
        result = await engine.executePlan(plan)
        result.instruction = instruction
        result.plannedMs = lastPlanner?.ms ?? null
        result.plannedCount = plan.steps?.length ?? 0
        result.confidence = confidence
        if (plan.say) broadcast({ type: 'say', text: plan.say, ttlMs: 6000 })
        result = await correctResult(instruction, result, geometry)
      } else {
        if (plannerMode === 'llm') log('falling back to the local pattern planner')
        result = await engine.execute(instruction)
        result.confidence = confidence
        // The pattern planner can act too (open, type, search), so its result is
        // verified by the same loop - otherwise only model plans were ever checked.
        if ((result.steps ?? []).length) {
          result = await correctResult(instruction, result, geometry)
        }
      }
    } catch (error) {
      // A crash in one instruction used to leave `busy` true forever and the
      // capsule stuck, so every later sentence was queued and never ran.
      log(`run failed: ${error?.message ?? error}`)
      result = { instruction, intent: 'error', ok: false, cancelled: false,
                 reason: error?.message ?? String(error), steps: [], totalMs: 0 }
    } finally {
      busy = false
    }
    lastResult = result
    const detail = result.ok
      ? describeResult(result)
      : (result.cancelled ? 'Stopped' : (result.reason ?? 'failed'))
    ipc.broadcast({
      type: 'state',
      state: result.ok ? 'done' : (result.cancelled ? 'cancelled' : 'error'),
      transcript: instruction,
      detail,
      ttlMs: 5000,
    })
    broadcast({ type: 'say', text: result.ok ? detail : detail, ttlMs: 5000 })
    if (queue.length && !result.cancelled) {
      const next = queue.shift()
      setTimeout(() => runInstruction(next.text, next.source), 30)
    }
    return result
  }

  /**
   * Look at the result and correct it.
   *
   * Every step of a plan is executed blind. The reference agent - and this one,
   * once the shell helper answers - closes that gap by looking at the screen
   * afterwards: a screenshot goes back to the model with the goal and what was
   * already done, and a "not reached" verdict may add up to a few fix-up steps.
   * Two rounds are the cap; a third rarely helps and keeps the capsule busy.
   */
  async function correctResult(instruction, result, screen) {
    if (!visionEnabled || plannerMode !== 'llm') return result
    for (let round = 1; round <= 2; round += 1) {
      if (result.cancelled) break
      let shot = null
      try {
        shot = await captureScreen({ display, path: join(runtimeDir(), 'vision-check.jpg'),
                                     maxWidth: visionMaxWidth })
      } catch (error) {
        log(`verify: screenshot failed (${error?.message ?? error})`)
      }
      if (!shot) break
      const executed = (result.steps ?? []).map((step) => step.label).filter(Boolean)
        .slice(-6).join('; ')
      const verdict = await askPlanner(instruction, { mode: 'verify', context: executed,
        image: shot, screen, timeoutMs: 25000 })
      if (!verdict) break
      if (verdict.done) {
        log(`verify: goal reached (round ${round})`)
        break
      }
      if (!verdict.steps?.length) {
        log(`verify: not reached, no fix-up suggested (${verdict.say ?? ''})`)
        break
      }
      log(`verify: correcting with ${verdict.steps.length} step(s)`)
      broadcast({ type: 'state', state: 'acting', transcript: instruction,
                  detail: 'Korrigiere …', ttlMs: 6000 })
      const plan = scaleClickPlan(verdict, shot, screen ?? await engine.geometry())
      const fixed = await engine.executePlan(plan)
      result.steps = [...(result.steps ?? []), ...(fixed.steps ?? [])]
      result.totalMs = (result.totalMs ?? 0) + (fixed.totalMs ?? 0)
      result.corrections = round
      if (!fixed.ok) break
    }
    return result
  }

  function cancelEverything(reason) {
    queue.length = 0
    engine.cancel()
    if (!listening) stopAsr()
    broadcast({ type: 'state', state: 'cancelled', detail: 'Stopped' })
    log(`cancelled (${reason})`)
  }

  /**
   * Voice is not usable: say so once and switch the capsule to typing instead of
   * leaving it "listening" forever, which is what made the next hotkey press look
   * like a broken stop.
   */
  /** Give the headset its high-quality playback profile back. */
  function restorePlayback() {
    try {
      const child = spawn(asrPython(), [ASR, '--restore-playback'],
                          { stdio: 'ignore', detached: true })
      child.unref()
    } catch { /* pactl or the worker missing: nothing to restore */ }
  }

  function failVoice(reason) {
    asrAvailable = false
    asrReason = reason ?? 'speech unavailable'
    log(`speech unavailable: ${asrReason}`)
    broadcast({ type: 'asr', available: false, message: asrReason })
    broadcast({ type: 'state', state: 'typing',
                    detail: 'No microphone - type instead', ttlMs: 8000 })
  }

  function startAsr() {
    if (asrProcess) return
    asrStreaming = false
    voiceConfidence = null
    voiceBuffer = ''
    clearTimeout(asrSilenceTimer)
    // Long silence is a hint, not a failure: keep listening (you may still be
    // thinking) and say what to check.
    asrSilenceTimer = setTimeout(() => {
      if (!asrProcess || voiceBuffer) return
      log('no audio from the microphone for 10 s')
      broadcast({ type: 'asr', available: true, message: 'no audio detected' })
      broadcast({ type: 'say', text: 'No audio detected - check the microphone',
                      ttlMs: 5000 })
    }, 10000)
    const python = asrPython()
    // The whisper size decides the latency of every sentence: "small" is more
    // accurate, "base" roughly twice as fast on a slow CPU.
    const asrEnv = { ...process.env, DISPLAY: display }
    if (options['whisper-model']) asrEnv.NIMBUS_WHISPER_MODEL = String(options['whisper-model'])
    // "vosk" streams live text, "whisper" drops the second recogniser.
    if (options.recognizer) asrEnv.NIMBUS_ASR_ENGINE = String(options.recognizer)
    asrProcess = spawn(python, [ASR, '--stream', '--continuous', '--lang', language], {
      env: asrEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    asrStopping = false
    createInterface({ input: asrProcess.stdout }).on('line', (line) => {
      let payload
      try { payload = JSON.parse(line) } catch { return }
      if (asrStopping && (payload.type === 'end' || payload.type === 'partial')) return
      if (payload.type === 'level') {
        if (payload.v > 0.02) {
          if (asrSilenceTimer) {
            clearTimeout(asrSilenceTimer)
            asrSilenceTimer = null
            log('microphone audio detected')
          }
        }
        ipc.broadcast({ type: 'level', v: payload.v })
      }
      else if (payload.type === 'partial') {
        broadcast({ type: 'state', state: 'listening', partial: payload.text })
      } else if (payload.type === 'final') {
        voiceBuffer = payload.text
        voiceConfidence = payload.confidence ?? null
        log(`heard so far${payload.engine === 'whisper' ? ' (whisper)' : ''}: `
          + `"${payload.text}"` +
          (voiceConfidence == null ? '' : ` (${Math.round(voiceConfidence * 100)} %)`))
      } else if (payload.type === 'decoding') {
        if (listening && !busy && !shuttingDown) {
          broadcast({ type: 'open', state: 'decoding', transcript: '' })
        }
      } else if (payload.type === 'streaming') {
        // The microphone is really recording now: only now may the capsule say
        // "listening". Opening a Bluetooth headset takes up to two seconds and
        // speech from that window never reaches the recogniser.
        asrStreaming = true
        log(`microphone streaming${payload.source ? ` (${payload.source})` : ''}`)
        if (listening && !busy && !shuttingDown) {
          broadcast({ type: 'open', state: 'listening', transcript: '' })
        }
      } else if (payload.type === 'ready') {
        asrAvailable = true
        asrReason = null
        if (payload.source) log(`listening on ${payload.source}`)
      } else if (payload.type === 'end') {
        // An empty worker transcript means "nothing was said"; falling back to
        // the accumulated partials would revive exactly the noise the worker
        // just rejected.
        const text = String(payload.text ?? voiceBuffer ?? '').trim()
        if (text) log(`heard: "${text}"`)
        const confidence = payload.confidence ?? voiceConfidence
        const asrEngine = payload.engine ?? null
        voiceBuffer = ''
        voiceConfidence = null
        clearTimeout(asrSilenceTimer)
        if (text) {
          runInstruction(text, 'voice', confidence, asrEngine).then(() => {
            // after an utterance the capsule stays and listens again, as long as
            // the user has it switched on
            if (listening && !shuttingDown) {
              startAsr()
              broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                          transcript: '' })
            }
          })
        } else if (listening && !busy && !shuttingDown) {
          // Silence, a cough or pure noise: nothing was recognised, so the
          // capsule must go back to listening instead of staying on "Verstehe …".
          log('nothing recognised in that utterance')
          broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                      transcript: '' })
        }
      } else if (payload.type === 'error') {
        failVoice(payload.message)
        stopAsr()
      } else if (payload.type === 'info') {
        log(payload.message)
        asrAvailable = true
        asrReason = null
      }
    })
    createInterface({ input: asrProcess.stderr }).on('line', (line) => {
      if (line.trim()) log(`asr: ${line.trim()}`)
    })
    asrProcess.on('exit', (code) => {
      asrProcess = null
      asrStreaming = false
      clearTimeout(asrSilenceTimer)
      if (shuttingDown || asrStopping) return
      if (code !== 0) log(`speech worker exited with ${code}`)
      if (listening) {
        log('restarting the recogniser')
        setTimeout(() => { if (!shuttingDown && listening) startAsr() }, 1200)
      }
    })
  }

  function stopAsr() {
    // A worker that is being torn down still emits "end" with whatever it heard;
    // acting on that reopened the capsule right after the user switched it off.
    asrStopping = true
    asrStreaming = false
    voiceConfidence = null
    clearTimeout(asrSilenceTimer)
    if (!asrProcess) return
    try { asrProcess.kill('SIGTERM') } catch { /* already gone */ }
    asrProcess = null
  }

  function startOverlay() {
    if (!withOverlay || shuttingDown) return
    if (shellOverlay) {
      log('overlay: drawn by the GNOME shell extension (org.nimbus.Helper1.Overlay)')
      return
    }
    if (!existsSync(OVERLAY)) { log(`overlay script missing: ${OVERLAY}`); return }
    const args = [OVERLAY, '--socket', socketFile, '--hotkey', hotkey,
      '--escape-double-ms', String(escapeDoubleMs)]
    if (options.opaque) args.push('--opaque')
    overlayProcess = spawn('python3', args, {
      env: { ...process.env, DISPLAY: display },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    createInterface({ input: overlayProcess.stderr }).on('line', (line) => {
      if (line.trim()) log(`overlay: ${line.trim()}`)
    })
    overlayProcess.on('exit', (code, signal) => {
      overlayProcess = null
      if (shuttingDown) return
      if (overlayRestarts >= 5) { log('overlay keeps dying; giving up'); return }
      overlayRestarts += 1
      log(`overlay exited (${signal ?? code}); restarting in 900 ms`)
      setTimeout(startOverlay, 900)
    })
    log(`overlay started (hotkey ${hotkey}, display ${display})`)
  }

  async function shutdown(reason) {
    if (shuttingDown) return
    shuttingDown = true
    log(`shutting down (${reason})`)
    stopAsr()
    restorePlayback()
    if (overlayProcess) {
      try { overlayProcess.kill('SIGTERM') } catch { /* already gone */ }
      overlayProcess = null
    }
    if (shellOverlay) {
      // Also clean the Shell side: otherwise the capsule stays visible and dead.
      try {
        await run('gdbus', ['call', '--session', '--dest', 'org.nimbus.Helper',
          '--object-path', '/org/nimbus/Helper',
          '--method', 'org.nimbus.Helper1.HideOverlay'], { timeout: 1500 })
      } catch { /* the shell may already be gone */ }
    }
    try { await ipc.close() } catch { /* already closed */ }
    setTimeout(() => process.exit(0), 120)
  }

  // A stale socket must not block an upgrade; probe, then replace.
  const probe = await ipcRequest(socketFile, { type: 'status' }, { timeout: 400 })
  if (probe.ok !== false && probe.type === 'status' && !options.replace) {
    process.stdout.write(`${JSON.stringify({ type: 'status', alreadyRunning: true, socket: socketFile })}\n`)
    process.exit(0)
  }
  await ipc.listen()
  startOverlay()
  // The Shell keeps its capsule actor across daemon restarts, so a fresh daemon
  // has to clear whatever an earlier one left on screen.
  if (shellOverlay) {
    shellOverlayHidden = true
    shellOverlayPushed = null
    await run('gdbus', ['call', '--session', '--dest', 'org.nimbus.Helper',
      '--object-path', '/org/nimbus/Helper',
      '--method', 'org.nimbus.Helper1.HideOverlay'], { timeout: 1500 })
  }
  if (alwaysListen) {
    setTimeout(() => {
      if (shuttingDown) return
      startAsr()
      // "arming" until the worker really streams, see the ASR handler
      broadcast({ type: 'open', state: asrStreaming ? 'listening' : 'arming',
                  transcript: '' })
    }, 900)
  }
  process.stdout.write(`${JSON.stringify({ type: 'ready', socket: socketFile, display, hotkey })}\n`)

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('uncaughtException', (error) => {
    log(`uncaught: ${error.stack ?? error.message}`)
  })
  return null
}

// --------------------------------------------------------------------------- //
// send / status / stop / overlay / asr / doctor
// --------------------------------------------------------------------------- //

async function commandSend() {
  const raw = options._.join(' ')
  let message
  if (options.run) message = { type: 'run', text: String(options.run) }
  else if (raw) {
    try { message = JSON.parse(raw) } catch { message = { type: raw } }
  } else {
    process.stderr.write('usage: nimbus send \'{"type":"run","text":"open files"}\'\n')
    return 1
  }
  const timeout = Number(options.timeout ?? 30000)
  const reply = await ipcRequest(socketFile, message, { timeout })
  process.stdout.write(`${JSON.stringify(reply)}\n`)
  if (reply.type === 'result') return exitCodeFor(reply.result)
  return reply.ok === false ? 1 : 0
}

async function commandClick() {
  const [x, y] = options._.map(Number)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    process.stderr.write('usage: nimbus click <x> <y>\n')
    return 1
  }
  const reply = await ipcRequest(socketFile, { type: 'click', x, y }, { timeout: 10000 })
  process.stdout.write(`${JSON.stringify(reply)}\n`)
  return reply.ok === false ? 1 : 0
}

async function commandType() {
  const text = options._.join(' ')
  if (!text) {
    process.stderr.write('usage: nimbus type "<text>"\n')
    return 1
  }
  const reply = await ipcRequest(socketFile, { type: 'type', text }, { timeout: 15000 })
  process.stdout.write(`${JSON.stringify(reply)}\n`)
  return reply.ok === false ? 1 : 0
}

async function commandAsk() {
  const text = options._.join(' ') || options.text
  if (!text || text === true) {
    process.stderr.write('usage: nimbus ask "öffne den Texteditor"\n')
    return 1
  }
  const reply = await ipcRequest(socketFile, { type: 'interpret', text: String(text) },
    { timeout: 45000, expect: ['plan-preview', 'error', 'ok'] })
  process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`)
  return reply.type === 'plan-preview' ? 0 : 1
}

async function commandStatus() {
  const reply = await ipcRequest(socketFile, { type: 'status' }, { timeout: 1200 })
  process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`)
  return reply.ok === false ? 1 : 0
}

/**
 * Flip the daemon's listening state.
 *
 * Meant to be bound to a GNOME custom keyboard shortcut
 * (Settings -> Keyboard -> Keyboard Shortcuts -> Custom Shortcuts -> `nimbus toggle`).
 * A shortcut must never start a second daemon, so a daemon that does not
 * answer is reported instead of being spawned here.
 */
async function commandToggle() {
  const reply = await ipcRequest(socketFile, { type: 'toggle' }, { timeout: 2000 })
  if (!reply || reply.ok === false) {
    process.stderr.write('daemon not running: start it with nimbus serve\n')
    return 1
  }
  process.stdout.write(`${reply.listening ? 'listening' : 'idle'}\n`)
  return 0
}

async function commandStop() {
  const reply = await ipcRequest(socketFile, { type: 'cancel', reason: 'cli' }, { timeout: 1500 })
  process.stdout.write(`${JSON.stringify(reply)}\n`)
  return reply.ok === false ? 1 : 0
}

async function commandOverlay() {
  const args = [OVERLAY, '--socket', socketFile]
  if (options.demo) args.push('--demo', String(options.demo))
  if (options.opaque) args.push('--opaque')
  if (options['no-grab']) args.push('--no-grab')
  const child = spawn('python3', args, { env: { ...process.env, DISPLAY: display }, stdio: 'inherit' })
  return new Promise((resolvePromise) => {
    child.on('exit', (code) => resolvePromise(code ?? 0))
  })
}

async function commandAsr() {
  const args = [ASR]
  if (options.list) args.push('--list')
  else if (options.file) args.push('--file', String(options.file), '--lang', String(options.language ?? 'de'))
  else args.push('--stream', '--lang', String(options.language ?? 'de'))
  const child = spawn(asrPython(), args, { env: { ...process.env, DISPLAY: display }, stdio: 'inherit' })
  return new Promise((resolvePromise) => {
    child.on('exit', (code) => resolvePromise(code ?? 0))
  })
}

async function commandDoctor() {
  const checks = []
  const session = sessionType()
  const uinput = await inputModule()
  const check = async (label, fn) => {
    try {
      const detail = await fn()
      checks.push({ label, ok: true, detail })
    } catch (error) {
      checks.push({ label, ok: false, detail: error.message })
    }
  }
  // Wayland is not a failure any more: input works through uinput, and window
  // control plus screenshots are an optional extension on top.
  await check('display + input backend', async () => {
    if (session === 'x11') return `${display} (x11)`
    if (!uinput?.detectInputBackend) {
      return `${session}: lib/uinput.mjs missing, typing and clicking unavailable`
    }
    const backend = uinput.detectInputBackend()
    if (!backend || backend === 'none') {
      return `${session}: no input backend found; install dotool or ydotool `
        + 'and the udev rule (docs/WAYLAND.md)'
    }
    let described = String(backend)
    try { described = uinput.describeBackend?.(backend) ?? described } catch { /* keep name */ }
    return `${session} · input: ${described} · windows/screenshots need the GNOME extension `
      + '(docs/WAYLAND.md)'
  })
  // On X11 xdotool does windows and screenshots, so the helper is not needed and
  // the check is only a one-line hint. On Wayland it is the only window/screenshot
  // backend, so a missing gdbus or a silent extension is a real failure.
  await check('wayland helper', async () => {
    if (session === 'x11') return 'not needed on X11'
    if (!gdbusAvailable()) {
      throw new Error('gdbus not on PATH (package libglib2.0-bin); windows and '
        + 'screenshots are unavailable')
    }
    const status = await helperStatus({ force: true })
    if (!status.ok) {
      throw new Error(`${status.error}; install the extension with `
        + 'wayland/gnome-extension/install.sh, enable it and log in again '
        + '(docs/WAYLAND.md)')
    }
    return 'org.nimbus.Helper answers · window list, focus and screenshots available'
  })
  await check('xdotool', async () => {
    if (session !== 'x11') return 'not used on Wayland (input backend instead)'
    const result = await import('../lib/driver.mjs').then((mod) => mod.run('sh', ['-lc', 'command -v xdotool']))
    if (result.code !== 0) throw new Error('xdotool not on PATH')
    return result.stdout.trim()
  })
  await check('python3 + GTK3', async () => {
    const result = await import('../lib/driver.mjs').then((mod) => mod.run('python3', ['-c',
      'import gi; gi.require_version("Gtk","3.0"); from gi.repository import Gtk; print("gtk", Gtk.get_major_version())']))
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'GTK3 bindings missing')
    return result.stdout.trim()
  })
  await check('overlay script', async () => {
    if (!existsSync(OVERLAY)) throw new Error(`${OVERLAY} missing`)
    return OVERLAY
  })
  await check('speech models', async () => {
    const result = await import('../lib/driver.mjs').then((mod) => mod.run('sh', ['-lc', `command -v ${asrPython()}`]))
    if (result.code !== 0) throw new Error('no python for the speech worker')
    const list = await import('../lib/driver.mjs').then((mod) =>
      mod.run(asrPython(), [ASR, '--list'], { timeout: 15000 }))
    const payload = JSON.parse(list.stdout.trim().split('\n').pop() || '{}')
    const installed = Object.entries(payload.installed ?? {}).filter(([, ok]) => ok).map(([lang]) => lang)
    if (!installed.length) throw new Error(`none installed under ${payload.root}; run scripts/setup-asr.sh`)
    const whisper = payload.whisper ?? {}
    return `installed: ${installed.join(', ')}`
      + (whisper.available
        ? ` · whisper ${whisper.model} (final transcript)`
        : ' · whisper missing, using the vosk text')
  })
  await check('screenshots (vision)', async () => {
    if (session !== 'x11') {
      return `${session}: needs the GNOME extension (org.nimbus.Helper1); `
        + 'the planner works without pictures'
    }
    const result = await import('../lib/driver.mjs').then((mod) =>
      mod.run('sh', ['-lc', 'command -v import']))
    if (result.code !== 0) {
      throw new Error('ImageMagick "import" missing; the planner works without pictures')
    }
    return result.stdout.trim()
  })
  await check('daemon', async () => {
    const reply = await ipcRequest(socketFile, { type: 'status' }, { timeout: 700 })
    if (reply.ok === false) throw new Error('not running (start it with: nimbus serve)')
    return `running, overlay=${reply.overlay}`
  })
  const width = Math.max(...checks.map((entry) => entry.label.length))
  for (const entry of checks) {
    process.stdout.write(`${entry.ok ? 'ok  ' : 'FAIL'}  ${entry.label.padEnd(width)}  ${entry.detail}\n`)
  }
  return checks.some((entry) => !entry.ok) ? 1 : 0
}

// --------------------------------------------------------------------------- //
// dispatch
// --------------------------------------------------------------------------- //

const handlers = {
  run: commandRun,
  serve: commandServe,
  send: commandSend,
  type: commandType,
  click: commandClick,
  status: commandStatus,
  toggle: commandToggle,
  ask: commandAsk,
  stop: commandStop,
  overlay: commandOverlay,
  asr: commandAsr,
  doctor: commandDoctor,
  plan: async () => {
    const { plan } = await import('../lib/engine.mjs')
    process.stdout.write(`${JSON.stringify(plan(options._.join(' ')), null, 2)}\n`)
    return 0
  },
  help: async () => {
    process.stdout.write(`nimbus <command>

  serve     engine + overlay daemon (this is what the plugin starts)
  run       execute one instruction without a daemon
  send      send one IPC message to a running daemon
  status    report daemon state
  toggle    flip listening on/off in the running daemon (for a keyboard shortcut)
  stop      cancel the running instruction
  overlay   run only the overlay (supports --demo listening|acting|say|cursor)
  asr       transcribe a WAV (--file X) or list models (--list)
  plan      show how an instruction is parsed
  doctor    check prerequisites
`)
    return 0
  },
}

const handler = handlers[command] ?? handlers.help
handler().then((code) => {
  if (typeof code === 'number' && command !== 'serve') process.exit(code)
}).catch((error) => {
  process.stderr.write(`nimbus ${command} failed: ${error.stack ?? error.message}\n`)
  process.exit(1)
})
