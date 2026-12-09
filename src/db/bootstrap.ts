import type { Db } from './database.ts'
import { createInvite, findBootstrapInvite } from './invites.ts'
import { countRooms, createRoom } from './rooms.ts'
import { deleteExpiredSessions } from './sessions.ts'
import { countUsers } from './users.ts'

export const DEFAULT_ROOM_NAME = 'Lounge'

/**
 * First-start setup. Seeds the default room, and while nobody has joined yet,
 * makes sure a single-use owner invite exists and returns its code.
 */
export function bootstrap(db: Db): { ownerInviteCode: string | null } {
  return db.transaction(() => {
    deleteExpiredSessions(db)
    if (countRooms(db) === 0 && countUsers(db) === 0) createRoom(db, DEFAULT_ROOM_NAME)
    if (countUsers(db) > 0) return { ownerInviteCode: null }
    const existing = findBootstrapInvite(db)
    const code =
      existing?.code ?? createInvite(db, { createdBy: null, maxUses: 1, expiresAt: null })
    return { ownerInviteCode: code }
  })()
}
