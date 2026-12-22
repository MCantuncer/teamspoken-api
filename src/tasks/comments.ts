import type { Db } from '../db/database.ts'
import { newId, toIso, toIsoOrNull } from '../db/ids.ts'

/** An image on a comment. Its bytes are at `GET /api/task-files/:id`. */
export type TaskFile = {
  id: string
  mime: string
  size: number
  width: number | null
  height: number | null
}

export type Comment = {
  id: string
  itemId: string
  authorId: string | null
  /** The comment this one replies to; replies go one level deep. */
  parentId: string | null
  /** Its words; people it names are `<@id>`. Empty once removed. */
  body: string
  mentions: string[]
  files: TaskFile[]
  createdAt: string
  editedAt: string | null
  /** Removed, kept in place for its replies. */
  removed: boolean
}

/** Someone asked for someone's input in a comment. */
export type Ask = {
  id: string
  itemId: string
  commentId: string
  askerId: string | null
  userId: string
  /** Their comment that answered it. */
  answerId: string | null
  answeredAt: string | null
  createdAt: string
}

/** What a history entry says changed. */
export const HISTORY_FIELDS = [
  'created',
  'status',
  'assignee',
  'priority',
  'type',
  'title',
  'due',
  'points',
  'sprint',
  'parent',
  'link',
] as const
export type HistoryField = (typeof HISTORY_FIELDS)[number]

export type HistoryEntry = {
  id: string
  itemId: string
  actorId: string | null
  field: HistoryField
  before: string | null
  after: string | null
  at: string
}

type CommentRow = {
  id: string
  item_id: string
  author_id: string | null
  parent_id: string | null
  body: string
  mentions: string
  created_at: number
  edited_at: number | null
  removed_at: number | null
}

type FileRow = {
  id: string
  item_id: string
  comment_id: string | null
  uploader_id: string
  mime: string
  size: number
  width: number | null
  height: number | null
  key: string
  created_at: number
}

type AskRow = {
  id: string
  item_id: string
  comment_id: string
  asker_id: string | null
  user_id: string
  answer_id: string | null
  answered_at: number | null
  created_at: number
}

const toFile = (row: FileRow): TaskFile => ({
  id: row.id,
  mime: row.mime,
  size: row.size,
  width: row.width,
  height: row.height,
})

const toAsk = (row: AskRow): Ask => ({
  id: row.id,
  itemId: row.item_id,
  commentId: row.comment_id,
  askerId: row.asker_id,
  userId: row.user_id,
  answerId: row.answer_id,
  answeredAt: toIsoOrNull(row.answered_at),
  createdAt: toIso(row.created_at),
})

function filesOf(db: Db, commentIds: string[]): Map<string, TaskFile[]> {
  const byComment = new Map<string, TaskFile[]>()
  if (!commentIds.length) return byComment
  const rows = db
    .prepare<string[], FileRow>(
      `SELECT * FROM task_files WHERE comment_id IN (${commentIds.map(() => '?').join(',')})
       ORDER BY created_at, id`,
    )
    .all(...commentIds)
  for (const row of rows) {
    const id = row.comment_id as string
    byComment.set(id, [...(byComment.get(id) ?? []), toFile(row)])
  }
  return byComment
}

function toComments(db: Db, rows: CommentRow[]): Comment[] {
  const files = filesOf(
    db,
    rows.map((row) => row.id),
  )
  return rows.map((row) => ({
    id: row.id,
    itemId: row.item_id,
    authorId: row.removed_at === null ? row.author_id : null,
    parentId: row.parent_id,
    body: row.removed_at === null ? row.body : '',
    mentions: row.removed_at === null ? (JSON.parse(row.mentions) as string[]) : [],
    files: row.removed_at === null ? (files.get(row.id) ?? []) : [],
    createdAt: toIso(row.created_at),
    editedAt: toIsoOrNull(row.edited_at),
    removed: row.removed_at !== null,
  }))
}

/** Every comment on an item, oldest first. */
export function listComments(db: Db, itemId: string): Comment[] {
  return toComments(
    db,
    db
      .prepare<[string], CommentRow>(
        'SELECT * FROM task_comments WHERE item_id = ? ORDER BY created_at, id',
      )
      .all(itemId),
  )
}

export function getComment(db: Db, id: string): Comment | undefined {
  const row = db.prepare<[string], CommentRow>('SELECT * FROM task_comments WHERE id = ?').get(id)
  return row && toComments(db, [row])[0]
}

/**
 * Saves a comment and gives it its images: only the author's own uploads on this item that no
 * comment has taken. Returns undefined when a file is not one of those.
 */
