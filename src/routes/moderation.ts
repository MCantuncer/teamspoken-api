import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, outranks, requireUser } from '../auth/guards.ts'
import { checkMeetingGuest, checkMeetingOpen } from '../calendar/meetingRooms.ts'
import { removeFromChannel } from '../channels/membership.ts'
import {
  announceMember,
  scheduleTimeOutEnd,
  syncVoiceRights,
  voiceRoomOf,
} from '../channels/moderation.ts'
import { banFromChannel, listChannelBans, unbanFromChannel } from '../db/bans.ts'
import { getMember, setTimedOutUntil, setVoiceMuted } from '../db/channels.ts'
import { getRoom } from '../db/rooms.ts'
import { badRequest, conflict, forbidden, notFound, parse } from '../errors.ts'
import { muteScreenShare } from '../livekit/service.ts'

const memberParams = z.object({
  id: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
})

const muteBody = z.object({ muted: z.boolean() })
const timeOutBody = z.object({
  /** 10 minutes, an hour or a day; null ends a time-out early. */
  minutes: z.union([z.literal(10), z.literal(60), z.literal(1440)]).nullable(),
})
const moveBody = z.object({ roomId: z.string().min(1).max(64) })
const channelParams = z.object({ id: z.string().min(1).max(64) })

/**
 * Keeping a conversation civil. Managers, admins and the owner moderate the people ranked below
 * them: close their mic in the channel's calls, time them out (read and listen only), stop their
 * screen share, move them to another room's call. Kicking and deleting messages live with the
 * members and messages routes.
 */
export async function moderationRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  /** The channel, the moderator and the member they act on, who must rank below them. */
  function target(request: FastifyRequest, least: 'manager' | 'admin' = 'manager') {
    const me = currentUser(request)
    const params = parse(memberParams, request.params)
    const { channel, role } = channelAccess(request, params.id, least)
    if (params.userId === me.id)
      throw badRequest('invalid_target', 'You cannot do this to yourself')
    const member = getMember(db, channel.id, params.userId)
    if (!member) throw notFound('Member')
    if (!outranks(role, member.role)) throw forbidden('You cannot moderate this member')
    return { me, channel, member }
  }

  app.post('/channels/:id/members/:userId/mute', async (request) => {
    const { me, channel, member } = target(request)
    const { muted } = parse(muteBody, request.body)
    setVoiceMuted(db, channel.id, member.id, muted)
    syncVoiceRights(app, channel.id, member.id)
    app.log.info({ channelId: channel.id, by: me.id, userId: member.id, muted }, 'member muted')
    return { member: announceMember(app, channel.id, member.id) }
  })

  app.post('/channels/:id/members/:userId/time-out', async (request) => {
    const { me, channel, member } = target(request)
    const { minutes } = parse(timeOutBody, request.body)
    const until = minutes === null ? null : Date.now() + minutes * 60_000
    setTimedOutUntil(db, channel.id, member.id, until)
    scheduleTimeOutEnd(app, channel.id, member.id, until)
    syncVoiceRights(app, channel.id, member.id)
    app.log.info(
      { channelId: channel.id, by: me.id, userId: member.id, minutes },
      'member timed out',
    )
    return { member: announceMember(app, channel.id, member.id) }
  })

  app.post('/channels/:id/members/:userId/stop-share', async (request) => {
    const { me, channel, member } = target(request)
    const room = voiceRoomOf(app, channel.id, member.id)
    if (!room) throw conflict('not_in_call', 'They are not in a call')
    hub.toUsers([member.id], {
      type: 'share.stopped',
      data: { channelId: channel.id, roomId: room.id, by: me.id },
    })
    // Their app ends the share; this makes sure nobody keeps seeing it if it does not.
    muteScreenShare(app.config, room.id, member.id).catch((error: unknown) =>
      app.log.warn({ err: error, userId: member.id }, 'could not stop a screen share'),
    )
    app.log.info({ channelId: channel.id, by: me.id, userId: member.id }, 'screen share stopped')
    return { ok: true }
  })

  app.post('/channels/:id/members/:userId/move', async (request) => {
    const { me, channel, member } = target(request)
    const { roomId } = parse(moveBody, request.body)
    const from = voiceRoomOf(app, channel.id, member.id)
    if (!from) throw conflict('not_in_call', 'They are not in a call')
    const to = getRoom(db, roomId)
    if (!to || to.channelId !== channel.id) throw notFound('Room')
    if (!to.voiceEnabled) throw badRequest('voice_disabled', 'That room is chat only')
    checkMeetingGuest(db, to, member.id)
    checkMeetingOpen(db, to)
    if (to.id === from.id) return { ok: true }
    hub.toUsers([member.id], {
      type: 'voice.moved',
      data: { channelId: channel.id, roomId: to.id, by: me.id },
    })
    app.log.info(
      { channelId: channel.id, by: me.id, userId: member.id, from: from.id, to: to.id },
      'member moved',
    )
    return { ok: true }
  })

  /** Removes the member and keeps them out: no invite lets them back in until the ban is lifted. */
  app.post('/channels/:id/members/:userId/ban', async (request) => {
    const { me, channel, member } = target(request, 'admin')
    banFromChannel(db, channel.id, member.id, me.id)
    scheduleTimeOutEnd(app, channel.id, member.id, null)
    removeFromChannel(app, channel.id, member.id, true, true)
    app.log.info({ channelId: channel.id, by: me.id, userId: member.id }, 'member banned')
    return { ok: true }
  })

  /** The people banned from the channel, newest first; for admins and the owner. */
  app.get('/channels/:id/bans', async (request) => {
    const { channel } = channelAccess(request, parse(channelParams, request.params).id, 'admin')
    return { bans: listChannelBans(db, channel.id) }
  })

  /** Lifts a ban: they can join again with an invite. */
  app.delete('/channels/:id/bans/:userId', async (request) => {
    const me = currentUser(request)
    const params = parse(memberParams, request.params)
    const { channel } = channelAccess(request, params.id, 'admin')
    if (!unbanFromChannel(db, channel.id, params.userId)) throw notFound('Ban')
    app.log.info({ channelId: channel.id, by: me.id, userId: params.userId }, 'ban lifted')
    return { ok: true }
  })
}
