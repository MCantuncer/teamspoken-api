import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'

export type Room = {
  id: string
  channelId: string
  name: string
  position: number
  /** False: only channel admins and the owner may post. */
  chatEnabled: boolean
  /** False: a chat-only room, with no call. */
  voiceEnabled: boolean
  /** A meeting's one-time room: only its owner and invited people enter. Null for every other room. */
  meetingId: string | null
  createdAt: string
}

type RoomRow = {
  id: string
  channel_id: string
  name: string
  position: number
  chat_enabled: number
  voice_enabled: number
  meeting_id: string | null
  closed_at: number | null
  created_at: number
}

const toRoom = (row: RoomRow): Room => ({
  id: row.id,
  channelId: row.channel_id,
  name: row.name,
  position: row.position,
  chatEnabled: row.chat_enabled === 1,
  voiceEnabled: row.voice_enabled === 1,
  meetingId: row.meeting_id,
  createdAt: toIso(row.created_at),
})

export function listRooms(db: Db, channelId: string): Room[] {
  return db
    .prepare<[string], RoomRow>(
      // A meeting room that has closed is no longer in the channel's list.
      'SELECT * FROM rooms WHERE channel_id = ? AND closed_at IS NULL ORDER BY position, created_at, id',
    )
    .all(channelId)
    .map(toRoom)
}

/** Every room of every channel (to seed voice presence from LiveKit). */
export function listAllRoomIds(db: Db): string[] {
  return db
    .prepare<[], { id: string }>('SELECT id FROM rooms')
    .all()
    .map((row) => row.id)
}

export function getRoom(db: Db, id: string): Room | undefined {
  const row = db.prepare<[string], RoomRow>('SELECT * FROM rooms WHERE id = ?').get(id)
  return row && toRoom(row)
}

export function createRoom(
  db: Db,
  channelId: string,
  name: string,
  {
    voiceEnabled = true,
    meetingId = null,
  }: { voiceEnabled?: boolean | undefined; meetingId?: string | null } = {},
): Room {
  const position =
    (db
      .prepare<[string], { p: number | null }>(
        'SELECT max(position) AS p FROM rooms WHERE channel_id = ?',
      )
      .get(channelId)?.p ?? -1) + 1
  const row: RoomRow = {
    id: newId(),
    channel_id: channelId,
    name,
    position,
    chat_enabled: 1,
    voice_enabled: voiceEnabled ? 1 : 0,
    meeting_id: meetingId,
    closed_at: null,
    created_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO rooms (id, channel_id, name, position, chat_enabled, voice_enabled, meeting_id, created_at)
     VALUES (@id, @channel_id, @name, @position, @chat_enabled, @voice_enabled, @meeting_id, @created_at)`,
  ).run(row)
  return toRoom(row)
}

export function updateRoom(
  db: Db,
  id: string,
  patch: {
    name?: string | undefined
    chatEnabled?: boolean | undefined
    voiceEnabled?: boolean | undefined
  },
): Room | undefined {
  if (patch.name !== undefined) {
    db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(patch.name, id)
  }
  if (patch.chatEnabled !== undefined) {
    db.prepare('UPDATE rooms SET chat_enabled = ? WHERE id = ?').run(patch.chatEnabled ? 1 : 0, id)
  }
  if (patch.voiceEnabled !== undefined) {
    db.prepare('UPDATE rooms SET voice_enabled = ? WHERE id = ?').run(
      patch.voiceEnabled ? 1 : 0,
      id,
    )
  }
  return getRoom(db, id)
}

/**
 * Moves a room to `position` (clamped) within its channel and renumbers the
 * channel's rooms 0..n-1. Returns the rooms whose position changed.
 */
export function moveRoom(db: Db, room: Room, position: number): Room[] {
  const others = listRooms(db, room.channelId).filter((other) => other.id !== room.id)
  const index = Math.max(0, Math.min(position, others.length))
  const ordered = [...others.slice(0, index), room, ...others.slice(index)]
  const update = db.prepare('UPDATE rooms SET position = ? WHERE id = ?')
  const changed: Room[] = []
  ordered.forEach((each, newPosition) => {
    if (each.position === newPosition) return
    update.run(newPosition, each.id)
    changed.push({ ...each, position: newPosition })
  })
  return changed
}

/** Deletes the room and (via ON DELETE CASCADE) its messages. */
export function deleteRoom(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM rooms WHERE id = ?').run(id).changes === 1
}
