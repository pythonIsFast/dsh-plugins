/**
 * Nimbus IPC: one UNIX socket, newline-delimited JSON, several peers.
 *
 * The overlay, the CLI and the DSH plugin all speak this protocol. It is
 * deliberately dumb - a socket, a broadcast, and a per-connection request /
 * response channel - so that a slow reader can never block the engine, which is
 * what keeps the latency budget predictable.
 */

import { Socket, createServer } from 'node:net'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Start the IPC server.
 *
 * @param {{
 *   path: string,
 *   onMessage?: (message: any, reply: (message: any) => void, peer: any) => void,
 *   log?: (line: string) => void,
 * }} options
 */
export function createIpcServer({ path, onMessage, log = () => {} }) {
  const peers = new Set()

  const directory = dirname(path)
  try { mkdirSync(directory, { recursive: true }) } catch { /* exists */ }
  if (existsSync(path)) {
    try { rmSync(path) } catch { /* a live daemon owns it; connect check protects us */ }
  }

  const server = createServer((socket) => {
    const peer = { socket, buffer: '', id: Math.random().toString(36).slice(2, 8) }
    peers.add(peer)
    const reply = (message) => {
      if (socket.destroyed) return false
      try {
        socket.write(`${JSON.stringify(message)}\n`)
        return true
      } catch {
        return false
      }
    }
    socket.on('data', (chunk) => {
      peer.buffer += chunk
      let index
      while ((index = peer.buffer.indexOf('\n')) >= 0) {
        const line = peer.buffer.slice(0, index).trim()
        peer.buffer = peer.buffer.slice(index + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        try { onMessage?.(message, reply, peer) } catch (error) {
          log(`ipc handler failed: ${error?.message ?? error}`)
        }
      }
    })
    socket.on('error', () => { /* client vanished */ })
    socket.on('close', () => { peers.delete(peer) })
    reply({ type: 'welcome', id: peer.id })
  })

  server.on('error', (error) => log(`ipc server error: ${error.message}`))

  return {
    peers,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => {
          server.removeListener('error', reject)
          resolve(path)
        })
      })
    },
    broadcast(message) {
      const payload = `${JSON.stringify(message)}\n`
      for (const peer of peers) {
        if (peer.socket.destroyed) continue
        try { peer.socket.write(payload) } catch { /* peer gone */ }
      }
    },
    async close() {
      for (const peer of peers) {
        try { peer.socket.end() } catch { /* already closed */ }
      }
      await new Promise((resolve) => server.close(resolve))
      try { rmSync(path, { force: true }) } catch { /* already gone */ }
    },
  }
}

/**
 * A long-lived client connection (the plugin's planner peer).
 *
 * Unlike `ipcRequest` this stays open, reconnects, and handles messages the
 * daemon pushes: the daemon asks for a plan, the plugin answers.
 */
export function createIpcClient({ path, onMessage, onOpen, log = () => {}, hello = null }) {
  let socket = null
  let closed = false
  let buffer = ''

  const connect = () => {
    if (closed) return
    const next = new (Socket)()
    next.on('connect', () => {
      buffer = ''
      log('connected to the daemon')
      if (hello) send(hello)
      onOpen?.()
    })
    next.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let parsed
        try { parsed = JSON.parse(line) } catch { continue }
        try { onMessage?.(parsed) } catch (error) {
          log(`planner handler failed: ${error?.message ?? error}`)
        }
      }
    })
    next.on('error', () => { /* retried below */ })
    next.on('close', () => {
      if (socket === next) socket = null
      if (!closed) setTimeout(connect, 800)
    })
    socket = next
    try { next.connect(path) } catch { socket = null; setTimeout(connect, 800) }
  }

  function send(message) {
    if (!socket || socket.destroyed) return false
    try {
      socket.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  connect()
  return {
    send,
    get connected() { return Boolean(socket) && !socket.destroyed },
    close() {
      closed = true
      try { socket?.end() } catch { /* already closed */ }
    },
  }
}

/**
 * Send one message to a running daemon and wait for a reply of a matching kind.
 * @param {string} path
 * @param {Record<string, unknown>} message
 * @param {{timeout?: number, expect?: string[]}} [options]
 */
export function ipcRequest(path, message, options = {}) {
  const timeout = options.timeout ?? 15000
  const expect = options.expect ?? ['result', 'status', 'error', 'ok']
  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    const socket = new Socket()
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.destroy() } catch { /* already closed */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeout)
    socket.connect(path, () => {
      socket.write(`${JSON.stringify(message)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let parsed
        try { parsed = JSON.parse(line) } catch { continue }
        if (parsed.type === 'welcome') continue
        if (expect.includes(parsed.type)) finish(parsed)
      }
    })
    socket.on('error', (error) => finish({ ok: false, error: error.message }))
    socket.on('close', () => finish({ ok: false, error: 'closed' }))
  })
}
