import { parentPort } from 'node:worker_threads'
import { homeCardSvg, type InviteCardChannel, inviteCardSvg, renderCard } from './card.ts'
import { drawableIcon } from './icon.ts'

/** Renders cards off the main thread: one takes some 250 ms of CPU, too long to hold up the API. */

export type CardJob = { id: number } & (
  | { kind: 'home' }
  | { kind: 'invite'; channel: InviteCardChannel }
)
export type CardResult = { id: number; bytes?: Uint8Array; error?: string }

parentPort?.on('message', async (job: CardJob) => {
  try {
    let svg: string
    if (job.kind === 'home') svg = homeCardSvg()
    else {
      const icon = job.channel.icon ? await drawableIcon(job.channel.icon) : undefined
      svg = inviteCardSvg({ ...job.channel, icon })
    }
    const bytes = renderCard(svg)
    parentPort?.postMessage({ id: job.id, bytes } satisfies CardResult, [
      bytes.buffer as ArrayBuffer,
    ])
  } catch (error) {
    parentPort?.postMessage({ id: job.id, error: String(error) } satisfies CardResult)
  }
})
