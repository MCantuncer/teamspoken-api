import type { Db } from './database.ts'

export function createSession(db: Db, tokenHash: string, userId: string, expiresAt: number) {
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(tokenHash, userId, Date.now(), expiresAt)
}

/** Returns the user id of a live (not expired) session. */
export function findSessionUserId(db: Db, tokenHash: string): string | undefined {
  return db
    .prepare<[string, number], { user_id: string }>(
      'SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?',
    )
    .get(tokenHash, Date.now())?.user_id
}

export function deleteSession(db: Db, tokenHash: string) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
}

export function deleteExpiredSessions(db: Db): number {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now()).changes
}

/** Ends every session of a user except `keepHash` (all of them without it); returns the hashes ended. */
export function deleteOtherSessions(db: Db, userId: string, keepHash = ''): string[] {
  return db
    .prepare<[string, string], { token_hash: string }>(
      'DELETE FROM sessions WHERE user_id = ? AND token_hash != ? RETURNING token_hash',
    )
    .all(userId, keepHash)
    .map((row) => row.token_hash)
}
