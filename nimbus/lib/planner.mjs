/**
 * The planning prompt and the plan parser for Nimbus's LLM mode.
 *
 * Nimbus is an agent, not a command table: the recognised sentence goes to the
 * model, the model answers with a short JSON plan, and the engine executes it.
 * The deterministic patterns in engine.mjs remain only as a fallback for the case
 * where no model answers.
 *
 * The plan is deliberately tiny and safe: a handful of actions this build can
 * actually perform, no shell, no arbitrary code.
 */

export const PLAN_ACTIONS = [
  'open_app', 'open_url', 'type_text', 'web_search', 'fill_form',
  'click', 'key', 'scroll', 'wait',
]

export const SYSTEM_PROMPT = `Du bist die Planungsschicht von "Nimbus", einem Agenten, der einen Linux-X11-Desktop bedient.
Der Nutzer spricht Deutsch oder Englisch. Übersetze die Äußerung in ausführbare Schritte.

Antworte AUSSCHLIESSLICH mit JSON, ohne Erklärung, ohne Code-Fences:
{"say":"<optional kurze Antwort an den Nutzer>","steps":[ ... ]}

Erlaubte Schritte (nur diese):
{"action":"open_app","app":"<App-Name wie gesagt, z.B. texteditor, rechner, einstellungen>"}
{"action":"type_text","text":"<einzutippender Text>","target":"<optional Fenster/App>"}
{"action":"open_url","url":"https://<seite>"}
{"action":"web_search","query":"<Suchbegriff>","engine":"duckduckgo|google|bing|ecosia"}
{"action":"fill_form","fields":[{"label":"Vorname","value":"Anna"}]}
{"action":"click","x":640,"y":400}
{"action":"key","combination":"ctrl+l"}
{"action":"scroll","amount":3}
{"action":"wait","ms":300}

Regeln:
- Maximal 6 Schritte. Keine Erklärungen, keine Platzhalter.
- Kleine Plauderei oder unklare Absicht: steps leer lassen und in "say" kurz antworten.
- Klingt die Äußerung wie ein Hörfehler (unsinnige Wortfolge, passt nicht zum Satzbau),
  frag in "say" kurz nach, statt etwas Falsches auszuführen: steps leer.
- Steht ein "(Kontext: …)"-Block dabei, beschreibt er den vorherigen Auftrag und was
  schon passiert ist. Nutze ihn, um "es", "das", "dort" und "weiter" aufzulösen,
  statt nachzufragen.
- Nur das tun, was gesagt wurde. Nichts löschen, senden oder kaufen ohne ausdrückliche Anweisung.
- Etwas in einen Warenkorb zu legen ist keine Bestellung und darf ausgeführt werden,
  wenn es ausdrücklich gesagt wurde.
- Namen kommen manchmal falsch erkannt an (Fremdwörter, Produktnamen). Ordne einen
  offensichtlichen Hörfehler dem gemeinten Namen zu, statt nachzufragen - "Chat GPT"
  als "Chatschi Pi Ti", "Warenkorb" als "Wahrenkorb", "Einkaufswagen" als
  "Einkaufsfaden". Im Zweifel lieber nachfragen.
- "in den <App>" gehört als "target" an type_text, nicht als eigener Schritt.
- Eine Suche im Web ist web_search, keine Tastenkombination.
- "Gehe auf <Seite>", "öffne <Seite>" mit einer Website ist open_url mit vollständiger
  https-URL. Tippe niemals eine URL per type_text in Adress- oder Suchfelder.
- Liegt ein Screenshot bei, nutze ihn: beschreibe in "say" kurz, was du siehst, und
  klicke mit "click" auf die Stelle im Bild, die gemeint ist ("das beste Angebot",
  "der Knopf oben rechts"). Koordinaten beziehen sich immer auf das Bild, nie auf
  den Text.
- Wenn der Nutzer eine App und einen Text nennt ("schreibe X in den Editor"), sind das zwei Schritte: open_app (falls nötig) und type_text.`

/**
 * Add the recogniser's own confidence to the user turn.
 *
 * The transcript is the weakest link on a Bluetooth headset, and a sentence that
 * "sounds wrong" is usually a mis-hearing. Telling the model how sure the
 * recogniser was lets it ask back instead of inventing an action.
 */
export function withConfidence(text, confidence, engine = null) {
  if (confidence == null || !Number.isFinite(Number(confidence))) return text
  const value = Number(confidence)
  // The two engines report different scales: vosk gives mean word confidence
  // (0.8-0.95 for clean speech), whisper gives exp(mean log probability), which
  // reads much lower for text that is still perfectly right ("Schreibe den Text
  // in den Text" scored 0.39). Comparing them against one threshold made the
  // model ask back on correct sentences.
  const sure = engine === 'whisper' ? 0.55 : 0.75
  const unsure = engine === 'whisper' ? 0.35 : 0.55
  const note = value >= sure ? 'sicher'
    : value >= unsure ? 'unsicher' : 'sehr unsicher - wahrscheinlich ein Hörfehler'
  const source = engine === 'whisper' ? 'Whisper' : 'Spracherkennung'
  return `${text}\n\n(Erkennungsgüte ${source}: ${value.toFixed(2)} - ${note})`
}

/**
 * Append what the model needs to resolve "es", "das", "dort".
 *
 * Every sentence used to be planned in a vacuum, so a follow-up like "lege es in
 * den Warenkorb" after "suche auf Amazon nach einem Gaming PC" got a "which
 * product?" back instead of an action.
 */
