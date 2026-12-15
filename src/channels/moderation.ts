import type { FastifyInstance } from 'fastify'
import { atLeast } from '../auth/guards.ts'
import { type Channel, type ChannelMember, type ChannelRole, getMember } from '../db/channels.ts'
import type { Db } from '../db/database.ts'
import type { Room } from '../db/rooms.ts'
import { listRooms } from '../db/rooms.ts'
import { heldAt } from '../db/users.ts'
import { AppError } from '../errors.ts'
import { applyVoiceRights } from '../livekit/service.ts'
import type { VoiceRights } from '../livekit/tokens.ts'
import { withPresence } from './membership.ts'

/**
 * Writing in a room (a message, a file, "typing"): managers and up when its chat is off; nobody
 * timed out, nobody whose account is on hold.
 */
export function checkCanWrite(db: Db, room: Room, role: ChannelRole, userId: string) {
  if (heldAt(db, userId) !== null) {
    throw new AppError(403, 'on_hold', 'Your account is on hold while a report is reviewed')
  }
  if (!room.chatEnabled && !atLeast(role, 'manager')) {
    throw new AppError(403, 'chat_disabled', 'Chat in this room is turned off')
  }
  // A meeting's chat is kept after its room closes, to read, not to add to.
  if (
    room.meetingId &&
    db.prepare('SELECT closed_at FROM rooms WHERE id = ?').pluck().get(room.id) != null
  ) {
    throw new AppError(403, 'meeting_over', 'This meeting is over')
  }
  if (getMember(db, room.channelId, userId)?.timedOutUntil) {
    throw new AppError(403, 'timed_out', 'You are timed out for now')
  }
}

/**
 * Inviting, for a member below Admin: only when the channel lets everyone invite, and not while
 * they are timed out or on hold (an invite brings people in, which is writing of a kind).
 */
export function checkCanInvite(db: Db, channel: Channel, userId: string) {
  if (channel.invitePolicy !== 'everyone') {
    throw new AppError(403, 'forbidden', 'Only channel admins and the owner can invite here')
  }
  if (heldAt(db, userId) !== null) {
    throw new AppError(403, 'on_hold', 'Your account is on hold while a report is reviewed')
  }
  if (getMember(db, channel.id, userId)?.timedOutUntil) {
    throw new AppError(403, 'timed_out', 'You are timed out for now')
  }
}

/** What a member may send in the channel's calls, from their mute, time-out and account hold. */
export const voiceRightsOf = (
  member: Pick<ChannelMember, 'voiceMuted' | 'timedOutUntil'>,
  onHold = false,
): VoiceRights => ({
  speak: member.timedOutUntil === null && !onHold,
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
  const rights = voiceRightsOf(member, heldAt(app.db, userId) !== null)
  applyVoiceRights(app.config, room.id, userId, rights).catch((error: unknown) =>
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
