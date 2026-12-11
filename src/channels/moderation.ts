import type { FastifyInstance } from 'fastify'
import { type ChannelMember, getMember } from '../db/channels.ts'
import { listRooms } from '../db/rooms.ts'
import { applyVoiceRights } from '../livekit/service.ts'
import type { VoiceRights } from '../livekit/tokens.ts'
import { withPresence } from './membership.ts'

/** What a member may send in the channel's calls, from their mute and time-out. */
export const voiceRightsOf = (
  member: Pick<ChannelMember, 'voiceMuted' | 'timedOutUntil'>,
): VoiceRights => ({
  speak: member.timedOutUntil === null,
  mic: !member.voiceMuted,
})

/** The channel room whose call the user is in now, if any. */
export function voiceRoomOf(app: FastifyInstance, channelId: string, userId: string) {
  return listRooms(app.db, channelId).find((room) => app.voice.usersIn(room.id).includes(userId))
}

/** Tells the channel that the member changed (role, mute or time-out). */
export function announceMember(app: FastifyInstance, channelId: string, userId: string) {
  const member = getMember(app.db, channelId, userId)
  if (!member) return undefined
  const data = withPresence(app, member)
  app.hub.toChannel(channelId, { type: 'member.updated', data: { channelId, member: data } })
  return data
}

/** Applies the member's current voice rights to the call they are in (best effort). */
export function syncVoiceRights(app: FastifyInstance, channelId: string, userId: string) {
  const member = getMember(app.db, channelId, userId)
  const room = member && voiceRoomOf(app, channelId, userId)
  if (!member || !room) return
  applyVoiceRights(app.config, room.id, userId, voiceRightsOf(member)).catch((error: unknown) =>
    app.log.warn({ err: error, userId, roomId: room.id }, 'could not apply voice rights'),
  )
}

/** Timers that end time-outs, one per member, keyed `channelId:userId`. */
export class TimeOutTimers {
  readonly #timers = new Map<string, NodeJS.Timeout>()

  set(key: string, at: number | null, onEnd: () => void) {
    clearTimeout(this.#timers.get(key))
    this.#timers.delete(key)
    if (at === null) return
    // A little after the end, so the end has passed by the time the member is read again.
    const timer = setTimeout(
      () => {
        this.#timers.delete(key)
        onEnd()
      },
      Math.max(0, at - Date.now()) + 250,
    )
    timer.unref()
    this.#timers.set(key, timer)
  }

  close() {
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
  }
}

/**
 * Time-outs end on their own: the API tells the channel and gives the voice back when one runs
 * out. A restart forgets these timers, but the database still holds the end, so what a member may
 * do from then on (a new voice token, posting) is right either way.
 */
export function scheduleTimeOutEnd(
  app: FastifyInstance,
  channelId: string,
  userId: string,
  until: number | null,
) {
  app.timeOuts.set(`${channelId}:${userId}`, until, () => {
    if (!announceMember(app, channelId, userId)) return
    syncVoiceRights(app, channelId, userId)
  })
}