export function createComment(
  db: Db,
  input: {
    itemId: string
    authorId: string
    parentId: string | null
    body: string
    mentions: string[]
    fileIds: string[]
  },
  now = Date.now(),
): Comment | undefined {
  const id = newId()
  const saved = db.transaction(() => {
    db.prepare(
      `INSERT INTO task_comments (id, item_id, author_id, parent_id, body, mentions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.itemId,
      input.authorId,
      input.parentId,
      input.body,
      JSON.stringify(input.mentions),
      now,
    )
    const take = db.prepare(
      `UPDATE task_files SET comment_id = ?
       WHERE id = ? AND item_id = ? AND uploader_id = ? AND comment_id IS NULL`,
    )
    for (const fileId of input.fileIds) {
      if (take.run(id, fileId, input.itemId, input.authorId).changes !== 1) {
        throw new FileNotYours()
      }
    }
  })
  try {
    saved()
  } catch (error) {
    if (error instanceof FileNotYours) return undefined
    throw error
  }
  return getComment(db, id)
}

class FileNotYours extends Error {}

export function editComment(
  db: Db,
  id: string,
  input: { body: string; mentions: string[] },
  now = Date.now(),
) {
  db.prepare('UPDATE task_comments SET body = ?, mentions = ?, edited_at = ? WHERE id = ?').run(
    input.body,
    JSON.stringify(input.mentions),
    now,
    id,
  )
  return getComment(db, id)
}

/**
 * Removes a comment. With replies it keeps its place, empty; without, it is deleted. Returns the
 * stored keys of its images, to purge.
 */
export function removeComment(db: Db, id: string, now = Date.now()): string[] {
  const keys = db
    .prepare<[string], string>('SELECT key FROM task_files WHERE comment_id = ?')
    .pluck()
    .all(id)
  db.transaction(() => {
    const replies = db
      .prepare<[string], number>('SELECT count(*) FROM task_comments WHERE parent_id = ?')
      .pluck()
      .get(id)
    if (replies) {
      db.prepare(
        `UPDATE task_comments SET body = '', mentions = '[]', removed_at = ? WHERE id = ?`,
      ).run(now, id)
      db.prepare('DELETE FROM task_files WHERE comment_id = ?').run(id)
      db.prepare('DELETE FROM task_asks WHERE comment_id = ?').run(id)
    } else {
      db.prepare('DELETE FROM task_comments WHERE id = ?').run(id)
    }
  })()
  return keys
}

export function countComments(db: Db, itemId: string): number {
  return (
    db
      .prepare<[string], number>(
        'SELECT count(*) FROM task_comments WHERE item_id = ? AND removed_at IS NULL',
      )
      .pluck()
      .get(itemId) ?? 0
  )
}

// Asks.

export function listAsks(db: Db, itemId: string): Ask[] {
  return db
    .prepare<[string], AskRow>('SELECT * FROM task_asks WHERE item_id = ? ORDER BY created_at, id')
    .all(itemId)
    .map(toAsk)
}

export function getAsk(db: Db, id: string): Ask | undefined {
  const row = db.prepare<[string], AskRow>('SELECT * FROM task_asks WHERE id = ?').get(id)
  return row && toAsk(row)
}

export function createAsks(
  db: Db,
  input: { itemId: string; commentId: string; askerId: string; userIds: string[] },
  now = Date.now(),
) {
  const add = db.prepare(
    `INSERT INTO task_asks (id, item_id, comment_id, asker_id, user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    for (const userId of input.userIds) {
      add.run(newId(), input.itemId, input.commentId, input.askerId, userId, now)
    }
  })()
}

/** Someone commented on the item: the asks waiting on them there are answered by it. */
export function answerAsks(
  db: Db,
  input: { itemId: string; userId: string; answerId: string },
  now = Date.now(),
): Ask[] {
  const open = db
    .prepare<[string, string], AskRow>(
      'SELECT * FROM task_asks WHERE item_id = ? AND user_id = ? AND answered_at IS NULL',
    )
    .all(input.itemId, input.userId)
  const close = db.prepare('UPDATE task_asks SET answer_id = ?, answered_at = ? WHERE id = ?')
  db.transaction(() => {
    for (const row of open) close.run(input.answerId, now, row.id)
  })()
  return open.map((row) => toAsk({ ...row, answer_id: input.answerId, answered_at: now }))
}

/** Closes an ask with no answer: it was settled elsewhere. */
export function closeAsk(db: Db, id: string, now = Date.now()) {
  db.prepare('UPDATE task_asks SET answered_at = ? WHERE id = ? AND answered_at IS NULL').run(
    now,
    id,
  )
  return getAsk(db, id)
}

// Following.

export function followers(db: Db, itemId: string): string[] {
  return db
    .prepare<[string], string>(
      'SELECT user_id FROM task_follows WHERE item_id = ? ORDER BY created_at, user_id',
    )
    .pluck()
    .all(itemId)
}

/** Follows, once; returns whether it was new. */
export function follow(db: Db, itemId: string, userId: string, now = Date.now()): boolean {
  return (
    db
      .prepare(
        'INSERT INTO task_follows (item_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .run(itemId, userId, now).changes === 1
  )
}

export function unfollow(db: Db, itemId: string, userId: string): boolean {
  return (
    db.prepare('DELETE FROM task_follows WHERE item_id = ? AND user_id = ?').run(itemId, userId)
      .changes === 1
  )
}

// History.

export function record(
  db: Db,
  input: {
    itemId: string
    actorId: string | null
    field: HistoryField
    before?: string | null
    after?: string | null
  },
  now = Date.now(),
) {
  db.prepare(
    `INSERT INTO task_history (id, item_id, actor_id, field, before, after, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(),
    input.itemId,
    input.actorId,
    input.field,
    input.before ?? null,
    input.after ?? null,
    now,
  )
}

export function listHistory(db: Db, itemId: string): HistoryEntry[] {
  return db
    .prepare<
      [string],
      Omit<HistoryEntry, 'at' | 'itemId' | 'actorId'> & {
        item_id: string
        actor_id: string | null
        at: number
      }
    >('SELECT * FROM task_history WHERE item_id = ? ORDER BY at, id')
    .all(itemId)
    .map((row) => ({
      id: row.id,
      itemId: row.item_id,
      actorId: row.actor_id,
      field: row.field,
      before: row.before,
      after: row.after,
      at: toIso(row.at),
    }))
}

// Images.

export function createTaskFile(
  db: Db,
  input: {
    itemId: string
    uploaderId: string
    mime: string
    size: number
    width: number | null
    height: number | null
  },
  now = Date.now(),
) {
  const id = newId()
  const row: FileRow = {
    id,
    item_id: input.itemId,
    comment_id: null,
    uploader_id: input.uploaderId,
    mime: input.mime,
    size: input.size,
    width: input.width,
    height: input.height,
    key: `tasks/${input.itemId}/${id}`,
    created_at: now,
  }
  db.prepare(
    `INSERT INTO task_files (id, item_id, comment_id, uploader_id, mime, size, width, height, key, created_at)
     VALUES (@id, @item_id, @comment_id, @uploader_id, @mime, @size, @width, @height, @key, @created_at)`,
  ).run(row)
  return { row, file: toFile(row) }
}

export function getTaskFile(db: Db, id: string): FileRow | undefined {
  return db.prepare<[string], FileRow>('SELECT * FROM task_files WHERE id = ?').get(id)
}

export function deleteTaskFile(db: Db, id: string) {
  db.prepare('DELETE FROM task_files WHERE id = ?').run(id)
}

/** The stored keys of images on an item, a project's items, a channel's, or one person's. */
export function taskFileKeys(
  db: Db,
  of: { itemId: string } | { projectId: string } | { channelId: string } | { uploaderId: string },
): string[] {
  const [where, value] =
    'itemId' in of
      ? ['f.item_id = ?', of.itemId]
      : 'projectId' in of
        ? ['i.project_id = ?', of.projectId]
        : 'channelId' in of
          ? ['p.channel_id = ?', of.channelId]
          : ['f.uploader_id = ?', of.uploaderId]
  return db
    .prepare<[string], string>(
      `SELECT f.key FROM task_files f JOIN task_items i ON i.id = f.item_id
       JOIN task_projects p ON p.id = i.project_id WHERE ${where}`,
    )
    .pluck()
    .all(value)
}

/** Images no comment took within the hour: their rows go, their keys are returned to purge. */
export function takeUnsentTaskFiles(db: Db, olderThanMs: number, now = Date.now()): string[] {
  const rows = db
    .prepare<[number], { id: string; key: string }>(
      'SELECT id, key FROM task_files WHERE comment_id IS NULL AND created_at < ?',
    )
    .all(now - olderThanMs)
  const remove = db.prepare('DELETE FROM task_files WHERE id = ?')
  db.transaction(() => {
    for (const row of rows) remove.run(row.id)
  })()
  return rows.map((row) => row.key)
}
