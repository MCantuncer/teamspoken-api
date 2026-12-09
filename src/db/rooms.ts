import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'

export type Room = {
  id: string
  name: string
  position: number
  createdAt: string
}

type RoomRow = { id: string; name: string; position: number; created_at: number }

const toRoom = (row: RoomRow): Room => ({
  id: row.id,
  name: row.name,
  position: row.position,
  createdAt: toIso(row.created_at),
})

export function listRooms(db: Db): Room[] {
  return db
    .prepare<[], RoomRow>('SELECT * FROM rooms ORDER BY position, created_at')
    .all()
    .map(toRoom)
}

export function getRoom(db: Db, id: string): Room | undefined {
  const row = db.prepare<[string], RoomRow>('SELECT * FROM rooms WHERE id = ?').get(id)
  return row && toRoom(row)
}

export function countRooms(db: Db): number {
  return db.prepare<[], { n: number }>('SELECT count(*) AS n FROM rooms').get()?.n ?? 0
}

export function createRoom(db: Db, name: string): Room {
  const position =
    (db.prepare<[], { p: number | null }>('SELECT max(position) AS p FROM rooms').get()?.p ?? -1) +
    1
  const row: RoomRow = { id: newId(), name, position, created_at: Date.now() }
  db.prepare(
    'INSERT INTO rooms (id, name, position, created_at) VALUES (@id, @name, @position, @created_at)',
  ).run(row)
  return toRoom(row)
}

export function renameRoom(db: Db, id: string, name: string): Room | undefined {
  db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(name, id)
  return getRoom(db, id)
}

/** Deletes the room and (via ON DELETE CASCADE) its messages. */
export function deleteRoom(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM rooms WHERE id = ?').run(id).changes === 1
}
