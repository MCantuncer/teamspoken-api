import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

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
  created_at: number
  updated_at: number
}

/** The longest a meeting may run: a whole day. */
export const MAX_MEETING_MS = 24 * 60 * 60 * 1000

/** The widest window one read may ask for: six weeks, enough for a month view with its edges. */
export const MAX_RANGE_MS = 42 * 24 * 60 * 60 * 1000

type Guests = { invited: string[]; answers: Record<string, Answer> }

function invitedOf(db: Db, meetingIds: string[]): Map<string, Guests> {
  const out = new Map<string, Guests>(meetingIds.map((id) => [id, { invited: [], answers: {} }]))
  if (!meetingIds.length) return out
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

const toMeeting = (row: MeetingRow, { invited, answers }: Guests): Meeting => ({
  id: row.id,
  channelId: row.channel_id,
  ownerId: row.owner_id,
  title: row.title,
  startsAt: toIso(row.starts_at),
  endsAt: toIso(row.ends_at),
  invited,
  answers,
  createdAt: toIso(row.created_at),
  updatedAt: toIso(row.updated_at),
})

function withInvited(db: Db, rows: MeetingRow[]): Meeting[] {
  const invited = invitedOf(
    db,
    rows.map((row) => row.id),
  )
  return rows.map((row) => toMeeting(row, invited.get(row.id) ?? { invited: [], answers: {} }))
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
  },
): Meeting {
  const now = Date.now()
  const id = newId()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO meetings (id, channel_id, owner_id, title, starts_at, ends_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.channelId, input.ownerId, input.title, input.startsAt, input.endsAt, now, now)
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
