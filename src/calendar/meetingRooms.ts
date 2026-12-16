import type { FastifyInstance } from 'fastify'
import { endVoiceCalls } from '../channels/membership.ts'
import { memberIds } from '../db/channels.ts'
import type { Db } from '../db/database.ts'
import { createRoom, getRoom, type Room } from '../db/rooms.ts'
import { AppError } from '../errors.ts'
import { fileKeysOf } from '../files/purge.ts'
import type { RoomWithVoice } from '../realtime/events.ts'
import { getMeeting, type Meeting } from './meetings.ts'
import { remindSoon } from './notify.ts'
import { topUpSeries } from './series.ts'

/** A meeting's room appears in the channel this long before the meeting starts. */
export const SHOW_BEFORE_MS = 30 * 60_000
/** Its call opens this long before the start, so people can settle in (and the 5-minute alert's Join works). */
export const OPENS_BEFORE_MS = 5 * 60_000
/** How often the clock is read: rooms appear and close within this of their time. */
const TICK_MS = 15_000

/** What the channel sees of the meeting behind a one-time room. */
export type RoomMeeting = {
  id: string
  title: string
  ownerId: string
  startsAt: string
  endsAt: string
  /** The owner first, then the invited people: who may enter. */
  guests: string[]
  /** What the invited answered (left out: not yet). Reasons stay with the owner. */
  answers: Meeting['answers']
}

export const guestsOf = (meeting: Meeting) => [meeting.ownerId, ...meeting.invited]

export function roomMeeting(db: Db, room: Room): RoomMeeting | null {
  const meeting = room.meetingId ? getMeeting(db, room.meetingId) : undefined
  if (!meeting) return null
  return {
    id: meeting.id,
    title: meeting.title,
    ownerId: meeting.ownerId,
    startsAt: meeting.startsAt,
    endsAt: meeting.endsAt,
    guests: guestsOf(meeting),
    answers: meeting.answers,
  }
}

/** A room as the app gets it: who is in its call, and its meeting when it is a one-time room. */
export function roomView(app: FastifyInstance, room: Room): RoomWithVoice {
  return { ...room, voice: app.voice.usersIn(room.id), meeting: roomMeeting(app.db, room) }
}

/**
 * A meeting room keeps out whoever is not its owner or invited: they see who is in it, never its
 * chat or call. Throws for them; a room that is no meeting's lets everyone through.
 */
export function checkMeetingGuest(db: Db, room: Room, userId: string) {
  if (!room.meetingId) return
  const meeting = getMeeting(db, room.meetingId)
  if (!meeting || !guestsOf(meeting).includes(userId)) {
    throw new AppError(403, 'meeting_locked', 'Only invited people can join this meeting')
  }
}

/** Who reads a room's chat as it happens: the channel, or a meeting's guests still in it. */
export function readersOf(db: Db, room: Room): string[] {
  const members = memberIds(db, room.channelId)
  if (!room.meetingId) return members
  const meeting = getMeeting(db, room.meetingId)
  if (!meeting) return []
  const guests = new Set(guestsOf(meeting))
  return members.filter((userId) => guests.has(userId))
}

/** A meeting room's call opens 5 minutes before the meeting's start, and not after it has closed. */
export function checkMeetingOpen(db: Db, room: Room, now = Date.now()) {
  if (!room.meetingId) return
  const meeting = getMeeting(db, room.meetingId)
  if (!meeting || isClosed(db, room.id)) {
    throw new AppError(403, 'meeting_over', 'This meeting is over')
  }
  const opensAt = Date.parse(meeting.startsAt) - OPENS_BEFORE_MS
  if (opensAt > now) {
    throw new AppError(403, 'meeting_not_open', 'The meeting’s call is not open yet', {
      opensAt: new Date(opensAt).toISOString(),
    })
  }
}

