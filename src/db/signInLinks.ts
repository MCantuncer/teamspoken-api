import { randomBytes } from 'node:crypto'
import { hashToken } from '../auth/session.ts'
import type { Db } from './database.ts'

/** Long enough to copy the link into a browser or send it to a friend, short enough to forget. */
export const SIGN_IN_LINK_TTL_MS = 15 * 60 * 1000

/**
 * Makes a one-time sign-in link for a user and returns its token (256-bit random; only the hash
 * is stored). A new link replaces any earlier one for the same user, so at most one is live.
 */
export function createSignInLink(db: Db, userId: string, ttlMs = SIGN_IN_LINK_TTL_MS): string {
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  db.transaction(() => {
    db.prepare('DELETE FROM sign_in_links WHERE user_id = ?').run(userId)
    db.prepare(
      'INSERT INTO sign_in_links (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(hashToken(token), userId, now, now + ttlMs)
  })()
  return token
}

/** Atomically uses a link up; returns its user id, or undefined if it is unknown, used or expired. */
export function consumeSignInLink(db: Db, token: string): string | undefined {
  return db
    .prepare<[string, number], { user_id: string }>(
      'DELETE FROM sign_in_links WHERE token_hash = ? AND expires_at > ? RETURNING user_id',
    )
    .get(hashToken(token), Date.now())?.user_id
}

export function deleteExpiredSignInLinks(db: Db): number {
  return db.prepare('DELETE FROM sign_in_links WHERE expires_at <= ?').run(Date.now()).changes
}

export const signInUrl = (publicUrl: string, token: string) =>
  `${publicUrl}/sign-in/${encodeURIComponent(token)}`