export function withContext(text, context) {
  if (!context) return text
  return `${text}\n\n(Kontext: ${String(context).slice(0, 400)})`
}

/**
 * Describe the attached screenshot.
 *
 * The model answers in the pixels of the picture it was given, so the size has to
 * be part of the prompt - the daemon scales those coordinates back to the screen
 * before clicking.
 */
export function withVision(text, image, screen) {
  if (!image?.width || !image?.height) return text
  const ratio = screen?.width && screen?.height
    ? ` Das Bild ist verkleinert; die Bildschirmauflösung ist ${screen.width}x${screen.height}.`
    : ''
  return `${text}\n\n(Screenshot des gesamten Bildschirms, ${image.width}x${image.height} Pixel.${ratio}
Antworte mit "click" in Koordinaten DIESES Bildes: x von 0 bis ${image.width}, y von 0 bis ${image.height}.
Die Kapsel am oberen Bildrand ist Nimbuss eigene Anzeige - ignoriere sie.
Klicke nur, wenn du das Ziel im Bild sicher erkennst; sonst frag in "say" nach.)`
}

/** Extract the first JSON object from a model reply, tolerating fences. */
export function extractJson(text) {
  if (!text) return null
  const cleaned = String(text).replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < cleaned.length; index += 1) {
    const char = cleaned[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try { return JSON.parse(cleaned.slice(start, index + 1)) } catch { return null }
      }
    }
  }
  return null
}

/** Validate and normalise a model plan; returns null when it is unusable. */
export function parsePlan(text) {
  const raw = typeof text === 'string' ? extractJson(text) : text
  if (!raw || typeof raw !== 'object') return null
  const steps = []
  for (const step of Array.isArray(raw.steps) ? raw.steps.slice(0, 6) : []) {
    if (!step || typeof step !== 'object') continue
    const action = String(step.action || '').toLowerCase()
    if (!PLAN_ACTIONS.includes(action)) continue
    if (action === 'open_app' && !step.app) continue
    if (action === 'type_text' && !step.text) continue
    if (action === 'web_search' && !step.query) continue
    if (action === 'open_url' && !step.url) continue
    if (action === 'fill_form' && !Array.isArray(step.fields)) continue
    steps.push({
      action,
      ...(step.app ? { app: String(step.app) } : {}),
      ...(step.text ? { text: String(step.text) } : {}),
      ...(step.target ? { target: String(step.target) } : {}),
      ...(step.query ? { query: String(step.query) } : {}),
      ...(step.url ? { url: String(step.url) } : {}),
      ...(step.engine ? { engine: String(step.engine).toLowerCase() } : {}),
      ...(Array.isArray(step.fields)
        ? { fields: step.fields.filter((field) => field && field.label).map((field) => ({
            label: String(field.label), value: String(field.value ?? '') })) }
        : {}),
      ...(Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))
        ? { x: Number(step.x), y: Number(step.y) } : {}),
      ...(step.combination ? { combination: String(step.combination) } : {}),
      ...(Number.isFinite(Number(step.amount)) ? { amount: Number(step.amount) } : {}),
      ...(Number.isFinite(Number(step.ms)) ? { ms: Number(step.ms) } : {}),
      ...(step.label ? { label: String(step.label) } : {}),
    })
  }
  const say = typeof raw.say === 'string' ? raw.say.trim().slice(0, 300) : ''
  if (steps.length === 0 && !say) return null
  return { say, steps }
}

export const VERIFY_PROMPT = `Du bist die Kontrollschicht von "Nimbus", einem Agenten, der einen Linux-Desktop bedient.
Du bekommst das Ziel des Nutzers, die bereits ausgeführten Schritte und einen Screenshot des
aktuellen Bildschirms. Entscheide, ob das Ziel erreicht ist - und wenn nicht, was jetzt zu tun ist.

Antworte AUSSCHLIESSLICH mit JSON, ohne Erklärung, ohne Code-Fences:
{"done":true,"say":"<kurz, was du siehst>"}
{"done":false,"say":"<kurz, was fehlt>","steps":[ ... ]}

Regeln:
- done=true nur, wenn der Screenshot das Ziel erkennbar zeigt (Fenster offen, Text im Feld,
  Seite geladen, Treffer sichtbar). Ein leerer Bildschirm, ein Dialog oder eine Fehlermeldung
  ist NICHT erledigt.
- Höchstens 3 Korrekturschritte, nur aus den Aktionen open_app, type_text, web_search,
  fill_form, click, key, scroll, wait.
- Koordinaten für "click" beziehen sich auf das Bild, nicht auf den Text.
- Ist das Ziel nachweislich erreicht oder nicht erreichbar, antworte ohne "steps".
- Erfinde keinen Erfolg und keine Schritte, die das Ziel verändern statt herbeizuführen.`

/** Validate one verification answer: {done, say, steps} or null. */
export function parseVerdict(text) {
  const raw = typeof text === 'string' ? extractJson(text) : text
  if (!raw || typeof raw !== 'object') return null
  const plan = parsePlan({ ...raw, say: typeof raw.say === 'string' ? raw.say : undefined })
  const done = raw.done === true || raw.ok === true || raw.complete === true
  const say = plan?.say ?? ''
  const steps = plan?.steps ?? []
  if (!done && !steps.length && !say) return null
  return { done, say, steps }
}