const isClosed = (db: Db, roomId: string) =>
  db
    .prepare<[string], { closed_at: number | null }>('SELECT closed_at FROM rooms WHERE id = ?')
    .get(roomId)?.closed_at != null

const roomOfMeeting = (db: Db, meetingId: string) =>
  db
    .prepare<[string], { id: string; closed_at: number | null }>(
      'SELECT id, closed_at FROM rooms WHERE meeting_id = ?',
    )
    .get(meetingId)

/** A room's name is the meeting's title, cut to what a room name may hold. */
const roomName = (title: string) =>
  [...title].length > 50 ? `${[...title].slice(0, 49).join('')}…` : title

/**
 * Brings meeting rooms in line with the clock: opens a room for each meeting starting within 30
 * minutes (in channels with Calendar on), and closes each room whose meeting has ended once nobody
 * is left in its call. Everything it acts on is in the database, so a restart loses nothing: the
 * first run after it catches up.
 */
export function syncMeetingRooms(app: FastifyInstance, now = Date.now()) {
  const { db, hub } = app
  const due = db
    .prepare<[number, number], { id: string }>(
      `SELECT m.id FROM meetings m JOIN channels c ON c.id = m.channel_id
       WHERE c.calendar_enabled = 1 AND m.starts_at <= ? AND m.ends_at > ?
         AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.meeting_id = m.id)
       ORDER BY m.starts_at`,
    )
    .all(now + SHOW_BEFORE_MS, now)
  for (const { id } of due) {
    const meeting = getMeeting(db, id)
    if (!meeting) continue
    const room = createRoom(db, meeting.channelId, roomName(meeting.title), {
      meetingId: meeting.id,
    })
    hub.toChannel(meeting.channelId, { type: 'room.created', data: roomView(app, room) })
  }

  const ended = db
    .prepare<[number], { id: string; channel_id: string }>(
      `SELECT r.id, r.channel_id FROM rooms r JOIN meetings m ON m.id = r.meeting_id
       WHERE r.closed_at IS NULL AND m.ends_at <= ?`,
    )
    .all(now)
  for (const room of ended) {
    // People still talking keep the room open past the end time, until the last one leaves.
    if (app.voice.usersIn(room.id).length) continue
    closeMeetingRoom(app, room.id, now)
  }
}

/**
 * Closes a meeting's room: it leaves the channel's list (its chat stays, for the meeting), and the
 * meeting is marked ended. Its call must already be empty, or be ended by the caller.
 */
export function closeMeetingRoom(app: FastifyInstance, roomId: string, now = Date.now()) {
  const { db, hub } = app
  const room = getRoom(db, roomId)
  if (!room?.meetingId || isClosed(db, roomId)) return
  const meetingId = room.meetingId
  db.transaction(() => {
    db.prepare('UPDATE rooms SET closed_at = ? WHERE id = ?').run(now, roomId)
    db.prepare('UPDATE meetings SET ended_at = ? WHERE id = ?').run(now, meetingId)
    db.prepare(
      'UPDATE meeting_attendance SET left_at = ? WHERE meeting_id = ? AND left_at IS NULL',
    ).run(now, meetingId)
  })()
  hub.toChannel(room.channelId, {
    type: 'room.deleted',
    data: { id: roomId, channelId: room.channelId },
  })
  const meeting = getMeeting(db, meetingId)
  if (meeting) hub.toChannel(room.channelId, { type: 'meeting.updated', data: meeting })
}

