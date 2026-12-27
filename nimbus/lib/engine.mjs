/**
 * The Nimbus engine: turns one natural-language instruction into a plan of
 * desktop actions and executes it while reporting every step with its measured
 * duration.
 *
 * It has no DSH import and no UI. The plugin, the CLI and the test harness all
 * construct it the same way, so a measurement taken by the harness is a
 * measurement of the product.
 *
 * Fast path first: the four intent families below run deterministically in tens
 * of milliseconds. Anything the planner does not understand returns
 * `intent: 'unsupported'` with the reason, which is the signal for the calling
 * DSH agent to take over with its own tools.
 */

import {
  allWindows, click, defaultBrowser, displayGeometry, findWindows, focusWindow,
  launchArgv, launchEntry, now, pointer, pressKey, resolveApp, scroll, typeText,
  waitForNewWindow, windowClass, windowTitle,
} from './driver.mjs'

/** Strip politeness and normalise punctuation so the patterns stay small. */
function normalize(instruction) {
  return String(instruction)
    .replace(/[„“”"']/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Pull a quoted or trailing payload out of an instruction. */
function stripQuotes(value) {
  return value.replace(/^["']|["']$/g, '').trim()
}

// Spoken German rarely starts with the verb: "bitte öffne …", "kannst du mal …",
// "texteditor bitte öffnen". Politeness and filler words are stripped first.
const POLITE = [
  /^(?:bitte|mal|eben|schnell|hey|hi|hallo|nimbus)\s+/i,
  /^(?:kannst|könntest|kann|würdest|willst)\s+du\s+(?:bitte\s+|mal\s+)?/i,
  /^(?:please|could\s+you|would\s+you|can\s+you)\s+(?:please\s+)?/i,
  /^(?:ich\s+(?:möchte|will|möcht))\s+(?:bitte\s+)?/i,
]

function stripPolite(text) {
  let value = text.trim()
  let changed = true
  while (changed) {
    changed = false
    for (const pattern of POLITE) {
      const next = value.replace(pattern, '')
      if (next !== value) { value = next; changed = true }
    }
  }
  return value
}

const ARTICLE = /^(?:den|die|das|dem|der|the|a|an|meinen|meine|einen|eine)\s+/i

const OPEN_PATTERNS = [
  /^(?:open|launch|start|run)\s+(?:the\s+|up\s+)?(.+?)(?:\s+(?:app|application|program))?$/i,
  /^(?:öffne|oeffne|öffnet|oeffnet|öffnen|oeffnen|starte|startet|starten|aufmachen|mach(?:e)?\s+auf)\s+(?:die\s+|das\s+|den\s+)?(.+?)(?:\s+(?:app|anwendung|programm))?(?:\s+auf)?$/i,
  /^(?:mach(?:e)?)\s+(?:die\s+|das\s+|den\s+)?(.+?)\s+auf$/i,
  /^(.+?)\s+(?:öffnen|oeffnen|starten|aufmachen|open)$/i,
]

const TYPE_PATTERNS = [
  /^(?:type|write|enter)\s+(.+?)(?:\s+(?:in|into)\s+(?:the\s+|an?\s+)?([\w .-]+?))?$/i,
  /^(?:schreibe?|schreib|schreibt|schreiben|tippe?|tippt|tippen|gib)\s+(.+?)\s+(?:in|ins|in den|in die|in das)\s+([\w .-]+?)(?:\s+ein)?$/i,
  /^(?:schreibe?|schreib|schreibt|schreiben|tippe?|tippt|tippen)\s+(.+?)(?:\s+ein)?$/i,
]

const SEARCH_PATTERNS = [
  /^(?:search|google|look\s+up|find)\s+(?:for\s+)?(.+?)(?:\s+(?:on|with|in)\s+(google|duckduckgo|bing|ecosia))?$/i,
  /^(?:suche?|such|sucht|suchen|google|recherchiere|recherchier)\s+(?:nach\s+|mal\s+|bitte\s+)*(.+?)(?:\s+(?:auf|mit|bei)\s+(google|duckduckgo|bing|ecosia))?$/i,
]

const FORM_PATTERNS = [
  /^(?:fill(?:\s+(?:in|out))?|complete)\s+(?:the\s+|this\s+)?(?:form|formular)(?:\s+(?:with|using))?\s*(?:aus)?\s*:?\s*(.+)$/i,
  /^(?:fülle?|fuell|füll|füllt|füllen|fuelle?|ausfüllen|ausfuellen)\s+(?:das\s+|dieses\s+)?(?:formular|form)(?:\s+(?:mit|using))?\s*(?:aus)?\s*:?\s*(.+)$/i,
  /^(?:formular|form)\s+(?:ausfüllen|ausfuellen|fill)\s*:?\s*(.+)$/i,
]

const CLICK_PATTERNS = [
  /^(?:please\s+)?(?:click|klicke?)\s+(?:on\s+)?(?:at\s+)?(\d+)\s*[, ]\s*(\d+)$/i,
]

const KEY_PATTERNS = [
  /^(?:please\s+)?(?:press|drücke?|druecke?)\s+(?:the\s+)?(?:key\s+)?(.+)$/i,
]

const SCROLL_PATTERNS = [
  /^(?:please\s+)?(?:scroll|scrolle?)\s+(up|down|hoch|runter)(?:\s+(\d+))?$/i,
]

const STOP_PATTERN = /^(?:stop|stopp|halt|abbrechen|cancel|nevermind|never mind)$/i

/** Parse one instruction into an intent without touching the desktop. */
export function plan(instruction) {
  const text = stripPolite(normalize(instruction))
  const lower = text.toLowerCase()
  if (!text) return { intent: 'empty', reason: 'empty instruction' }
  if (STOP_PATTERN.test(lower)) return { intent: 'stop' }

  for (const pattern of FORM_PATTERNS) {
    const match = pattern.exec(text)
    if (match) {
      const fields = parseFields(match[1])
      if (fields.length) return { intent: 'fill_form', fields }
    }
  }
  for (const pattern of OPEN_PATTERNS) {
    const match = pattern.exec(text)
    if (match) {
      const app = stripQuotes(match[1]).replace(ARTICLE, '').trim()
      return { intent: 'open_app', app }
    }
  }
  for (const pattern of SEARCH_PATTERNS) {
    const match = pattern.exec(text)
    if (match) {
      return {
        intent: 'web_search',
        query: stripQuotes(match[1]),
        engine: (match[2] || '').toLowerCase() || 'duckduckgo',
      }
    }
  }
  for (const pattern of TYPE_PATTERNS) {
    const match = pattern.exec(text)
    if (match) {
      return {
        intent: 'type_text',
        text: stripQuotes(match[1]),
        target: stripQuotes(match[2] || '').replace(ARTICLE, '').trim(),
      }
    }
  }
  for (const pattern of CLICK_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return { intent: 'click', x: Number(match[1]), y: Number(match[2]) }
  }
  for (const pattern of SCROLL_PATTERNS) {
    const match = pattern.exec(text)
    if (match) {
      const amount = Number(match[2] || 3) * (/down|runter/i.test(match[1]) ? 1 : -1)
      return { intent: 'scroll', amount }
    }
  }
  for (const pattern of KEY_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return { intent: 'key', combination: normalizeKey(match[1]) }
  }
  return {
    intent: 'unsupported',
    reason: 'no fast-path intent matched; the agent should act with its own tools',
  }
}

/** `key: value` pairs, comma or semicolon separated, German or English labels. */
export function parseFields(raw) {
  const fields = []
  const parts = String(raw).split(/\s*(?:,|;|\bund\b|\band\b)\s*/)
  for (const part of parts) {
    const match = /^([\wäöüß .-]{2,40}?)\s*[:=]\s*(.+)$/i.exec(part.trim())
    if (match) {
      fields.push({ label: match[1].trim(), value: stripQuotes(match[2].trim()) })
      continue
    }
    const bare = /^([\wäöüß.-]{2,24})\s+(.+)$/.exec(part.trim())
    if (bare) fields.push({ label: bare[1].trim(), value: stripQuotes(bare[2].trim()) })
  }
  return fields
}

/** Translate spoken key names into xdotool syntax. */
export function normalizeKey(raw) {
  const cleaned = String(raw).trim().toLowerCase()
    .replace(/\s*(taste|key)\s*$/, '')
    .replace(/\s+/g, '+')
    .replace('eingabe', 'Return')
    .replace('enter', 'Return')
    .replace('tab', 'Tab')
    .replace('escape', 'Escape')
    .replace('esc', 'Escape')
  const alias = {
    'return': 'Return', 'enter': 'Return', 'tab': 'Tab', 'escape': 'Escape',
    'space': 'space', 'leertaste': 'space', 'backspace': 'BackSpace',
    'pfeil+runter': 'Down', 'arrow+down': 'Down', 'pfeil+hoch': 'Up',
    'arrow+up': 'Up', 'pfeil+links': 'Left', 'arrow+left': 'Left',
    'pfeil+rechts': 'Right', 'arrow+right': 'Right',
  }
  return alias[cleaned] ?? cleaned
}

/** Search URL for one engine; `base` overrides everything (used by tests). */
export function searchUrl(query, engine = 'duckduckgo', base = '') {
  if (base) return `${base}${encodeURIComponent(query)}`
  const encoded = encodeURIComponent(query)
  switch (engine) {
    case 'google': return `https://www.google.com/search?q=${encoded}`
    case 'bing': return `https://www.bing.com/search?q=${encoded}`
    case 'ecosia': return `https://www.ecosia.org/search?q=${encoded}`
    default: return `https://duckduckgo.com/?q=${encoded}`
  }
}

/**
 * Create an engine bound to one display.
 *
 * @param {{
 *   display?: string,
 *   config?: Record<string, unknown>,
 *   onEvent?: (event: Record<string, unknown>) => void,
 *   onStep?: (step: Record<string, unknown>) => void,
 * }} options
 */
export function createEngine(options = {}) {
  const config = {
    cursorSpeed: 1,
    language: 'en',
    browserCommand: '',
    searchBaseUrl: '',
    typeDelay: 0,
    focusSettleMs: 60,
    ...options.config,
  }
  const display = options.display ?? process.env.DISPLAY ?? ':0'
  const emit = options.onEvent ?? (() => {})
  const onStep = options.onStep ?? (() => {})
  let cancelled = false
  let currentInstruction = ''
  let lastWindowId = null

  const env = { DISPLAY: display }

  /** Run one measured step. */
  async function step(id, label, body) {
    if (cancelled) throw new CancelledError()
    const started = now()
    onStep({ id, label, status: 'running' })
    emit({ type: 'step', id, label, status: 'running' })
    try {
      const detail = await body()
      const ms = Math.round((now() - started) * 10) / 10
      onStep({ id, label, status: 'ok', ms, detail })
      emit({ type: 'step', id, label, status: 'ok', ms })
      return { id, label, ms, ok: true, detail }
    } catch (error) {
      const ms = Math.round((now() - started) * 10) / 10
      onStep({ id, label, status: 'failed', ms })
      emit({ type: 'step', id, label, status: 'failed', ms })
      throw Object.assign(error instanceof Error ? error : new Error(String(error)),
        { stepId: id, stepLabel: label, ms })
    }
  }

  async function withDisplay(fn) {
    const previous = process.env.DISPLAY
    process.env.DISPLAY = display
    try { return await fn() } finally {
      if (previous === undefined) delete process.env.DISPLAY
      else process.env.DISPLAY = previous
    }
  }

  const run = (command, args, opts) => withDisplay(() => import('./driver.mjs')
    .then((mod) => mod.run(command, args, { ...opts, env })))

  /** Candidate WM_CLASS values for a spoken app or window name. */
  function classHints(target, app) {
    const hints = new Set()
    if (app?.wmClass) hints.add(app.wmClass)
    if (app?.exec) {
      const argv = app.exec.trim().split(/\s+/)
      const base = argv[0]?.split('/').pop()
      if (base) hints.add(base)
    }
    if (app?.id) hints.add(app.id.split('.').pop())
    if (app?.name) hints.add(app.name)
    hints.add(target)
    return [...hints].filter(Boolean)
  }

  /** Focus the first window matching one of the class hints. */
  async function focusFirst(hints) {
    for (const hint of hints) {
      const matches = await findWindows({ klass: hint })
      if (matches.length) {
        const hit = matches[0]
        await focusWindow(hit.id)
        return { id: hit.id, title: hit.title, matchedBy: `class:${hint}` }
      }
    }
    return null
  }

  /** The window the user most likely means when none is named. */
  async function mostRecentWindow() {
    const active = await run('xdotool', ['getwindowfocus'])
    const activeId = active.stdout.trim()
    if (activeId && activeId !== '0') {
      const className = await windowClass(activeId)
      // The overlay holds keyboard focus while listening; it is never a target.
      if (!className.includes('nimbus-overlay')) {
        const title = await windowTitle(activeId)
        if (title || className) return { id: activeId, title, className, reused: true }
      }
    }
    const [newest] = await findWindows({})
    if (!newest) return null
    await focusWindow(newest.id)
    return { ...newest, reused: true }
  }

  async function activateTarget(target) {
    if (!target) return mostRecentWindow()
    const app = resolveApp(target, { includeHidden: true })
    const hints = classHints(target, app)
    const focused = await focusFirst(hints)
    if (focused) return focused
    const byName = await findWindows({ name: target })
    if (byName.length) {
      await focusWindow(byName[0].id)
      return { id: byName[0].id, title: byName[0].title, matchedBy: 'title' }
    }
    const recent = await mostRecentWindow()
    return recent ? { ...recent, matchedBy: 'most-recent' } : null
  }

  async function runOpenApp(intent) {
    const steps = []
    let entry = null
    let before = null
    let existing = null
    let browserArgv = null
    steps.push(await step('resolve', `Find ${intent.app}`, async () => {
      // "Öffne den Browser" means the browser the user actually configured. Name
      // scoring cannot answer that: it happily lands on a lockdown browser or on
      // one of Edge's per-app windows.
      const askedForBrowser = /^(?:der\s+|den\s+|die\s+|einen\s+)?(browser|brauser|internet|web-?browser)$/i
        .test(String(intent.app).trim())
      if (askedForBrowser) {
        const chosen = await defaultBrowser()
        browserArgv = chosen.argv
        entry = { id: chosen.id, name: chosen.name, exec: chosen.argv.join(' ') }
      } else {
        entry = resolveApp(intent.app)
      }
      if (!entry) throw new Error(`no application named "${intent.app}"`)
      existing = await focusFirst(classHints(intent.app, entry))
      return existing ? `${entry.name} (already open)` : entry.name
    }))
    if (existing) {
      return { intent: 'open_app', steps, windowId: existing.id, app: entry.name, reused: true }
    }
    if (cancelled) throw new CancelledError()
    steps.push(await step('launch', `Start ${entry.name}`, async () => {
      before = await allWindows()
      if (browserArgv) return launchArgv(browserArgv).command
      const launched = launchEntry(entry)
      return launched.command
    }))
    if (cancelled) throw new CancelledError()
    steps.push(await step('wait', 'Wait for the window', async () => {
      const id = await waitForNewWindow(before, { timeout: 9000 })
      if (!id) throw new Error('window did not appear within 9 s')
      lastWindowId = id
      await focusWindow(id)
      const title = await windowTitle(id)
      const className = await windowClass(id)
      return className ? `${title} [${className}]` : title
    }))
    return { intent: 'open_app', steps, windowId: lastWindowId, app: entry.name }
  }

  async function runTypeText(intent) {
    const steps = []
    let target = null
    if (intent.target) {
      steps.push(await step('activate', `Focus ${intent.target}`, async () => {
        target = await activateTarget(intent.target)
        if (!target) throw new Error(`no window for "${intent.target}"`)
        return target.title
      }))
    } else if (lastWindowId) {
      steps.push(await step('activate', 'Focus the target window', async () => {
        await focusWindow(lastWindowId)
        return windowTitle(lastWindowId)
      }))
    }
    if (config.focusSettleMs) await new Promise((resolve) => setTimeout(resolve, config.focusSettleMs))
    if (cancelled) throw new CancelledError()
    steps.push(await step('type', `Type ${intent.text.length} characters`, async () => {
      const result = await withDisplay(() => typeText(intent.text, { delay: config.typeDelay }))
      if (!result.ok) throw new Error(result.error)
      return `${result.characters} characters`
    }))
    return { intent: 'type_text', steps, windowId: target?.id ?? lastWindowId }
  }

  async function runWebSearch(intent) {
    const steps = []
    let url = ''
    steps.push(await step('build', 'Build the search URL', async () => {
      url = searchUrl(intent.query, intent.engine, config.searchBaseUrl)
      return url
    }))
    if (cancelled) throw new CancelledError()
    steps.push(await step('open', 'Open it in the browser', async () => {
      if (config.browserCommand) {
        const argv = String(config.browserCommand).split(/\s+/).concat([url])
        const launched = launchArgv(argv)
        return launched.command
      }
      const browser = await withDisplay(defaultBrowser)
      const launched = launchArgv([...browser.argv, url])
      return `${browser.name}: ${launched.command}`
    }))
    steps.push(await step('wait', 'Wait for the browser to react', async () => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return 'handed to the browser'
    }))
    return { intent: 'web_search', steps, url }
  }

  async function runFillForm(intent) {
    const steps = []
    const target = await activateTarget('')
    if (target) {
      steps.push(await step('focus', 'Focus the window', async () => {
        // Focus explicitly: the overlay may hold keyboard focus while it listens.
        // The click hands keyboard focus to the page content (a toolkit focus
        // traversal would otherwise swallow the first Tab); the bottom centre of
        // a window is chosen because it is almost always empty chrome or footer.
        await focusWindow(target.id)
        const focused = await run('xdotool', ['getwindowfocus'])
        const focusedId = focused.stdout.trim()
        const className = focusedId ? await windowClass(focusedId) : ''
        return `${target.title} [focus: ${className || focusedId || 'none'}]`
      }))
    }
    if (config.focusSettleMs) await new Promise((resolve) => setTimeout(resolve, config.focusSettleMs))
    // Walk the tab order: the generic way to fill a form without looking at the
    // DOM. No synthetic Escape here - that is the global stop gesture.
    for (const field of intent.fields) {
      if (cancelled) throw new CancelledError()
      steps.push(await step(`field-${field.label.toLowerCase().replace(/\s+/g, '-')}`,
        `Fill ${field.label}`, async () => {
          await withDisplay(() => pressKey('Tab'))
          await new Promise((resolve) => setTimeout(resolve, 15))
          const typed = await withDisplay(() => typeText(field.value, { delay: config.typeDelay }))
          if (!typed.ok) throw new Error(typed.error)
          return field.value
        }))
    }
    if (cancelled) throw new CancelledError()
    steps.push(await step('submit', 'Submit the form', async () => {
      await withDisplay(() => pressKey('Return'))
      return 'Return pressed'
    }))
    return { intent: 'fill_form', steps, fields: intent.fields }
  }

  /** Execute one parsed intent (used by the pattern planner and the LLM planner). */
  /** Open one http(s) URL through the desktop's URL handler, never by typing it. */
  async function runOpenUrl(intent) {
    const steps = []
    const url = /^https?:\/\//i.test(String(intent.url))
      ? String(intent.url) : `https://${String(intent.url)}`
    steps.push(await step('open', `Öffne ${url}`, async () => {
      const launched = launchArgv(['xdg-open', url])
      return launched.command
    }))
    if (cancelled) throw new CancelledError()
    return { intent: 'open_url', steps, ok: true, url }
  }

  function runIntent(intent) {
    switch (intent.intent) {
      case 'open_url': return runOpenUrl(intent)
      case 'open_app': return runOpenApp(intent)
      case 'type_text': return runTypeText(intent)
      case 'web_search': return runWebSearch(intent)
      case 'fill_form': return runFillForm(intent)
      default: return runSimple(intent)
    }
  }

  /** Human label for one model-planned step. */
  function planLabel(step) {
    if (step.label) return step.label
    switch (step.action) {
      case 'open_url': return `Öffne ${step.url}`
      case 'open_app': return `Öffne ${step.app}`
      case 'type_text': return step.target
        ? `Tippe in ${step.target}` : 'Tippe den Text'
      case 'web_search': return `Suche: ${step.query}`
      case 'fill_form': return `Formular: ${(step.fields || []).length} Felder`
      case 'click': return `Klick ${step.x},${step.y}`
      case 'key': return `Taste ${step.combination}`
      case 'scroll': return step.amount >= 0 ? 'Scrolle nach unten' : 'Scrolle nach oben'
      case 'wait': return `Warte ${step.ms} ms`
      default: return step.action
    }
  }

  /** Map a model step onto one of the engine's intents. */
  function stepToIntent(step) {
    switch (step.action) {
      case 'open_url': return { intent: 'open_url', url: step.url }
      case 'open_app': return { intent: 'open_app', app: step.app }
      case 'type_text': return { intent: 'type_text', text: step.text, target: step.target || '' }
      case 'web_search': return { intent: 'web_search', query: step.query, engine: step.engine || 'duckduckgo' }
      case 'fill_form': return { intent: 'fill_form', fields: step.fields || [] }
      case 'click': return { intent: 'click', x: step.x ?? 0, y: step.y ?? 0 }
      case 'key': return { intent: 'key', combination: step.combination || 'Return' }
      case 'scroll': return { intent: 'scroll', amount: step.amount ?? 3 }
      case 'wait': return { intent: 'wait', ms: step.ms ?? 250 }
      default: return null
    }
  }

  /**
   * Execute a plan produced by the model.
   *
   * The steps are announced to the overlay before the first action, so the user
   * sees the whole plan (numbered pills) instead of one surprise after another.
   */
  async function executePlan(modelPlan) {
    cancelled = false
    const started = now()
    const plan = Array.isArray(modelPlan?.steps) ? modelPlan.steps : []
    const result = {
      instruction: currentInstruction, intent: 'llm_plan', ok: true, steps: [],
      say: modelPlan?.say ?? '', totalMs: 0, planned: plan.map(planLabel),
    }
    if (!plan.length) {
      result.totalMs = Math.round((now() - started) * 10) / 10
      return result
    }
    emit({ type: 'plan', steps: plan.map((step, index) => ({
      id: `p${index}`, label: planLabel(step) })) })
    for (const [index, step] of plan.entries()) {
      if (cancelled) {
        result.ok = false
        result.cancelled = true
        result.reason = 'cancelled'
        break
      }
      if (step.action === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, Math.min(5000, step.ms ?? 250)))
        continue
      }
      const intent = stepToIntent(step)
      if (!intent) continue
      try {
        const outcome = await withDisplay(() => runIntent(intent))
        result.steps.push(...(outcome?.steps ?? []))
      } catch (error) {
        result.ok = false
        result.reason = error?.message ?? String(error)
        break
      }
      void index
    }
    result.totalMs = Math.round((now() - started) * 10) / 10
    if (result.steps.some((entry) => entry.ok === false)) result.ok = false
    return result
  }

  async function runSimple(intent) {
    const steps = []
    if (intent.intent === 'click') {
      steps.push(await step('click', `Click ${intent.x},${intent.y}`, async () => {
        await withDisplay(() => click(intent.x, intent.y))
        return `${intent.x},${intent.y}`
      }))
    } else if (intent.intent === 'scroll') {
      steps.push(await step('scroll', `Scroll ${intent.amount > 0 ? 'down' : 'up'}`, async () => {
        await withDisplay(() => scroll(intent.amount))
        return String(intent.amount)
      }))
    } else if (intent.intent === 'key') {
      steps.push(await step('key', `Press ${intent.combination}`, async () => {
        const result = await withDisplay(() => pressKey(intent.combination))
        if (!result.ok) throw new Error(result.error)
        return intent.combination
      }))
    } else if (intent.intent === 'stop') {
      steps.push(await step('stop', 'Stop the current task', async () => 'cancelled'))
      cancel()
    }
    return { intent: intent.intent, steps }
  }

  /**
   * Execute one instruction end to end.
   * @param {string} instruction
   */
  async function execute(instruction) {
    cancelled = false
    currentInstruction = instruction
    const started = now()
    const intent = plan(instruction)
    const result = { instruction, intent: intent.intent, ok: false, steps: [], totalMs: 0 }
    if (intent.intent === 'unsupported' || intent.intent === 'empty') {
      result.ok = false
      result.reason = intent.reason
      result.totalMs = Math.round((now() - started) * 10) / 10
      return result
    }
    emit({ type: 'plan', intent: intent.intent, steps: [] })
    try {
      const outcome = await withDisplay(() => runIntent(intent))
      result.steps = outcome.steps
      result.ok = outcome.steps.every((entry) => entry.ok)
      Object.assign(result, Object.fromEntries(Object.entries(outcome)
        .filter(([key]) => key !== 'steps')))
    } catch (error) {
      if (error instanceof CancelledError) {
        result.ok = false
        result.cancelled = true
        result.reason = 'cancelled'
      } else {
        result.ok = false
        result.reason = error.message
        result.failedStep = error.stepId ?? null
      }
    }
    result.totalMs = Math.round((now() - started) * 10) / 10
    return result
  }

  function cancel() {
    cancelled = true
  }

  return {
    display, config, execute, executePlan, plan, cancel,
    get cancelled() { return cancelled },
    get instruction() { return currentInstruction },
    resetWindow() { lastWindowId = null },
    async geometry() { return withDisplay(displayGeometry) },
    async pointer() { return withDisplay(pointer) },
    async activeWindow() {
      const active = await run('xdotool', ['getwindowfocus'])
      const id = active.stdout.trim()
      if (!id || id === '0') return null
      return { id, title: await windowTitle(id), className: await windowClass(id) }
    },
  }
}

export class CancelledError extends Error {
  constructor(message = 'cancelled') {
    super(message)
    this.name = 'CancelledError'
  }
}
