import type { Db } from './database.ts'
import { type FileInfo, type FileRow, toFileInfo } from './files.ts'
import { newId, toIso, toIsoOrNull } from './ids.ts'
import { avatarUrl } from './users.ts'

/** The message a reply answers, cut down to what a one-line quote needs. */
export type ReplyPreview = {
  id: string
  authorId: string
  /** The start of its text (up to REPLY_PREVIEW_CHARS). */
  body: string
  /** What it carried besides text, so a quote of a bare image still says something. */
  fileKind: FileInfo['kind'] | null
  /** It was removed by a moderator: its text is gone (body is empty). */
  removed: boolean
}

/** One emoji on a message and who put it there, in the order they did. */
export type Reaction = { emoji: string; userIds: string[] }

export type Message = {
  id: string
  roomId: string
  authorId: string
  body: string
  createdAt: string
  editedAt: string | null
  /** An image or a voice message sent with it, or null. */
  file: FileInfo | null
  /** The message this one answers; null when it is not a reply or that message was deleted. */
  replyTo: ReplyPreview | null
  /** Ids of the channel members the body names as `<@id>`. */
  mentions: string[]
  /** In the order each emoji was first used. */
  reactions: Reaction[]
  /**
   * When a manager or above removed it; null while it stands. A removed message keeps its place
   * and author but has no text, file, mentions or reactions.
   */
  removedAt: string | null
}

export const REPLY_PREVIEW_CHARS = 160
/** Different emoji one message may carry. */
export const MAX_REACTIONS_PER_MESSAGE = 20

type MessageRow = {
  id: string
  room_id: string
  author_id: string
  body: string
  created_at: number
  edited_at: number | null
  reply_to_id: string | null
  mentions: string
  removed_at?: number | null
  removed_by?: string | null
}

type Extras = {
  file?: FileRow | undefined
  replyTo?: ReplyPreview | undefined
  reactions?: Reaction[] | undefined
}

