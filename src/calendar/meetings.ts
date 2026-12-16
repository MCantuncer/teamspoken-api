import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'
import type { Every } from './repeat.ts'

export type Answer = 'going' | 'maybe' | 'declined'

/**
 * A meeting as members see it. `invited` holds the invited people still in the channel, and
 * `answers` what each of them answered (left out: not yet). A decline's reason is never in it.
 */
export type Meeting = {
  id: string
  channelId: string
  ownerId: string
  title: string
  startsAt: string
  endsAt: string
  invited: string[]
  answers: Record<string, Answer>
  /** Its one-time room once it has had one: where its chat and files stay. */
  room: { id: string; closed: boolean } | null
  /** Who joined its call (first join first). */
  came: string[]
  /** The first join of its call, and when its room closed: how long it really ran. */
  startedAt: string | null
  endedAt: string | null
  /** The series it repeats in: how often, and up to when (null: no end). */
  repeat: { seriesId: string; every: Every; until: string | null } | null
  createdAt: string
  updatedAt: string
}

type MeetingRow = {
  id: string
  channel_id: string
  owner_id: string
  title: string
  starts_at: number
  ends_at: number
  ended_at: number | null
  series_id: string | null
  created_at: number
  updated_at: number
}

/** The longest a meeting may run: a whole day. */
export const MAX_MEETING_MS = 24 * 60 * 60 * 1000

/** The widest window one read may ask for: six weeks, enough for a month view with its edges. */
export const MAX_RANGE_MS = 42 * 24 * 60 * 60 * 1000

type Guests = {
  invited: string[]
  answers: Record<string, Answer>
  room: Meeting['room']
  came: string[]
  startedAt: number | null
  repeat: Meeting['repeat']
}

const noGuests = (): Guests => ({
  invited: [],
  answers: {},
  room: null,
  came: [],
  startedAt: null,
  repeat: null,
})

function invitedOf(db: Db, meetingIds: string[]): Map<string, Guests> {
  const out = new Map<string, Guests>(meetingIds.map((id) => [id, noGuests()]))
  if (!meetingIds.length) return out
  const marks = meetingIds.map(() => '?').join(', ')
  for (const row of db
    .prepare<string[], { meeting_id: string; id: string; closed_at: number | null }>(
      `SELECT meeting_id, id, closed_at FROM rooms WHERE meeting_id IN (${marks})`,
    )
    .all(...meetingIds)) {
    const guests = out.get(row.meeting_id)
    if (guests) guests.room = { id: row.id, closed: row.closed_at !== null }
  }
  for (const row of db
    .prepare<
      string[],
      { meeting_id: string; series_id: string; every: Every; until_at: number | null }
    >(
      `SELECT m.id AS meeting_id, s.id AS series_id, s.every, s.until_at FROM meetings m
       JOIN meeting_series s ON s.id = m.series_id WHERE m.id IN (${marks})`,
    )
    .all(...meetingIds)) {
    const guests = out.get(row.meeting_id)
    if (guests)
      guests.repeat = {
        seriesId: row.series_id,
        every: row.every,
        until: row.until_at === null ? null : toIso(row.until_at),
      }
  }
  for (const row of db
    .prepare<string[], { meeting_id: string; user_id: string; joined_at: number }>(
      `SELECT meeting_id, user_id, joined_at FROM meeting_attendance
       WHERE meeting_id IN (${marks}) ORDER BY joined_at, user_id`,
    )
    .all(...meetingIds)) {
    const guests = out.get(row.meeting_id)
    if (!guests) continue
    guests.came.push(row.user_id)
    guests.startedAt ??= row.joined_at
  }
  const rows = db
    .prepare<string[], { meeting_id: string; user_id: string; answer: Answer | null }>(
      `SELECT i.meeting_id, i.user_id, i.answer FROM meeting_invites i
       JOIN meetings m ON m.id = i.meeting_id
       JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = i.user_id
       WHERE i.meeting_id IN (${meetingIds.map(() => '?').join(', ')})
       ORDER BY i.invited_at, i.user_id`,
    )
    .all(...meetingIds)
  for (const row of rows) {
    const guests = out.get(row.meeting_id)
    if (!guests) continue
    guests.invited.push(row.user_id)
    if (row.answer) guests.answers[row.user_id] = row.answer
  }
  return out
}

