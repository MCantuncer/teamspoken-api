import type { FastifyInstance } from 'fastify'
import {
  addMember,
  type ChannelMember,
  type ChannelRole,
  countMembers,
  getMember,
  memberIds,
  removeMember,
} from '../db/channels.ts'
import type { Db } from '../db/database.ts'
import { listRooms } from '../db/rooms.ts'
import { closeVoiceRooms, disconnectFromVoice } from '../livekit/service.ts'
import type { MemberWithPresence } from '../realtime/events.ts'

/**
 * Adds the user to the channel. Whoever joins a channel with no members (the
 * bootstrap channel, through its one-time invite) becomes its owner.
 * Call inside the caller's transaction.
 */
export function addToChannel(db: Db, channelId: string, userId: string): ChannelRole {
  const role: ChannelRole = countMembers(db, channelId) === 0 ? 'owner' : 'member'
  addMember(db, channelId, userId, role)
  return role
}

export const withPresence = (app: FastifyInstance, member: ChannelMember): MemberWithPresence => ({
  ...member,
  online: app.hub.isOnline(member.id),
})

/** Tells the channel (the new member included) that someone joined. */
export function announceJoin(app: FastifyInstance, channelId: string, userId: string) {
  const member = getMember(app.db, channelId, userId)
  if (!member) return
  app.hub.toChannel(channelId, {
    type: 'member.joined',
    data: { channelId, member: withPresence(app, member) },
  })
}

/**
 * Removes a member (leave or kick): they stop getting the channel's events at
 * once, drop out of its voice calls, and everyone (them included) is told.
 */
export function removeFromChannel(
  app: FastifyInstance,
  channelId: string,
  userId: string,
  kicked: boolean,
  banned = false,
) {
  const { db, hub, voice } = app
  const recipients = memberIds(db, channelId)
  if (!removeMember(db, channelId, userId)) return

  const voiceRooms = listRooms(db, channelId)
    .filter((room) => voice.leave(room.id, userId))
    .map((room) => room.id)
  for (const roomId of voiceRooms) {
    hub.toChannel(channelId, { type: 'voice.left', data: { channelId, roomId, userId } })
  }
  hub.toUsers(recipients, { type: 'member.left', data: { channelId, userId, kicked, banned } })

  disconnectFromVoice(app.config, voiceRooms, userId)
    .then((failed) => {
      if (failed.length > 0) {
        app.log.warn({ userId, rooms: failed }, 'could not disconnect a removed member from voice')
      }
    })
    .catch((error: unknown) => app.log.warn({ err: error }, 'LiveKit disconnect failed'))
}

/** Clears voice presence of deleted rooms and ends their LiveKit calls (best effort). */
export function endVoiceCalls(app: FastifyInstance, roomIds: string[]) {
  const active = roomIds.filter((roomId) => app.voice.clear(roomId).length > 0)
  closeVoiceRooms(app.config, active)
    .then((failed) => {
      if (failed.length > 0) app.log.warn({ rooms: failed }, 'could not end LiveKit calls')
    })
    .catch((error: unknown) => app.log.warn({ err: error }, 'ending LiveKit calls failed'))
}
