import type { FastifyReply, FastifyRequest } from 'fastify'
import { checkMeetingGuest } from '../calendar/meetingRooms.ts'
import { type Channel, type ChannelRole, getChannel, getRole } from '../db/channels.ts'
import { getRoom, type Room } from '../db/rooms.ts'
import { findSessionUserId } from '../db/sessions.ts'
import { getUser, isSiteAdmin } from '../db/users.ts'
import { forbidden, notFound, unauthorized } from '../errors.ts'
import { hashToken, SESSION_COOKIE } from './session.ts'

/** preHandler: resolves the session cookie to a user or fails with 401. */
export async function requireUser(request: FastifyRequest, _reply: FastifyReply) {
  const token = request.cookies[SESSION_COOKIE]
  if (!token) throw unauthorized()
  const hash = hashToken(token)
  const userId = findSessionUserId(request.server.db, hash)
  const user = userId ? getUser(request.server.db, userId) : undefined
  if (!user) throw unauthorized()
  request.user = user
  request.sessionHash = hash
}

/** preHandler, after requireUser: only site admins pass; anyone else gets 404, as if nothing were there. */
export async function requireSiteAdmin(request: FastifyRequest, _reply: FastifyReply) {
  const user = currentUser(request)
  if (!isSiteAdmin(request.server.db, user.id)) throw notFound('Page')
}

/** For handlers behind requireUser: returns the signed-in user. */
export function currentUser(request: FastifyRequest) {
  if (!request.user) throw unauthorized()
  return request.user
}

const RANK: Record<ChannelRole, number> = { member: 0, manager: 1, admin: 2, owner: 3 }

/** True if `role` is at least `min` (owner > admin > manager > member). */
export const atLeast = (role: ChannelRole, min: ChannelRole) => RANK[role] >= RANK[min]

/** True if `role` ranks strictly above `other`: only then may it moderate or change them. */
export const outranks = (role: ChannelRole, other: ChannelRole) => RANK[role] > RANK[other]

const ROLE_REQUIRED: Record<ChannelRole, string> = {
  member: 'You are not a member of this channel',
  manager: 'Only channel managers, admins and the owner can do this',
  admin: 'Only channel admins and the owner can do this',
  owner: 'Only the channel owner can do this',
}

function checkRole(role: ChannelRole, min: ChannelRole) {
  if (!atLeast(role, min)) throw forbidden(ROLE_REQUIRED[min])
}

/**
 * Resolves a channel for the signed-in user. Non-members get 404, as if the
 * channel did not exist; members without `min` role get 403.
 */
export function channelAccess(
  request: FastifyRequest,
  channelId: string,
  min: ChannelRole = 'member',
): { channel: Channel; role: ChannelRole } {
  const user = currentUser(request)
  const { db } = request.server
  const role = getRole(db, channelId, user.id)
  const channel = role && getChannel(db, channelId)
  if (!role || !channel) throw notFound('Channel')
  checkRole(role, min)
  return { channel, role }
}

/** Like channelAccess, for a room: the user must be a member of the room's channel. */
export function roomAccess(
  request: FastifyRequest,
  roomId: string,
  min: ChannelRole = 'member',
): { room: Room; role: ChannelRole } {
  const user = currentUser(request)
  const { db } = request.server
  const room = getRoom(db, roomId)
  const role = room && getRole(db, room.channelId, user.id)
  if (!room || !role) throw notFound('Room')
  checkRole(role, min)
  checkMeetingGuest(db, room, user.id)
  return { room, role }
}