/** Runs the clock: now, then every few seconds, until the app closes. */
export function startMeetingRooms(app: FastifyInstance): () => void {
  const run = () => {
    try {
      // Repeating meetings are made about three months ahead; the days passing make the next.
      for (const meeting of topUpSeries(app.db)) {
        app.hub.toChannel(meeting.channelId, { type: 'meeting.created', data: meeting })
      }
      syncMeetingRooms(app)
      remindSoon(app)
    } catch (error) {
      app.log.error({ err: error }, 'meeting rooms could not be synced')
    }
  }
  run()
  const timer = setInterval(run, TICK_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/**
 * A meeting changed: its room follows. Its title renames the room and new guests are told; a new
 * time far enough ahead takes an empty room away again, until its 30 minutes come.
 */
export function meetingChanged(app: FastifyInstance, meeting: Meeting, now = Date.now()) {
  const { db, hub } = app
  const existing = roomOfMeeting(db, meeting.id)
  if (existing && existing.closed_at === null) {
    const tooEarly = Date.parse(meeting.startsAt) > now + SHOW_BEFORE_MS
    if (tooEarly && !app.voice.usersIn(existing.id).length) {
      db.prepare('DELETE FROM rooms WHERE id = ?').run(existing.id)
      hub.toChannel(meeting.channelId, {
        type: 'room.deleted',
        data: { id: existing.id, channelId: meeting.channelId },
      })
    } else {
      db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(roomName(meeting.title), existing.id)
      const room = getRoom(db, existing.id)
      if (room)
        hub.toChannel(meeting.channelId, { type: 'room.updated', data: roomView(app, room) })
    }
  }
  syncMeetingRooms(app, now)
}

/**
 * Before a meeting is deleted: its call ends, and the channel loses its room. Returns the keys of
 * the room's files, for the caller to purge once the rows are gone.
 */
export function meetingCancelled(app: FastifyInstance, meeting: Meeting): string[] {
  const room = roomOfMeeting(app.db, meeting.id)
  if (!room) return []
  const keys = fileKeysOf(app, [room.id])
  endVoiceCalls(app, [room.id])
  if (room.closed_at === null) {
    app.hub.toChannel(meeting.channelId, {
      type: 'room.deleted',
      data: { id: room.id, channelId: meeting.channelId },
    })
  }
  return keys
}

/** How long a knock waits for an answer before the same person may knock again. */
export const KNOCK_AGAIN_MS = 30_000

/** Knocks waiting for an answer, by app (tests run several): `meetingId:userId` to when. */
const knocksOf = new WeakMap<FastifyInstance, Map<string, number>>()
const knocks = (app: FastifyInstance) => {
  let map = knocksOf.get(app)
  if (!map) {
    map = new Map()
    knocksOf.set(app, map)
  }
  return map
}

/** The meeting's room while it is up and not closed: where a knock goes. */
export function openRoomOf(db: Db, meetingId: string) {
  const room = roomOfMeeting(db, meetingId)
  return room && room.closed_at === null ? room.id : undefined
}

/**
 * Who hears a knock and may answer it: the meeting's owner, and the channel's admins and owner who
 * are in its call right now (someone has to be able to let people in when the owner is away).
 */
export function knockAnswerers(app: FastifyInstance, meeting: Meeting, roomId: string) {
  const inCall = new Set(app.voice.usersIn(roomId))
  const admins = app.db
    .prepare<[string], { user_id: string }>(
      "SELECT user_id FROM channel_members WHERE channel_id = ? AND role IN ('owner', 'admin')",
    )
    .all(meeting.channelId)
    .map((row) => row.user_id)
    .filter((userId) => inCall.has(userId))
  return [...new Set([meeting.ownerId, ...admins])]
}

/** Records a knock. False: the same person knocked moments ago and is still waiting. */
export function addKnock(
  app: FastifyInstance,
  meetingId: string,
  userId: string,
  now = Date.now(),
) {
  const map = knocks(app)
  const key = `${meetingId}:${userId}`
  const at = map.get(key)
  if (at !== undefined && now - at < KNOCK_AGAIN_MS) return false
  map.set(key, now)
  return true
}

/** Takes a knock off the door. False: there was none waiting. */
export function takeKnock(app: FastifyInstance, meetingId: string, userId: string) {
  return knocks(app).delete(`${meetingId}:${userId}`)
}
