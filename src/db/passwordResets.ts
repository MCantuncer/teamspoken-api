import { randomBytes } from 'node:crypto'
import { hashToken } from '../auth/session.ts'
import type { Db } from './database.ts'

/** Long enough to find the email and open it, short enough that an old inbox is no key. */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000
/** At most one email per account in this time, however often "Forgot password" is pressed. */
export const PASSWORD_RESET_GAP_MS = 60 * 1000

/**
 * Makes a one-time reset link token (256-bit; only its hash is stored) that replaces any earlier
 * one for the user, or returns undefined when one was made less than a minute ago.
 */
export function createPasswordReset(db: Db, userId: string): string | undefined {
  const now = Date.now()
  return db.transaction(() => {
    const last = db
      .prepare<[string], { created_at: number }>(
        'SELECT max(created_at) AS created_at FROM password_resets WHERE user_id = ?',
      )
      .get(userId)?.created_at
    if (last && now - last < PASSWORD_RESET_GAP_MS) return undefined
    const token = randomBytes(32).toString('base64url')
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId)
    db.prepare(
      'INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(hashToken(token), userId, now, now + PASSWORD_RESET_TTL_MS)
    return token
  })()
}

/** Atomically uses a reset link up; returns its user id, or undefined if unknown, used or expired. */
export function consumePasswordReset(db: Db, token: string): string | undefined {
  return db
    .prepare<[string, number], { user_id: string }>(
      'DELETE FROM password_resets WHERE token_hash = ? AND expires_at > ? RETURNING user_id',
    )
    .get(hashToken(token), Date.now())?.user_id
}

export const passwordResetUrl = (publicUrl: string, token: string) =>
  `${publicUrl}/reset-password/${encodeURIComponent(token)}`
