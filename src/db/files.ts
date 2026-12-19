import type { Kind, Mime } from '../files/sniff.ts'
import type { Db } from './database.ts'
import { newId } from './ids.ts'

/** A file as messages carry it. Its bytes are at `GET /api/files/:id`. */
export type FileInfo = {
  id: string
  kind: Kind
  mime: Mime
  size: number
  width: number | null
  height: number | null
  durationMs: number | null
}

export type FileRow = {
  id: string
  room_id: string
  uploader_id: string
  message_id: string | null
  kind: Kind
  mime: Mime
  size: number
  width: number | null
  height: number | null
  duration_ms: number | null
  key: string
  created_at: number
}

export const toFileInfo = (row: FileRow): FileInfo => ({
  id: row.id,
  kind: row.kind,
  mime: row.mime,
  size: row.size,
  width: row.width,
  height: row.height,
  durationMs: row.duration_ms,
})

export function createFile(
  db: Db,
  input: {
    roomId: string
    uploaderId: string
    kind: Kind
    mime: Mime
    size: number
    width: number | null
    height: number | null
    durationMs: number | null
  },
): FileRow {
  const id = newId()
  const row: FileRow = {
    id,
    room_id: input.roomId,
    uploader_id: input.uploaderId,
    message_id: null,
    kind: input.kind,
    mime: input.mime,
    size: input.size,
    width: input.width,
    height: input.height,
    duration_ms: input.durationMs,
    // Rooms as folders, so a room's files can be found in the bucket by hand too.
    key: `rooms/${input.roomId}/${id}`,
    created_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO files (id, room_id, uploader_id, message_id, kind, mime, size, width, height, duration_ms, key, created_at)
     VALUES (@id, @room_id, @uploader_id, @message_id, @kind, @mime, @size, @width, @height, @duration_ms, @key, @created_at)`,
  ).run(row)
  return row
}

export function getFile(db: Db, id: string): FileRow | undefined {
  return db.prepare<[string], FileRow>('SELECT * FROM files WHERE id = ?').get(id)
}

export function deleteFileRow(db: Db, id: string) {
  db.prepare('DELETE FROM files WHERE id = ?').run(id)
}

/** Gives an unsent file to its message. False when it is not this person's unsent file in this room. */
export function attachFile(
  db: Db,
  input: { fileId: string; messageId: string; roomId: string; uploaderId: string },
) {
  return (
    db
      .prepare(
        `UPDATE files SET message_id = @messageId
         WHERE id = @fileId AND room_id = @roomId AND uploader_id = @uploaderId AND message_id IS NULL`,
      )
      .run(input).changes === 1
  )
}

/** The storage keys of a room's or a channel's files, to delete them from storage with it. */
export function fileKeysOfRooms(db: Db, roomIds: string[]): string[] {
  if (!roomIds.length) return []
  return db
    .prepare<string[], { key: string }>(
      `SELECT key FROM files WHERE room_id IN (${roomIds.map(() => '?').join(',')})`,
    )
    .all(...roomIds)
    .map((row) => row.key)
}

/** Files uploaded but never sent, older than `ms`: their rows go, their keys are returned. */
export function takeUnsentFiles(db: Db, olderThanMs: number): string[] {
  const cutoff = Date.now() - olderThanMs
  const rows = db
    .prepare<[number], { id: string; key: string }>(
      'SELECT id, key FROM files WHERE message_id IS NULL AND created_at < ?',
    )
    .all(cutoff)
  const remove = db.prepare('DELETE FROM files WHERE id = ?')
  for (const row of rows) remove.run(row.id)
  return rows.map((row) => row.key)
}

/** Bytes stored in all, for the cap. */
/** Bytes a person has stored now (sent, or uploaded in the last hour and not sent yet), in chat and on tasks. */
export function userFileBytes(db: Db, userId: string): number {
  return (
    db
      .prepare<[string, string], { total: number | null }>(
        `SELECT (SELECT coalesce(sum(size), 0) FROM files WHERE uploader_id = ?)
           + (SELECT coalesce(sum(size), 0) FROM task_files WHERE uploader_id = ?) AS total`,
      )
      .get(userId, userId)?.total ?? 0
  )
}

const today = () => new Date().toISOString().slice(0, 10)

/** What a person has uploaded today (UTC), whether or not it was sent or kept. */
export function uploadsToday(db: Db, userId: string): { files: number; bytes: number } {
  return (
    db
      .prepare<[string, string], { files: number; bytes: number }>(
        'SELECT files, bytes FROM upload_days WHERE user_id = ? AND day = ?',
      )
      .get(userId, today()) ?? { files: 0, bytes: 0 }
  )
}

/** Counts one upload against today's limits. */
export function countUpload(db: Db, userId: string, bytes: number) {
  db.prepare(
    `INSERT INTO upload_days (user_id, day, files, bytes) VALUES (?, ?, 1, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET files = files + 1, bytes = bytes + excluded.bytes`,
  ).run(userId, today(), bytes)
}

export function totalFileBytes(db: Db): number {
  return (
    db
      .prepare<[], { total: number | null }>(
        `SELECT (SELECT coalesce(sum(size), 0) FROM files)
           + (SELECT coalesce(sum(size), 0) FROM task_files) AS total`,
      )
      .get()?.total ?? 0
  )
}

/** The stored key of a message's attachment, if it has one, to purge once the message goes. */
export function fileKeysOfMessage(db: Db, messageId: string): string[] {
  return db
    .prepare<[string], { key: string }>('SELECT key FROM files WHERE message_id = ?')
    .all(messageId)
    .map((row) => row.key)
}

/** Every file an account uploaded, to purge once the account goes. */
export function fileKeysOfUploader(db: Db, userId: string): string[] {
  return db
    .prepare<[string], { key: string }>('SELECT key FROM files WHERE uploader_id = ?')
    .all(userId)
    .map((row) => row.key)
}
