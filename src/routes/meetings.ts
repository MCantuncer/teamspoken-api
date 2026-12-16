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
  listMyMeetings,
  MAX_MEETING_MS,
  MAX_RANGE_MS,
  type Meeting,
  updateMeeting,
} from '../calendar/meetings.ts'
import { notifyCancelled, notifyDeclined, notifyInvited, notifyMoved } from '../calendar/notify.ts'
import { EVERY, isTimeZone } from '../calendar/repeat.ts'
import {
  chainMeetingIds,
  createSeries,
  endChain,
  getSeries,
  lastPart,
  makeSeriesMeetings,
  setMeetingSeries,
} from '../calendar/series.ts'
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

/** How a meeting repeats, read on the wall clock of the asker's time zone. */
const repeatBody = z.object({
  every: z.enum(EVERY),
  until: isoTime.optional(),
  timeZone: z.string().min(1).max(64),
})

const createBody = z.object({
  title,
  startsAt: isoTime,
  endsAt: isoTime,
  invited: invited.default([]),
  repeat: repeatBody.optional(),
})

/** Which meetings of a series a change or a cancel is for: this one, or this and the later ones. */
const scope = z.enum(['one', 'following']).default('one')

const patchBody = z
  .object({
    title: title.optional(),
    startsAt: isoTime.optional(),
    endsAt: isoTime.optional(),
    invited: invited.optional(),
    // null: stop repeating from this meeting on.
    repeat: repeatBody.nullable().optional(),
    scope,
  })
  .refine(({ scope: _, ...body }) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to update',
  })

const deleteQuery = z.object({ scope })