const toMeeting = (
  row: MeetingRow,
  { invited, answers, room, came, startedAt, repeat }: Guests,
): Meeting => ({
  id: row.id,
  channelId: row.channel_id,
  ownerId: row.owner_id,
  title: row.title,
  startsAt: toIso(row.starts_at),
  endsAt: toIso(row.ends_at),
  invited,
  answers,
  room,
  came,
  startedAt: startedAt === null ? null : toIso(startedAt),
  endedAt: row.ended_at === null ? null : toIso(row.ended_at),
  repeat,
  createdAt: toIso(row.created_at),
  updatedAt: toIso(row.updated_at),
})

function withInvited(db: Db, rows: MeetingRow[]): Meeting[] {
  const invited = invitedOf(
    db,
    rows.map((row) => row.id),
  )
  return rows.map((row) => toMeeting(row, invited.get(row.id) ?? noGuests()))
}

export function getMeeting(db: Db, id: string): Meeting | undefined {
  const row = db.prepare<[string], MeetingRow>('SELECT * FROM meetings WHERE id = ?').get(id)
  return row && withInvited(db, [row])[0]
}

/** The channel's meetings that overlap [from, to), earliest first. */
export function listMeetings(db: Db, channelId: string, from: number, to: number): Meeting[] {
  const rows = db
    .prepare<[string, number, number], MeetingRow>(
      `SELECT * FROM meetings WHERE channel_id = ? AND starts_at < ? AND ends_at > ?
       ORDER BY starts_at, id`,
    )
    .all(channelId, to, from)
  return withInvited(db, rows)
}

/**
 * My meetings in a window, across every channel I am in with Calendar on: the ones I own and the
 * ones I am invited to. For Your day.
 */
export function listMyMeetings(db: Db, userId: string, from: number, to: number): Meeting[] {
  const rows = db
    .prepare<[string, string, string, number, number], MeetingRow>(
      `SELECT mt.* FROM meetings mt
       JOIN channels c ON c.id = mt.channel_id AND c.calendar_enabled = 1
       JOIN channel_members cm ON cm.channel_id = mt.channel_id AND cm.user_id = ?
       WHERE (mt.owner_id = ? OR EXISTS (SELECT 1 FROM meeting_invites i
                WHERE i.meeting_id = mt.id AND i.user_id = ?))
         AND mt.starts_at < ? AND mt.ends_at > ?
       ORDER BY mt.starts_at, mt.id`,
    )
    .all(userId, userId, userId, to, from)
  return withInvited(db, rows)
}

function setInvites(db: Db, meetingId: string, userIds: string[], now: number) {
  const keep = new Set(userIds)
  const current = db
    .prepare<[string], { user_id: string }>(
      'SELECT user_id FROM meeting_invites WHERE meeting_id = ?',
    )
    .all(meetingId)
    .map((row) => row.user_id)
  const remove = db.prepare('DELETE FROM meeting_invites WHERE meeting_id = ? AND user_id = ?')
  for (const userId of current) if (!keep.has(userId)) remove.run(meetingId, userId)
  const add = db.prepare(
    'INSERT OR IGNORE INTO meeting_invites (meeting_id, user_id, invited_at) VALUES (?, ?, ?)',
  )
  for (const userId of userIds) add.run(meetingId, userId, now)
}