const parseMentions = (json: string): string[] => {
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

const toMessage = (row: MessageRow, extras: Extras = {}): Message => ({
  id: row.id,
  roomId: row.room_id,
  authorId: row.author_id,
  body: row.body,
  createdAt: toIso(row.created_at),
  editedAt: toIsoOrNull(row.edited_at),
  file: extras.file ? toFileInfo(extras.file) : null,
  replyTo: extras.replyTo ?? null,
  mentions: parseMentions(row.mentions),
  reactions: extras.reactions ?? [],
  removedAt: toIsoOrNull(row.removed_at ?? null),
})

const marks = (ids: readonly string[]) => ids.map(() => '?').join(',')

/** Files, reply quotes and reactions for a page of rows, each fetched in one query. */
function hydrate(db: Db, rows: MessageRow[]): Message[] {
  if (!rows.length) return []
  const ids = rows.map((row) => row.id)

  const files = new Map<string, FileRow>()
  for (const file of db
    .prepare<string[], FileRow>(`SELECT * FROM files WHERE message_id IN (${marks(ids)})`)
    .all(...ids))
    if (file.message_id) files.set(file.message_id, file)

  const replyIds = [...new Set(rows.flatMap((row) => (row.reply_to_id ? [row.reply_to_id] : [])))]
  const replies = new Map<string, ReplyPreview>()
  if (replyIds.length) {
    for (const quoted of db
      .prepare<
        string[],
        {
          id: string
          author_id: string
          body: string
          file_kind: FileInfo['kind'] | null
          removed: number
        }
      >(
        `SELECT m.id, m.author_id, substr(m.body, 1, ${REPLY_PREVIEW_CHARS}) AS body,
                m.removed_at IS NOT NULL AS removed,
                (SELECT f.kind FROM files f WHERE f.message_id = m.id LIMIT 1) AS file_kind
         FROM messages m WHERE m.id IN (${marks(replyIds)})`,
      )
      .all(...replyIds))
      replies.set(quoted.id, {
        id: quoted.id,
        authorId: quoted.author_id,
        body: quoted.body,
        fileKind: quoted.file_kind,
        removed: quoted.removed === 1,
      })
  }

  const reactions = new Map<string, Reaction[]>()
  for (const row of db
    .prepare<string[], { message_id: string; user_id: string; emoji: string }>(
      `SELECT message_id, user_id, emoji FROM message_reactions
       WHERE message_id IN (${marks(ids)}) ORDER BY created_at, rowid`,
    )
    .all(...ids)) {
    const list = reactions.get(row.message_id) ?? []
    reactions.set(row.message_id, list)
    const existing = list.find((reaction) => reaction.emoji === row.emoji)
    if (existing) existing.userIds.push(row.user_id)
    else list.push({ emoji: row.emoji, userIds: [row.user_id] })
  }

  return rows.map((row) =>
    toMessage(row, {
      file: files.get(row.id),
      replyTo: row.reply_to_id ? replies.get(row.reply_to_id) : undefined,
      reactions: reactions.get(row.id),
    }),
  )
}

export function createMessage(
  db: Db,
  input: {
    roomId: string
    authorId: string
    body: string
    replyToId?: string | undefined
    mentions?: string[] | undefined
  },
): Message {
  const row: MessageRow = {
    id: newId(),
    room_id: input.roomId,
    author_id: input.authorId,
    body: input.body,
    created_at: Date.now(),
    edited_at: null,
    reply_to_id: input.replyToId ?? null,
    mentions: JSON.stringify(input.mentions ?? []),
  }
  db.prepare(
    `INSERT INTO messages (id, room_id, author_id, body, created_at, edited_at, reply_to_id, mentions)
     VALUES (@id, @room_id, @author_id, @body, @created_at, @edited_at, @reply_to_id, @mentions)`,
  ).run(row)
  return hydrate(db, [row])[0] as Message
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
  return { messages: hydrate(db, rows.slice(0, input.limit)), hasMore }
}

export function getMessage(db: Db, id: string): Message | undefined {
  const row = db.prepare<[string], MessageRow>('SELECT * FROM messages WHERE id = ?').get(id)
  return row && hydrate(db, [row])[0]
}

/** Rewrites a message's text and who it names, and stamps it as edited. */
export function editMessage(
  db: Db,
  id: string,
  input: { body: string; mentions: string[] },
): Message | undefined {
  db.prepare('UPDATE messages SET body = ?, mentions = ?, edited_at = ? WHERE id = ?').run(
    input.body,
    JSON.stringify(input.mentions),
    Date.now(),
    id,
  )
  return getMessage(db, id)
}

/** Ids of the messages that quote this one; their quote goes when it is deleted. */
export function replyIdsOf(db: Db, id: string): string[] {
  return db
    .prepare<[string], { id: string }>('SELECT id FROM messages WHERE reply_to_id = ?')
    .all(id)
    .map((row) => row.id)
}

/** How long Speik's admins can read a removed message's text. */
export const REMOVED_KEEP_MS = 30 * 24 * 60 * 60 * 1000

/**
 * A moderator removes someone's message: a copy of its text goes to `removed_messages` (for the
 * Admin page), and the message keeps its place with no text, mentions, reactions or file. The
 * file's row goes here; its bytes are the caller's to purge. Copies past REMOVED_KEEP_MS go too.
 * Call inside a transaction.
 */
export function removeMessage(
  db: Db,
  message: Message,
  input: { channelId: string; roomName: string; by: string },
): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO removed_messages
       (message_id, channel_id, room_name, author_id, body, file_kind, sent_at, removed_by, removed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run(
    message.id,
    input.channelId,
    input.roomName,
    message.authorId,
    message.body,
    message.file?.kind ?? null,
    Date.parse(message.createdAt),
    input.by,
    now,
  )
  db.prepare(
    `UPDATE messages SET body = '', mentions = '[]', removed_at = ?, removed_by = ? WHERE id = ?`,
  ).run(now, input.by, message.id)
  db.prepare('DELETE FROM message_reactions WHERE message_id = ?').run(message.id)
  db.prepare('DELETE FROM files WHERE message_id = ?').run(message.id)
  db.prepare('DELETE FROM removed_messages WHERE removed_at < ?').run(now - REMOVED_KEEP_MS)
}

export type RemovedMessage = {
  messageId: string
  channel: { id: string; name: string } | null
  roomName: string
  author: { id: string; nickname: string; avatarUrl: string | null; avatarSeed: number }
  removedBy: { id: string; nickname: string } | null
  body: string
  fileKind: FileInfo['kind'] | null
  sentAt: string
  removedAt: string
}

/** Removed messages of the last REMOVED_KEEP_MS, newest removal first, for the Admin page. */
export function listRemovedMessages(db: Db, limit = 100): RemovedMessage[] {
  type Row = {
    message_id: string
    channel_id: string | null
    channel_name: string | null
    room_name: string
    author_id: string
    author_nickname: string
    author_avatar_key: string | null
    author_avatar_seed: number
    removed_by: string | null
    remover_nickname: string | null
    body: string
    file_kind: FileInfo['kind'] | null
    sent_at: number
    removed_at: number
  }
  return db
    .prepare<[number, number], Row>(
      `SELECT r.message_id, r.channel_id, c.name AS channel_name, r.room_name,
              r.author_id, a.nickname AS author_nickname, a.avatar_key AS author_avatar_key,
              a.avatar_seed AS author_avatar_seed,
              r.removed_by, m.nickname AS remover_nickname,
              r.body, r.file_kind, r.sent_at, r.removed_at
       FROM removed_messages r
       JOIN users a ON a.id = r.author_id
       LEFT JOIN users m ON m.id = r.removed_by
       LEFT JOIN channels c ON c.id = r.channel_id
       WHERE r.removed_at >= ?
       ORDER BY r.removed_at DESC
       LIMIT ?`,
    )
    .all(Date.now() - REMOVED_KEEP_MS, limit)
    .map((row) => ({
      messageId: row.message_id,
      channel:
        row.channel_id && row.channel_name ? { id: row.channel_id, name: row.channel_name } : null,
      roomName: row.room_name,
      author: {
        id: row.author_id,
        nickname: row.author_nickname,
        // Admins see a photo even while its owner is on hold, as on the reports.
        avatarUrl: row.author_avatar_key ? avatarUrl(row.author_id, row.author_avatar_key) : null,
        avatarSeed: row.author_avatar_seed,
      },
      removedBy:
        row.removed_by && row.remover_nickname
          ? { id: row.removed_by, nickname: row.remover_nickname }
          : null,
      body: row.body,
      fileKind: row.file_kind,
      sentAt: toIso(row.sent_at),
      removedAt: toIso(row.removed_at),
    }))
}

export function deleteMessage(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM messages WHERE id = ?').run(id).changes === 1
}

/** Adds a person's emoji to a message. False when it was already there. */
export function addReaction(db: Db, messageId: string, userId: string, emoji: string): boolean {
  return (
    db
      .prepare(
        `INSERT OR IGNORE INTO message_reactions (message_id, user_id, emoji, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(messageId, userId, emoji, Date.now()).changes === 1
  )
}

export function removeReaction(db: Db, messageId: string, userId: string, emoji: string): boolean {
  return (
    db
      .prepare('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .run(messageId, userId, emoji).changes === 1
  )
}

/** Messages the author sent since `since` (ms), for the new-account limit. */
export function countMessagesSince(db: Db, authorId: string, since: number): number {
  return (
    db
      .prepare<[string, number], { n: number }>(
        'SELECT count(*) AS n FROM messages WHERE author_id = ? AND created_at >= ?',
      )
      .get(authorId, since)?.n ?? 0
  )
}

/** When the author last wrote in the room, if at or after `since` (ms); for slow mode. */
export function lastMessageAt(
  db: Db,
  authorId: string,
  roomId: string,
  since: number,
): number | undefined {
  return (
    db
      .prepare<[string, string, number], { at: number | null }>(
        'SELECT max(created_at) AS at FROM messages WHERE author_id = ? AND room_id = ? AND created_at >= ?',
      )
      .get(authorId, roomId, since)?.at ?? undefined
  )
}