function checkRepeat(repeat: z.infer<typeof repeatBody>, startsAt: number) {
  if (!isTimeZone(repeat.timeZone)) throw badRequest('bad_time_zone', 'Unknown time zone')
  if (repeat.until !== undefined && repeat.until < startsAt) {
    throw badRequest('bad_until', 'A repeat must end after its first meeting')
  }
}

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

  /** Your day: my meetings across my channels with Calendar on, up to six weeks at a time. */
  app.get('/me/meetings', async (request) => {
    const { from, to } = parse(rangeQuery, request.query)
    if (to <= from || to - from > MAX_RANGE_MS) {
      throw badRequest('bad_range', 'Ask for up to six weeks at a time')
    }
    return { meetings: listMyMeetings(db, currentUser(request).id, from, to) }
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
      if (body.repeat) checkRepeat(body.repeat, body.startsAt)
      const series =
        body.repeat &&
        createSeries(db, {
          channelId: channel.id,
          every: body.repeat.every,
          anchorAt: body.startsAt,
          durationMs: body.endsAt - body.startsAt,
          timeZone: body.repeat.timeZone,
          untilAt: body.repeat.until ?? null,
        })
      const first = createMeeting(db, {
        channelId: channel.id,
        ownerId: currentUser(request).id,
        title: body.title,
        startsAt: body.startsAt,
        endsAt: body.endsAt,
        invited: checkInvited(request, channel.id, body.invited),
        seriesId: series ? series.id : null,
      })
      const made = series ? makeSeriesMeetings(db, series.id) : []
      for (const meeting of [first, ...made]) {
        hub.toChannel(channel.id, { type: 'meeting.created', data: meeting })
      }
      meetingChanged(app, first)
      const meeting = getMeeting(db, first.id) ?? first
      // A series invites once, with its first meeting.
      notifyInvited(app, meeting, meeting.invited, meeting.ownerId)
      return reply.code(201).send({ meeting })
    },
  )

  app.patch('/meetings/:id', async (request) => {
    const { id } = parse(meetingParams, request.params)
    const { meeting: existing, channel, role } = meetingAccess(request, id)
    checkCanChange(existing, role, currentUser(request).id)
    checkCanPlan(request, channel)
    const patch = parse(patchBody, request.body)
    const startsAt = patch.startsAt ?? Date.parse(existing.startsAt)
    const endsAt = patch.endsAt ?? Date.parse(existing.endsAt)
    checkTimes(startsAt, endsAt)
    if (patch.repeat) checkRepeat(patch.repeat, startsAt)
    const invitedNow =
      patch.invited === undefined ? undefined : checkInvited(request, channel.id, patch.invited)
    const fields = {
      ...(patch.title !== undefined && { title: patch.title }),
      ...(invitedNow !== undefined && { invited: invitedNow }),
    }
    const series = existing.repeat ? getSeries(db, existing.repeat.seriesId) : undefined
    const timeMoved =
      startsAt !== Date.parse(existing.startsAt) || endsAt !== Date.parse(existing.endsAt)
    // A new repeat (or none) always reaches the later meetings: they are made again from here.
    const following = !!series && (patch.scope === 'following' || patch.repeat !== undefined)
    const gone: Meeting[] = []
    const changed: Meeting[] = []
    const made: Meeting[] = []

    if (following && series) {
      const later = chainMeetingIds(db, series.rootId, Date.parse(existing.startsAt)).filter(
        (each) => each !== existing.id,
      )
      // The rule and end as last set, from the chain's latest part.
      const last = lastPart(db, series.rootId) ?? series
      const rule = patch.repeat === undefined ? last : patch.repeat
      const remake = timeMoved || patch.repeat !== undefined
      // The series so far ends before this meeting; this one and the later ones go on in a new one.
      // Its made-ahead edge stays with the later meetings, which move to the new part.
      const madeUntil = Math.max(
        series.madeUntil,
        ...later.map((laterId) => Date.parse(getMeeting(db, laterId)?.startsAt ?? '') || 0),
      )
      endChain(db, series.rootId, Date.parse(existing.startsAt) - 1)
      if (remake) {
        for (const laterId of later) {
          const meeting = getMeeting(db, laterId)
          if (!meeting) continue
          purgeFiles(app, meetingCancelled(app, meeting))
          deleteMeeting(db, laterId)
          gone.push(meeting)
        }
      }
      const next =
        rule &&
        createSeries(db, {
          channelId: channel.id,
          every: rule.every,
          anchorAt: startsAt,
          durationMs: endsAt - startsAt,
          timeZone: rule.timeZone,
          rootId: series.rootId,
          untilAt:
            patch.repeat === undefined
              ? last.untilAt
              : patch.repeat === null
                ? null
                : (patch.repeat.until ?? null),
        })
      setMeetingSeries(db, existing.id, next ? next.id : null)
      if (next && !remake) {
        db.prepare('UPDATE meeting_series SET made_until = ? WHERE id = ?').run(madeUntil, next.id)
        for (const laterId of later) {
          setMeetingSeries(db, laterId, next.id)
          const meeting = updateMeeting(db, laterId, fields)
          if (meeting) changed.push(meeting)
        }
      }
      const meeting = updateMeeting(db, existing.id, { ...fields, startsAt, endsAt })
      if (meeting) changed.unshift(meeting)
      if (next && remake) made.push(...makeSeriesMeetings(db, next.id))
    } else {
      if (!series && patch.repeat) {
        // Starts repeating: this meeting is the first of a new series.
        const next = createSeries(db, {
          channelId: channel.id,
          every: patch.repeat.every,
          anchorAt: startsAt,
          durationMs: endsAt - startsAt,
          timeZone: patch.repeat.timeZone,
          untilAt: patch.repeat.until ?? null,
        })
        setMeetingSeries(db, existing.id, next.id)
        const meeting = updateMeeting(db, existing.id, { ...fields, startsAt, endsAt })
        if (meeting) changed.push(meeting)
        made.push(...makeSeriesMeetings(db, next.id))
      } else {
        const meeting = updateMeeting(db, existing.id, { ...fields, startsAt, endsAt })
        if (meeting) changed.push(meeting)
      }
    }

    for (const meeting of gone) {
      hub.toChannel(channel.id, {
        type: 'meeting.deleted',
        data: { id: meeting.id, channelId: channel.id },
      })
    }
    for (const meeting of changed) {
      const fresh = getMeeting(db, meeting.id) ?? meeting
      hub.toChannel(channel.id, { type: 'meeting.updated', data: fresh })
      meetingChanged(app, fresh)
    }
    for (const meeting of made)
      hub.toChannel(channel.id, { type: 'meeting.created', data: meeting })
    const meeting = getMeeting(db, existing.id)
    if (!meeting) throw notFound('Meeting')
    // The Inbox hears of it once, from the meeting that was changed, even for a series.
    const me = currentUser(request).id
    const newlyInvited = meeting.invited.filter((userId) => !existing.invited.includes(userId))
    if (newlyInvited.length) notifyInvited(app, meeting, newlyInvited, me)
    if (timeMoved) notifyMoved(app, existing, me, newlyInvited)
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
    if (answer === 'declined' && existing.answers[userId] !== 'declined') {
      notifyDeclined(app, meeting, userId, reason || null)
    }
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
    const { scope: which } = parse(deleteQuery, request.query)
    const series = meeting.repeat ? getSeries(db, meeting.repeat.seriesId) : undefined
    const ids =
      which === 'following' && series
        ? chainMeetingIds(db, series.rootId, Date.parse(meeting.startsAt))
        : [meeting.id]
    if (which === 'following' && series)
      endChain(db, series.rootId, Date.parse(meeting.startsAt) - 1)
    for (const each of ids) {
      const found = each === meeting.id ? meeting : getMeeting(db, each)
      if (!found) continue
      const keys = meetingCancelled(app, found)
      deleteMeeting(db, found.id)
      purgeFiles(app, keys)
      hub.toChannel(channel.id, {
        type: 'meeting.deleted',
        data: { id: found.id, channelId: channel.id },
      })
    }
    notifyCancelled(app, meeting, currentUser(request).id, ids.length)
    return { ok: true, cancelled: ids.length }
  })
}
