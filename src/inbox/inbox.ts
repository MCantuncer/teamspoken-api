import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

/** What can land in someone's Inbox. */
export const INBOX_KINDS = [
  'meeting.invited',
  'meeting.moved',
  'meeting.cancelled',
  'meeting.declined',
  'meeting.soon',
  // Tasks: given an item, named in a comment, asked for input, an ask answered; and, for the
  // item's followers, a new comment or a move in the flow.
  'task.assigned',
  'task.mentioned',
  'task.asked',
  'task.answered',
  'task.commented',
  'task.moved',
  // Nothing blocks my item any more: it can start.
  'task.ready',
] as const
export type InboxKind = (typeof INBOX_KINDS)[number]

/** What an item shows, kept with it: a meeting's title and time, a room to join. */
export type InboxData = {
  title?: string
  startsAt?: string
  endsAt?: string
  /** The meeting's room, to join from a reminder. */
  roomId?: string
  /** A moved meeting's start before the move. */
  was?: string
  /** How often an invited or cancelled meeting repeats ("week"…), when it does. */
  every?: string
  /** How many meetings a cancel took (a series from here on). */
  count?: number
  /** Why someone declined: only in the meeting owner's own item. */
  reason?: string
  /** A task's key when it happened ("ATL-142"). */
  key?: string
  /** A moved task's status, before and after. */
  from?: string
  to?: string
  /** The start of a comment's words, as plain text. */
  excerpt?: string
  commentId?: string
}

export type InboxItem = {
  id: string
  channelId: string
  kind: InboxKind
  meetingId: string | null
  /** The task it is about. */
  itemId: string | null
  actorId: string | null
  data: InboxData
  createdAt: string
  readAt: string | null
}

type Row = {
  id: string
  channel_id: string
  kind: InboxKind
  meeting_id: string | null
  item_id: string | null
  actor_id: string | null
  data: string
  created_at: number
  read_at: number | null
}

const toItem = (row: Row): InboxItem => ({
  id: row.id,
  channelId: row.channel_id,
  kind: row.kind,
  meetingId: row.meeting_id,
  itemId: row.item_id,
  actorId: row.actor_id,
  data: JSON.parse(row.data) as InboxData,
  createdAt: toIso(row.created_at),
  readAt: row.read_at === null ? null : toIso(row.read_at),
})

/** Items are kept this long. */
export const KEEP_MS = 60 * 24 * 60 * 60 * 1000

/**
 * Puts an item in each person's Inbox (the actor aside: nobody is told of their own doing) and
 * tells their open tabs.
 */
export function deliver(
  app: FastifyInstance,
  userIds: Iterable<string>,
  item: {
    channelId: string
    kind: InboxKind
    meetingId?: string | null
    itemId?: string | null
    actorId?: string | null
    data: InboxData
  },
  now = Date.now(),
) {
  const { db, hub } = app
  const insert = db.prepare(
    `INSERT INTO inbox_items (id, user_id, channel_id, kind, meeting_id, item_id, actor_id, data,
       created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const userId of new Set(userIds)) {
    if (userId === item.actorId) continue
    const id = newId()
    insert.run(
      id,
      userId,
      item.channelId,
      item.kind,
      item.meetingId ?? null,
      item.itemId ?? null,
      item.actorId ?? null,
      JSON.stringify(item.data),
      now,
    )
    const row = db.prepare<[string], Row>('SELECT * FROM inbox_items WHERE id = ?').get(id)
    if (row) hub.toUsers([userId], { type: 'inbox.added', data: toItem(row) })
  }
}

/** My items, newest first, from channels I am still in; and how many are unread. */
export function listInbox(db: Db, userId: string, before: number | undefined, limit: number) {
  const visible = `i.user_id = ? AND EXISTS (SELECT 1 FROM channel_members m
     WHERE m.channel_id = i.channel_id AND m.user_id = i.user_id)`
  const rows = db
    .prepare<[string, number, number], Row>(
      `SELECT i.* FROM inbox_items i WHERE ${visible} AND i.created_at < ?
       ORDER BY i.created_at DESC, i.id DESC LIMIT ?`,
    )
    .all(userId, before ?? Number.MAX_SAFE_INTEGER, limit)
  const unread = db
    .prepare<[string], number>(
      `SELECT count(*) FROM inbox_items i WHERE ${visible} AND i.read_at IS NULL`,
    )
    .pluck()
    .get(userId)
  return { items: rows.map(toItem), unread: unread ?? 0 }
}

/** Marks some of my items read, or all of them; returns the ids marked. */
export function markRead(
  db: Db,
  userId: string,
  ids: string[] | 'all',
  now = Date.now(),
): string[] {
  const unread = db
    .prepare<[string], string>('SELECT id FROM inbox_items WHERE user_id = ? AND read_at IS NULL')
    .pluck()
    .all(userId)
  const marked = ids === 'all' ? unread : unread.filter((id) => ids.includes(id))
  const update = db.prepare('UPDATE inbox_items SET read_at = ? WHERE id = ?')
  db.transaction(() => {
    for (const id of marked) update.run(now, id)
  })()
  return marked
}

/** Old items go. */
export function sweepInbox(db: Db, now = Date.now()) {
  db.prepare('DELETE FROM inbox_items WHERE created_at < ?').run(now - KEEP_MS)
}
