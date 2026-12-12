import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { InviteCardChannel } from './card.ts'
import type { Icon } from './icon.ts'
import type { CardJob, CardResult } from './worker.ts'

type Job = { kind: 'home' } | { kind: 'invite'; channel: InviteCardChannel }

/** What an invite card shows; `iconKey` names the stored icon, if the channel has one. */
export type CardChannel = Omit<InviteCardChannel, 'icon'> & { iconKey?: string | null }

const MAX_CACHED = 200
const TIMEOUT_MS = 10_000

/**
 * Renders link preview cards in a worker thread and keeps the last few hundred in memory, keyed by
 * everything drawn on them, so a renamed channel or a new icon is a new card.
 */
export class CardRenderer {
  #worker: Worker | undefined
  #next = 1
  #pending = new Map<number, { resolve: (bytes: Buffer) => void; reject: (error: Error) => void }>()
  #cache = new Map<string, Promise<Buffer>>()

  /** A short tag for what a card shows: put it in the card's URL so apps that cache by URL refetch. */
  static version(channel?: CardChannel): string {
    const key = channel
      ? JSON.stringify([
          channel.id,
          channel.name,
          channel.initials,
          channel.color,
          channel.iconKey ?? '',
        ])
      : 'home'
    return createHash('sha256').update(key).digest('base64url').slice(0, 10)
  }

  /** The card for every page but an invite. */
  home(): Promise<Buffer> {
    return this.#cached('home', () => this.#run({ kind: 'home' }))
  }

  /** An invite's card. `loadIcon` fetches the channel's icon when it has one and it is not cached. */
  invite(channel: CardChannel, loadIcon: () => Promise<Icon | null>): Promise<Buffer> {
    return this.#cached(CardRenderer.version(channel), async () => {
      const icon = channel.iconKey ? await loadIcon() : null
      const { iconKey: _, ...drawn } = channel
      return this.#run({ kind: 'invite', channel: { ...drawn, icon } })
    })
  }

  #cached(key: string, make: () => Promise<Buffer>): Promise<Buffer> {
    const hit = this.#cache.get(key)
    if (hit) {
      // Most recently used goes last; the first is the next to go.
      this.#cache.delete(key)
      this.#cache.set(key, hit)
      return hit
    }
    const card = make()
    this.#cache.set(key, card)
    card.catch(() => this.#cache.delete(key))
    while (this.#cache.size > MAX_CACHED) {
      const oldest = this.#cache.keys().next().value
      if (oldest === undefined) break
      this.#cache.delete(oldest)
    }
    return card
  }

  #run(job: Job): Promise<Buffer> {
    const worker = this.#start()
    const id = this.#next++
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error('Card render timed out'))
      }, TIMEOUT_MS)
      this.#pending.set(id, {
        resolve: (bytes) => {
          clearTimeout(timer)
          resolve(bytes)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      worker.postMessage({ id, ...job } as CardJob)
    })
  }

  #start(): Worker {
    if (this.#worker) return this.#worker
    const worker = new Worker(new URL('./worker.ts', import.meta.url))
    worker.unref()
    worker.on('message', (result: CardResult) => {
      const waiting = this.#pending.get(result.id)
      if (!waiting) return
      this.#pending.delete(result.id)
      if (result.bytes) waiting.resolve(Buffer.from(result.bytes))
      else waiting.reject(new Error(result.error ?? 'Card render failed'))
    })
    const fail = (error: Error) => {
      this.#worker = undefined
      for (const waiting of this.#pending.values()) waiting.reject(error)
      this.#pending.clear()
    }
    worker.on('error', fail)
    worker.on('exit', (code) => fail(new Error(`Card worker exited (${code})`)))
    this.#worker = worker
    return worker
  }

  async close(): Promise<void> {
    await this.#worker?.terminate()
    this.#worker = undefined
  }
}
