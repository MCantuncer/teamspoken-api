import type { WebSocket } from '@fastify/websocket'
import type { ServerEvent } from './events.ts'

const HEARTBEAT_MS = 30_000

type Client = { userId: string; sessionHash: string; alive: boolean }

/**
 * Keeps every open WebSocket, broadcasts events to all of them and tracks which
 * users are online (at least one open socket).
 */
export class Hub {
  readonly #clients = new Map<WebSocket, Client>()
  readonly #heartbeat: NodeJS.Timeout

  constructor() {
    // Drop sockets that stop answering pings (sleeping laptops, dropped Wi-Fi).
    this.#heartbeat = setInterval(() => this.#checkAlive(), HEARTBEAT_MS)
    this.#heartbeat.unref()
  }

  add(socket: WebSocket, userId: string, sessionHash: string) {
    const wasOnline = this.isOnline(userId)
    this.#clients.set(socket, { userId, sessionHash, alive: true })
    socket.on('pong', () => {
      const client = this.#clients.get(socket)
      if (client) client.alive = true
    })
    socket.on('close', () => this.#remove(socket))
    socket.on('error', () => socket.terminate())
    if (!wasOnline) this.broadcast({ type: 'presence.online', data: { userId } })
  }

  broadcast(event: ServerEvent) {
    const payload = JSON.stringify(event)
    for (const socket of this.#clients.keys()) {
      if (socket.readyState === socket.OPEN) socket.send(payload)
    }
  }

  isOnline(userId: string): boolean {
    for (const client of this.#clients.values()) if (client.userId === userId) return true
    return false
  }

  onlineUserIds(): Set<string> {
    return new Set([...this.#clients.values()].map((client) => client.userId))
  }

  /** Closes the sockets opened with one session, e.g. after logout. */
  disconnectSession(sessionHash: string) {
    for (const [socket, client] of this.#clients) {
      if (client.sessionHash === sessionHash) socket.close(4001, 'signed out')
    }
  }

  close() {
    clearInterval(this.#heartbeat)
    for (const socket of this.#clients.keys()) socket.terminate()
    this.#clients.clear()
  }

  #remove(socket: WebSocket) {
    const client = this.#clients.get(socket)
    if (!client) return
    this.#clients.delete(socket)
    if (!this.isOnline(client.userId)) {
      this.broadcast({ type: 'presence.offline', data: { userId: client.userId } })
    }
  }

  #checkAlive() {
    for (const [socket, client] of this.#clients) {
      if (!client.alive) {
        socket.terminate()
        continue
      }
      client.alive = false
      socket.ping()
    }
  }
}
