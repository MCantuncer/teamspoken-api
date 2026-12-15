import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { atLeast, channelAccess, currentUser, requireUser } from '../auth/guards.ts'
import {
  addKnock,
  closeMeetingRoom,
  guestsOf,
  knockAnswerers,
  meetingCancelled,
  meetingChanged,
  openRoomOf,
  takeKnock,
} from '../calendar/meetingRooms.ts'
import {
  answerMeeting,
  createMeeting,
  declineReasons,
  deleteMeeting,
  getMeeting,
  listMeetings,
  MAX_MEETING_MS,
  MAX_RANGE_MS,
  type Meeting,
  updateMeeting,
} from '../calendar/meetings.ts'
import { endVoiceCalls } from '../channels/membership.ts'
import type { Channel, ChannelRole } from '../db/channels.ts'
import { getMember, memberIds } from '../db/channels.ts'
import { heldAt } from '../db/users.ts'
import { AppError, badRequest, forbidden, notFound, parse } from '../errors.ts'
import { purgeFiles } from '../files/purge.ts'

const channelParams = z.object({ id: z.string().min(1).max(64) })
const meetingParams = z.object({ id: z.string().min(1).max(64) })

const isoTime = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value))
const title = z.string().trim().min(1).max(120)
/** Up to 50 people besides the owner: a meeting, not a broadcast. */
const invited = z.array(z.string().min(1).max(64)).max(50)

const answerBody = z.object({
  answer: z.enum(['going', 'maybe', 'declined']),
  // Only with a decline; read by the meeting's owner alone.
  reason: z.string().trim().max(500).optional(),
})

const knockParams = z.object({ id: z.string().min(1).max(64), userId: z.string().min(1).max(64) })
const knockAnswerBody = z.object({ letIn: z.boolean() })

const rangeQuery = z.object({ from: isoTime, to: isoTime })

const createBody = z.object({
  title,
  startsAt: isoTime,
  endsAt: isoTime,
  invited: invited.default([]),
})

const patchBody = z
  .object({
    title: title.optional(),
    startsAt: isoTime.optional(),
    endsAt: isoTime.optional(),
    invited: invited.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to update',
  })

/** Calendar must be on in the channel; while it is off, its meetings are neither read nor made. */
function calendarAccess(request: FastifyRequest, channelId: string) {
  const access = channelAccess(request, channelId)
  if (!access.channel.calendarEnabled) {
    throw new AppError(403, 'calendar_off', 'Calendar is turned off in this channel')
  }
  return access
}

function meetingAccess(request: FastifyRequest, meetingId: string) {
  const meeting = getMeeting(request.server.db, meetingId)
  if (!meeting) throw notFound('Meeting')
  try {
    return { meeting, ...calendarAccess(request, meeting.channelId) }
  } catch (error) {
    // Outsiders learn nothing about the meeting, not even that it exists.
    if (error instanceof AppError && error.statusCode === 404) throw notFound('Meeting')
    throw error
  }
}

/** Its owner and the channel's admins and owner may change or cancel a meeting. */
function checkCanChange(meeting: Meeting, role: ChannelRole, userId: string) {
  if (meeting.ownerId !== userId && !atLeast(role, 'admin')) {
    throw forbidden('Only the meeting’s owner and channel admins can change it')
  }
}

/** Not while on hold or timed out: making a meeting puts something in front of everyone. */
function checkCanPlan(request: FastifyRequest, channel: Channel) {
  const { db } = request.server
  const user = currentUser(request)
  if (heldAt(db, user.id) !== null) {
    throw new AppError(403, 'on_hold', 'Your account is on hold while a report is reviewed')
  }
  if (getMember(db, channel.id, user.id)?.timedOutUntil) {
    throw new AppError(403, 'timed_out', 'You are timed out for now')
  }
}

function checkTimes(startsAt: number, endsAt: number) {
  if (endsAt <= startsAt) throw badRequest('bad_time', 'A meeting must end after it starts')
  if (endsAt - startsAt > MAX_MEETING_MS) {
    throw badRequest('too_long', 'A meeting can last up to 24 hours')
  }
}

function checkInvited(request: FastifyRequest, channelId: string, userIds: string[]) {
  const members = new Set(memberIds(request.server.db, channelId))
  if (userIds.some((userId) => !members.has(userId))) {
    throw badRequest('not_a_member', 'Only people in this channel can be invited')
  }
  return [...new Set(userIds)]
}

