import type { Db } from './database.ts'
import { newId, toIso, toIsoOrNull } from './ids.ts'

export type Message = {
  id: string
  roomId: string
  authorId: string
  body: string
  createdAt: string
  editedAt: string | null
}

type MessageRow = {
  id: string
  room_id: string
  author_id: string
  body: string
  created_at: number
  edited_at: number | null
}

const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  roomId: row.room_id,
  authorId: row.author_id,
  body: row.body,
  createdAt: toIso(row.created_at),
  editedAt: toIsoOrNull(row.edited_at),
})

export function createMessage(
  db: Db,
  input: { roomId: string; authorId: string; body: string },
): Message {
  const row: MessageRow = {
    id: newId(),
    room_id: input.roomId,
    author_id: input.authorId,
    body: input.body,
    created_at: Date.now(),
    edited_at: null,
  }
  db.prepare(
    `INSERT INTO messages (id, room_id, author_id, body, created_at, edited_at)
     VALUES (@id, @room_id, @author_id, @body, @created_at, @edited_at)`,
  ).run(row)
  return toMessage(row)
}

/** Newest first. `before` is an exclusive message-id cursor (ULIDs sort by time). */
export function listMessages(
  db: Db,
  input: { roomId: string; before?: string | undefined; limit: number },
): { messages: Message[]; hasMore: boolean } {
  const rows = db
    .prepare<{ roomId: string; before: string | null; limit: number }, MessageRow>(
      `SELECT * FROM messages
       WHERE room_id = @roomId AND (@before IS NULL OR id < @before)
       ORDER BY id DESC
       LIMIT @limit`,
    )
    .all({ roomId: input.roomId, before: input.before ?? null, limit: input.limit + 1 })
  const hasMore = rows.length > input.limit
  return { messages: rows.slice(0, input.limit).map(toMessage), hasMore }
}

export function getMessage(db: Db, id: string): Message | undefined {
  const row = db.prepare<[string], MessageRow>('SELECT * FROM messages WHERE id = ?').get(id)
  return row && toMessage(row)
}

export function deleteMessage(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM messages WHERE id = ?').run(id).changes === 1
}
