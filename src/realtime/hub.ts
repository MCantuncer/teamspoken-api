import type { WebSocket } from '@fastify/websocket'
import { contactIds, memberIds } from '../db/channels.ts'
import type { Db } from '../db/database.ts'
import type { ServerEvent } from './events.ts'

const HEARTBEAT_MS = 30_000

type Client = { userId: string; sessionHash: string; alive: boolean }

/**
 * Keeps every open WebSocket, delivers events to the users allowed to see them
 * and tracks which users are online (at least one open socket). Recipients are
 * looked up when an event is sent, so someone who left or was kicked from a
 * channel stops getting its events at once.
 */
export class Hub {
  readonly #db: Db
  readonly #clients = new Map<WebSocket, Client>()
  readonly #heartbeat: NodeJS.Timeout

  constructor(db: Db) {
    this.#db = db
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
    if (!wasOnline) this.toContacts(userId, { type: 'presence.online', data: { userId } })
  }

  /** Sends to every open socket of the given users. */
  toUsers(userIds: Iterable<string>, event: ServerEvent) {
    const recipients = new Set(userIds)
    if (recipients.size === 0) return
    const payload = JSON.stringify(event)
    for (const [socket, client] of this.#clients) {
      if (recipients.has(client.userId) && socket.readyState === socket.OPEN) socket.send(payload)
    }
  }

  /** Sends to the channel's current members. */
  toChannel(channelId: string, event: ServerEvent) {
    this.toUsers(memberIds(this.#db, channelId), event)
  }

  /** Sends to the channel's current members but one (the person the event is about). */
  toChannelExcept(channelId: string, userId: string, event: ServerEvent) {
    this.toUsers(
      memberIds(this.#db, channelId).filter((id) => id !== userId),
      event,
    )
  }

  /** Sends to the user and everyone who shares a channel with them. */
  toContacts(userId: string, event: ServerEvent) {
    this.toUsers(contactIds(this.#db, userId), event)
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
      this.toContacts(client.userId, { type: 'presence.offline', data: { userId: client.userId } })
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