export async function meetingRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  app.get('/channels/:id/meetings', async (request) => {
    const { id } = parse(channelParams, request.params)
    const { channel } = calendarAccess(request, id)
    const { from, to } = parse(rangeQuery, request.query)
    if (to <= from || to - from > MAX_RANGE_MS) {
      throw badRequest('bad_range', 'Ask for up to six weeks at a time')
    }
    return { meetings: listMeetings(db, channel.id, from, to) }
  })

  app.post(
    '/channels/:id/meetings',
    { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { id } = parse(channelParams, request.params)
      const { channel } = calendarAccess(request, id)
      checkCanPlan(request, channel)
      const body = parse(createBody, request.body)
      checkTimes(body.startsAt, body.endsAt)
      const meeting = createMeeting(db, {
        channelId: channel.id,
        ownerId: currentUser(request).id,
        title: body.title,
        startsAt: body.startsAt,
        endsAt: body.endsAt,
        invited: checkInvited(request, channel.id, body.invited),
      })
      hub.toChannel(channel.id, { type: 'meeting.created', data: meeting })
      meetingChanged(app, meeting)
      return reply.code(201).send({ meeting })
    },
  )

  app.patch('/meetings/:id', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting: existing, channel, role } = meetingAccess(request, id)
    checkCanChange(existing, role, currentUser(request).id)
    checkCanPlan(request, channel)
    const patch = parse(patchBody, request.body)
    checkTimes(
      patch.startsAt ?? Date.parse(existing.startsAt),
      patch.endsAt ?? Date.parse(existing.endsAt),
    )
    const meeting = updateMeeting(db, existing.id, {
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.startsAt !== undefined && { startsAt: patch.startsAt }),
      ...(patch.endsAt !== undefined && { endsAt: patch.endsAt }),
      ...(patch.invited !== undefined && {
        invited: checkInvited(request, channel.id, patch.invited),
      }),
    })
    if (!meeting) throw notFound('Meeting')
    hub.toChannel(channel.id, { type: 'meeting.updated', data: meeting })
    meetingChanged(app, meeting)
    return { meeting }
  })

  /** An invited person answers: Going, Maybe or Declined, a decline with an optional reason. */
  app.put('/meetings/:id/answer', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting: existing, channel } = meetingAccess(request, id)
    const { answer, reason } = parse(answerBody, request.body)
    const userId = currentUser(request).id
    if (!answerMeeting(db, existing.id, userId, answer, reason || null)) {
      throw forbidden('Only invited people answer a meeting')
    }
    const meeting = getMeeting(db, existing.id)
    if (!meeting) throw notFound('Meeting')
    hub.toChannel(channel.id, { type: 'meeting.updated', data: meeting })
    return { meeting }
  })

  /** Why people declined: the meeting's owner alone reads it. */
  app.get('/meetings/:id/reasons', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting } = meetingAccess(request, id)
    if (meeting.ownerId !== currentUser(request).id) {
      throw forbidden('Only the meeting’s owner reads why people declined')
    }
    return { reasons: declineReasons(db, meeting.id) }
  })

  /**
   * Ask to join: someone in the channel but not invited knocks on the meeting room's door while it
   * is up. Its owner (and admins in its call) get Let in / Not now. A second knock within 30
   * seconds is taken quietly.
   */
  app.post(
    '/meetings/:id/knock',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { id } = parse(meetingParams, request.params)
      const { meeting, channel } = meetingAccess(request, id)
      const user = currentUser(request)
      checkCanPlan(request, channel)
      if (guestsOf(meeting).includes(user.id)) {
        throw new AppError(409, 'already_invited', 'You are invited to this meeting')
      }
      const roomId = openRoomOf(db, meeting.id)
      if (!roomId) throw new AppError(409, 'meeting_not_up', 'This meeting’s room is not open')
      if (addKnock(app, meeting.id, user.id)) {
        hub.toUsers(knockAnswerers(app, meeting, roomId), {
          type: 'meeting.knocked',
          data: { meetingId: meeting.id, channelId: channel.id, roomId, userId: user.id },
        })
      }
      return reply.code(204).send()
    },
  )

  /** Let in (they become invited, as Going) or Not now: the owner and channel admins answer. */
  app.put('/meetings/:id/knocks/:userId', async (request) => {
    const { id, userId } = parse(knockParams, request.params)
    const { meeting: existing, channel, role } = meetingAccess(request, id)
    const me = currentUser(request)
    checkCanChange(existing, role, me.id)
    const { letIn } = parse(knockAnswerBody, request.body)
    const roomId = openRoomOf(db, existing.id)
    if (!roomId || !takeKnock(app, existing.id, userId)) {
      throw new AppError(404, 'no_knock', 'Nobody is waiting to join')
    }
    let meeting = existing
    if (letIn && getMember(db, channel.id, userId)) {
      updateMeeting(db, existing.id, { invited: [...existing.invited, userId] })
      answerMeeting(db, existing.id, userId, 'going', null)
      meeting = getMeeting(db, existing.id) ?? existing
      hub.toChannel(channel.id, { type: 'meeting.updated', data: meeting })
      meetingChanged(app, meeting)
    }
    hub.toUsers([userId, ...knockAnswerers(app, meeting, roomId)], {
      type: 'meeting.knockAnswered',
      data: { meetingId: meeting.id, channelId: channel.id, roomId, userId, letIn, by: me.id },
    })
    return { meeting }
  })

  /**
   * "Is the meeting over?" Yes, from the last person in its call (or someone with nobody else
   * left in it): the room closes now instead of at the end time, and the meeting is marked ended.
   */
  app.post('/meetings/:id/end', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting } = meetingAccess(request, id)
    const me = currentUser(request)
    if (!guestsOf(meeting).includes(me.id)) throw forbidden('Only the meeting’s people end it')
    const roomId = openRoomOf(db, meeting.id)
    if (!roomId) throw new AppError(409, 'meeting_not_up', 'This meeting’s room is not open')
    if (app.voice.usersIn(roomId).some((userId) => userId !== me.id)) {
      throw new AppError(409, 'people_in_call', 'People are still in the meeting')
    }
    endVoiceCalls(app, [roomId])
    closeMeetingRoom(app, roomId)
    return { meeting: getMeeting(db, meeting.id) }
  })

  app.delete('/meetings/:id', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting, channel, role } = meetingAccess(request, id)
    checkCanChange(meeting, role, currentUser(request).id)
    const keys = meetingCancelled(app, meeting)
    deleteMeeting(db, meeting.id)
    purgeFiles(app, keys)
    hub.toChannel(channel.id, {
      type: 'meeting.deleted',
      data: { id: meeting.id, channelId: channel.id },
    })
    return { ok: true }
  })
}
