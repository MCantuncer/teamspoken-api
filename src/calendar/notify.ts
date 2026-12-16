import type { FastifyInstance } from 'fastify'
import { deliver, type InboxData, type InboxKind } from '../inbox/inbox.ts'
import { getMeeting, type Meeting } from './meetings.ts'

/** What an Inbox item about a meeting shows, kept with it so it reads after the meeting is gone. */
const about = (meeting: Meeting, more: InboxData = {}): InboxData => ({
  title: meeting.title,
  startsAt: meeting.startsAt,
  endsAt: meeting.endsAt,
  ...(meeting.repeat && { every: meeting.repeat.every }),
  ...more,
})

function tell(
  app: FastifyInstance,
  kind: InboxKind,
  meeting: Meeting,
  userIds: Iterable<string>,
  actorId: string | null,
  more?: InboxData,
) {
  deliver(app, userIds, {
    channelId: meeting.channelId,
    kind,
    meetingId: meeting.id,
    actorId,
    data: about(meeting, more),
  })
}

/** People were invited (a whole series: once, on its first meeting). */
export function notifyInvited(
  app: FastifyInstance,
  meeting: Meeting,
  userIds: string[],
  actorId: string,
) {
  tell(app, 'meeting.invited', meeting, userIds, actorId)
}

/**
 * A meeting got a new time: its people who were already invited are told, from when to when. Its
 * 5-minute reminder goes again at the new time.
 */
export function notifyMoved(
  app: FastifyInstance,
  before: Meeting,
  actorId: string,
  newlyInvited: string[] = [],
) {
  app.db.prepare('UPDATE meetings SET reminded_at = NULL WHERE id = ?').run(before.id)
  const meeting = getMeeting(app.db, before.id)
  if (!meeting) return
  const told = [meeting.ownerId, ...meeting.invited].filter((id) => !newlyInvited.includes(id))
  tell(app, 'meeting.moved', meeting, told, actorId, { was: before.startsAt })
}

/** A meeting (or a series from it on) was cancelled before it was over. */
export function notifyCancelled(
  app: FastifyInstance,
  meeting: Meeting,
  actorId: string,
  count: number,
  now = Date.now(),
) {
  if (Date.parse(meeting.endsAt) <= now || meeting.endedAt) return
  tell(
    app,
    'meeting.cancelled',
    meeting,
    [meeting.ownerId, ...meeting.invited],
    actorId,
    count > 1 ? { count } : {},
  )
}

/** Someone declined: the meeting's owner is told, with the reason only they read. */
export function notifyDeclined(
  app: FastifyInstance,
  meeting: Meeting,
  userId: string,
  reason: string | null,
) {
  tell(app, 'meeting.declined', meeting, [meeting.ownerId], userId, reason ? { reason } : {})
}

/** How long before its start a meeting's reminder goes, the time its room's call opens. */
export const REMIND_BEFORE_MS = 5 * 60_000
/** A reminder this late is not sent: the meeting has started. */
const REMIND_LATE_MS = 60_000

/**
 * "Starts in 5 minutes", once per meeting, to its people who have not declined. Part of the
 * clock's tick, so a restart catches up (within a minute of the start).
 */
export function remindSoon(app: FastifyInstance, now = Date.now()) {
  const { db } = app
  const due = db
    .prepare<[number, number], { id: string }>(
      `SELECT m.id FROM meetings m JOIN channels c ON c.id = m.channel_id
       WHERE c.calendar_enabled = 1 AND m.reminded_at IS NULL AND m.ended_at IS NULL
         AND m.starts_at <= ? AND m.starts_at > ?`,
    )
    .all(now + REMIND_BEFORE_MS, now - REMIND_LATE_MS)
  for (const { id } of due) {
    db.prepare('UPDATE meetings SET reminded_at = ? WHERE id = ?').run(now, id)
    const meeting = getMeeting(db, id)
    if (!meeting) continue
    const people = [meeting.ownerId, ...meeting.invited].filter(
      (userId) => meeting.answers[userId] !== 'declined',
    )
    const roomId = meeting.room && !meeting.room.closed ? meeting.room.id : undefined
    tell(app, 'meeting.soon', meeting, people, null, roomId ? { roomId } : {})
  }
}
