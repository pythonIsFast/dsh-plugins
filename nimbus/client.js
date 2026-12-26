/**
 * Nimbus Web panel: a real on/off switch in the DSH composer tool row.
 *
 * The switch sits with the compact controls at the left of the composer (above
 * the more menu) and is the only way to start the resident listener besides the
 * global hotkey: off means the capsule is gone, the microphone is released and a
 * Bluetooth headset returns to high-quality playback.
 *
 * Everything goes through the session command `/nimbus on|off`, the same
 * implementation the agent tool and the hotkey use.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-nimbus',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'nimbus'

    const EN = {
      'on': 'Nimbus on',
      'off': 'Nimbus',
      'aria.on': 'Nimbus is listening. Press to switch it off.',
      'aria.off': 'Nimbus is off. Press to let it listen.',
      'title.on': 'Nimbus is listening — click to switch off',
      'title.off': 'Nimbus is off — click to listen',
      'error': 'Nimbus did not answer',
    }

    const DE = {
      'on': 'Nimbus an',
      'off': 'Nimbus',
      'aria.on': 'Nimbus hört zu. Zum Ausschalten drücken.',
      'aria.off': 'Nimbus ist aus. Zum Einschalten drücken.',
      'title.on': 'Nimbus hört zu — zum Ausschalten klicken',
      'title.off': 'Nimbus ist aus — zum Einschalten klicken',
      'error': 'Nimbus hat nicht geantwortet',
    }

    // Only host theme tokens, so light and dark follow the application.
    const STYLES = `
      .sky-switch { display: inline-flex; align-items: center; gap: 6px;
        box-sizing: border-box; height: 28px; padding: 0 9px; margin: 0;
        border-radius: var(--dsw-radius-sm); border: 0.5px solid transparent;
        background: transparent; color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 12px; line-height: 20px; cursor: pointer;
        transition: background-color .12s, color .12s; }
      .sky-switch:hover:not(:disabled) { background: var(--dsw-alias-card-fill-hover);
        color: var(--dsw-alias-label-primary); }
      .sky-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid
        var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 2px; }
      .sky-switch:disabled { opacity: .6; cursor: default; }
      .sky-switch[data-on="true"] {
        background: var(--dsw-alias-state-business-tertiary);
        color: var(--dsw-alias-state-business-primary);
        border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent); }
      .sky-switch__icon { width: 14px; height: 14px; flex: none; display: block; }
      .sky-switch[data-on="true"] .sky-switch__icon { filter: drop-shadow(0 0 4px
        color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent)); }
      .sky-switch__error { color: var(--dsw-alias-state-error-primary); font-size: 11px; }
    `

    function Switch(props) {
      const t = props.t
      const setEnabled = props.setEnabled
      const readState = props.readState
      const [on, setOn] = React.useState(Boolean(props.initialOn))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)

      // The page can be reloaded while the daemon keeps listening: ask once.
      React.useEffect(() => {
        let alive = true
        Promise.resolve(readState && readState()).then((state) => {
          if (alive && state && typeof state.on === 'boolean') setOn(state.on)
        }, () => {})
        return () => { alive = false }
      }, [readState])

      const toggle = React.useCallback(() => {
        if (busy) return
        setBusy(true)
        setError(null)
        Promise.resolve(setEnabled(!on)).then((outcome) => {
          setBusy(false)
          if (outcome === true) { setOn(!on); return }
          setError(typeof outcome === 'string' ? outcome : t('error'))
        }, (reason) => {
          setBusy(false)
          setError(reason && reason.message ? String(reason.message) : t('error'))
        })
      }, [busy, on, setEnabled])

      return h('span', null,
        h('style', null, STYLES),
        h('button', {
          type: 'button',
          className: 'sky-switch',
          'data-on': on ? 'true' : 'false',
          'aria-pressed': on,
          'aria-label': t(on ? 'aria.on' : 'aria.off'),
          title: t(on ? 'title.on' : 'title.off'),
          disabled: busy,
          onClick: toggle,
        },
          h('svg', {
            className: 'sky-switch__icon',
            viewBox: '0 0 16 16',
            'aria-hidden': true,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: on ? 0 : 1.6,
            strokeLinecap: 'round',
          },
            h('path', {
              d: 'M8 2.4a1.9 1.9 0 0 1 1.9 1.9v3.4a1.9 1.9 0 0 1-3.8 0V4.3A1.9 1.9 0 0 1 8 2.4Z',
              fill: on ? 'currentColor' : 'none',
              stroke: 'currentColor',
            }),
            h('path', { d: 'M4.6 7.6a3.4 3.4 0 0 0 6.8 0M8 11v2.2', stroke: 'currentColor' })),
          t(on ? 'on' : 'off')),
        error ? h('span', { className: 'sky-switch__error', role: 'status', title: error },
          error.length > 40 ? `${error.slice(0, 40)}…` : error) : null)
    }

    return {
      inject: ['slots', 'locale', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, de: DE }), 'nimbus: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: '@local/dsh-nimbus',
          order: 40,
          locale: NS,
          inject: (sessionId) => ({
            readState: async () => {
              const commands = ctx.get?.('remote.commands') ?? ctx.remote?.commands
              if (!commands || typeof commands.execute !== 'function') return null
              const result = await commands.execute(sessionId, '/nimbus status', [])
              const text = result && result.ok === true && result.value
                && result.value.result ? result.value.result.text : null
              if (!text) return null
              try {
                const status = JSON.parse(text)
                return { on: Boolean(status && status.asr && status.asr.running) }
              } catch {
                return null
              }
            },
            setEnabled: async (enabled) => {
              const commands = ctx.get?.('remote.commands') ?? ctx.remote?.commands
              if (!commands || typeof commands.execute !== 'function') {
                return 'remote.commands unavailable'
              }
              // The first click right after a page load can race the Remote mount;
              // one short retry turns that into a normal success.
              let result
              for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                  result = await commands.execute(sessionId, `/nimbus ${enabled ? 'on' : 'off'}`, [])
                  if (result) break
                } catch (error) {
                  if (attempt === 1) return `execute failed: ${error?.message ?? error}`
                }
                await new Promise((resolve) => setTimeout(resolve, 250))
              }
              if (!result) return 'no answer'
              if (result.ok !== true) {
                return result.error
                  ? `${result.error.code}: ${result.error.message}`
                  : 'command rejected'
              }
              const outcome = result.value && result.value.result
              if (!outcome) return 'unknown command /nimbus'
              if (outcome.kind === 'error') return outcome.text || 'command failed'
              return true
            },
          }),
          // The switch starts off; the daemon is silent until it is pressed (or
          // the global hotkey is used), so nothing listens behind the user's back.
          initialOn: false,
        }, Switch))
      },
    }
  },
})