export function createMeeting(
  db: Db,
  input: {
    channelId: string
    ownerId: string
    title: string
    startsAt: number
    endsAt: number
    invited: string[]
    seriesId?: string | null
  },
): Meeting {
  const now = Date.now()
  const id = newId()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO meetings (id, channel_id, owner_id, title, starts_at, ends_at, series_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.channelId,
      input.ownerId,
      input.title,
      input.startsAt,
      input.endsAt,
      input.seriesId ?? null,
      now,
      now,
    )
    setInvites(
      db,
      id,
      input.invited.filter((userId) => userId !== input.ownerId),
      now,
    )
  })()
  const meeting = getMeeting(db, id)
  if (!meeting) throw new Error('meeting vanished')
  return meeting
}

export function updateMeeting(
  db: Db,
  id: string,
  patch: { title?: string; startsAt?: number; endsAt?: number; invited?: string[] },
): Meeting | undefined {
  const existing = getMeeting(db, id)
  if (!existing) return undefined
  const now = Date.now()
  db.transaction(() => {
    if (patch.title !== undefined)
      db.prepare('UPDATE meetings SET title = ? WHERE id = ?').run(patch.title, id)
    const startsAt = patch.startsAt ?? Date.parse(existing.startsAt)
    const endsAt = patch.endsAt ?? Date.parse(existing.endsAt)
    if (startsAt !== Date.parse(existing.startsAt) || endsAt !== Date.parse(existing.endsAt)) {
      db.prepare('UPDATE meetings SET starts_at = ?, ends_at = ? WHERE id = ?').run(
        startsAt,
        endsAt,
        id,
      )
      // Answers were given for the old time.
      db.prepare(
        'UPDATE meeting_invites SET answer = NULL, answered_at = NULL, decline_reason = NULL WHERE meeting_id = ?',
      ).run(id)
    }
    if (patch.invited !== undefined)
      setInvites(
        db,
        id,
        patch.invited.filter((userId) => userId !== existing.ownerId),
        now,
      )
    db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(now, id)
  })()
  return getMeeting(db, id)
}

export function deleteMeeting(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM meetings WHERE id = ?').run(id).changes > 0
}

/** Sets the invited person's answer; a reason is kept only with a decline. False: not invited. */
export function answerMeeting(
  db: Db,
  meetingId: string,
  userId: string,
  answer: Answer,
  reason: string | null,
): boolean {
  return (
    db
      .prepare(
        `UPDATE meeting_invites SET answer = ?, answered_at = ?, decline_reason = ?
         WHERE meeting_id = ? AND user_id = ?`,
      )
      .run(answer, Date.now(), answer === 'declined' ? reason : null, meetingId, userId).changes > 0
  )
}

/** Why people declined, for the meeting's owner only. */
export function declineReasons(db: Db, meetingId: string): { userId: string; reason: string }[] {
  return db
    .prepare<[string], { user_id: string; decline_reason: string }>(
      `SELECT i.user_id, i.decline_reason FROM meeting_invites i
       JOIN meetings m ON m.id = i.meeting_id
       JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = i.user_id
       WHERE i.meeting_id = ? AND i.answer = 'declined' AND i.decline_reason IS NOT NULL
       ORDER BY i.answered_at`,
    )
    .all(meetingId)
    .map((row) => ({ userId: row.user_id, reason: row.decline_reason }))
}

/** Someone joined a meeting's call: their first join is kept, and a later leave is forgotten. */
export function markJoined(db: Db, meetingId: string, userId: string, now = Date.now()) {
  db.prepare(
    `INSERT INTO meeting_attendance (meeting_id, user_id, joined_at) VALUES (?, ?, ?)
     ON CONFLICT (meeting_id, user_id) DO UPDATE SET left_at = NULL`,
  ).run(meetingId, userId, now)
}

/** Someone left a meeting's call: their last leave. */
export function markLeft(db: Db, meetingId: string, userId: string, now = Date.now()) {
  db.prepare('UPDATE meeting_attendance SET left_at = ? WHERE meeting_id = ? AND user_id = ?').run(
    now,
    meetingId,
    userId,
  )
}
