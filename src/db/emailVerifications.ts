import { randomBytes } from 'node:crypto'
import { hashToken } from '../auth/session.ts'
import type { Db } from './database.ts'
import { emailKey } from './users.ts'

/** A day: friends do not always open their mail at once. */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000
/** At most one email per account in this time, however often "Send again" is pressed. */
export const EMAIL_VERIFICATION_GAP_MS = 60 * 1000

/**
 * Makes a one-time "confirm your email" token for `email` (256-bit; only its hash is stored),
 * replacing any earlier one for the user, or returns undefined when one was made under a minute
 * ago for the same address.
 */
export function createEmailVerification(db: Db, userId: string, email: string): string | undefined {
  const now = Date.now()
  const key = emailKey(email)
  return db.transaction(() => {
    const last = db
      .prepare<[string, string], { created_at: number }>(
        'SELECT created_at FROM email_verifications WHERE user_id = ? AND email_key = ?',
      )
      .get(userId, key)?.created_at
    if (last && now - last < EMAIL_VERIFICATION_GAP_MS) return undefined
    const token = randomBytes(32).toString('base64url')
    db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(userId)
    db.prepare(
      `INSERT INTO email_verifications (token_hash, user_id, email_key, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(hashToken(token), userId, key, now, now + EMAIL_VERIFICATION_TTL_MS)
    return token
  })()
}

/** Atomically uses a link up; returns whose and for which address, or undefined. */
export function consumeEmailVerification(db: Db, token: string) {
  const row = db
    .prepare<[string, number], { user_id: string; email_key: string }>(
      'DELETE FROM email_verifications WHERE token_hash = ? AND expires_at > ? RETURNING user_id, email_key',
    )
    .get(hashToken(token), Date.now())
  return row && { userId: row.user_id, emailKey: row.email_key }
}

export const emailVerificationUrl = (publicUrl: string, token: string) =>
  `${publicUrl}/verify-email/${encodeURIComponent(token)}`
