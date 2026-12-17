import { randomInt } from 'node:crypto'
import { hashToken } from '../auth/session.ts'
import { conflict } from '../errors.ts'
import type { Db } from './database.ts'

/**
 * How a person appears in Work channels: their real name, and their role and time zone when
 * they gave them. Friends channels never see it.
 */
export type WorkProfile = {
  firstName: string
  lastName: string
  role: string | null
  /** An IANA zone such as `Europe/Istanbul`. */
  timeZone: string | null
  /** Confirmed: the sign-in email, or another one whose code was typed back. */
  email: string | null
}

/** What the person fills in; the email is set on its own, through a code. */
export type WorkProfileInput = Omit<WorkProfile, 'email'>

export type WorkProfileRow = {
  work_first_name: string | null
  work_last_name: string | null
  work_role: string | null
  work_time_zone: string | null
  work_email: string | null
}

/** The profile in a row, or null when the person has not filled it in. */
export function toWorkProfile(row: WorkProfileRow): WorkProfile | null {
  if (row.work_first_name === null || row.work_last_name === null) return null
  return {
    firstName: row.work_first_name,
    lastName: row.work_last_name,
    role: row.work_role,
    timeZone: row.work_time_zone,
    email: row.work_email,
  }
}

export function getWorkProfile(db: Db, userId: string): WorkProfile | null {
  const row = db
    .prepare<[string], WorkProfileRow>(
      'SELECT work_first_name, work_last_name, work_role, work_time_zone, work_email FROM users WHERE id = ?',
    )
    .get(userId)
  return row ? toWorkProfile(row) : null
}

export function setWorkProfile(db: Db, userId: string, profile: WorkProfileInput) {
  db.prepare(
    `UPDATE users SET work_first_name = ?, work_last_name = ?, work_role = ?, work_time_zone = ?
     WHERE id = ?`,
  ).run(profile.firstName, profile.lastName, profile.role, profile.timeZone, userId)
}

/** The Work channels a person is in, whose members see their profile. */
export function workChannelIds(db: Db, userId: string): string[] {
  return db
    .prepare<[string], { id: string }>(
      `SELECT c.id FROM channel_members m JOIN channels c ON c.id = m.channel_id
       WHERE m.user_id = ? AND c.kind = 'work'`,
    )
    .all(userId)
    .map((row) => row.id)
}

/** Work channels need a work profile to join or make: a 409 work_profile_required until then. */
export function requireWorkProfile(db: Db, userId: string) {
  if (!getWorkProfile(db, userId)) {
    throw conflict('work_profile_required', 'Fill in your work profile to join a Work channel')
  }
}

/** A code is good for this long, and for this many wrong tries. */
export const WORK_CODE_TTL_MS = 15 * 60 * 1000
export const WORK_CODE_TRIES = 5
/** At most one code a minute, however often "Send again" is pressed. */
export const WORK_CODE_GAP_MS = 60 * 1000

/** Salted with the person, so a stored hash of a 6-digit code says nothing on its own. */
const hashCode = (userId: string, code: string) => hashToken(`${userId}:${code}`)

/** Keeps a confirmed work email, or clears it (null). */
export function setWorkEmail(db: Db, userId: string, email: string | null) {
  db.prepare('UPDATE users SET work_email = ? WHERE id = ?').run(email, userId)
  db.prepare('DELETE FROM work_email_codes WHERE user_id = ?').run(userId)
}

/** Makes `email` the work email of someone with a profile and none yet; true when it did. */
export function adoptWorkEmail(db: Db, userId: string, email: string): boolean {
  return (
    db
      .prepare(
        'UPDATE users SET work_email = ? WHERE id = ? AND work_first_name IS NOT NULL AND work_email IS NULL',
      )
      .run(email, userId).changes > 0
  )
}

/** The address a code went to and is still waiting for, if any. */
export function pendingWorkEmail(db: Db, userId: string): string | null {
  return (
    db
      .prepare<[string, number], { email: string }>(
        'SELECT email FROM work_email_codes WHERE user_id = ? AND expires_at > ?',
      )
      .get(userId, Date.now())?.email ?? null
  )
}

/**
 * A new 6-digit code for `email`, replacing any earlier one, or undefined when one went to the
 * same address under a minute ago.
 */
export function createWorkEmailCode(db: Db, userId: string, email: string): string | undefined {
  const now = Date.now()
  return db.transaction(() => {
    const last = db
      .prepare<[string], { email: string; created_at: number; expires_at: number }>(
        'SELECT email, created_at, expires_at FROM work_email_codes WHERE user_id = ?',
      )
      .get(userId)
    if (
      last &&
      last.email === email &&
      last.expires_at > now &&
      now - last.created_at < WORK_CODE_GAP_MS
    )
      return undefined
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    db.prepare(
      `INSERT INTO work_email_codes (user_id, email, code_hash, tries, created_at, expires_at)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET email = excluded.email, code_hash = excluded.code_hash,
         tries = 0, created_at = excluded.created_at, expires_at = excluded.expires_at`,
    ).run(userId, email, hashCode(userId, code), now, now + WORK_CODE_TTL_MS)
    return code
  })()
}

/**
 * Checks a typed code. Right: the address it confirms (the code is used up). Wrong: `wrong`,
 * or `expired` once it ran out of time or tries (the code is gone then).
 */
export function checkWorkEmailCode(
  db: Db,
  userId: string,
  code: string,
): { email: string } | { problem: 'wrong' | 'expired' } {
  return db.transaction(() => {
    const row = db
      .prepare<[string], { email: string; code_hash: string; tries: number; expires_at: number }>(
        'SELECT email, code_hash, tries, expires_at FROM work_email_codes WHERE user_id = ?',
      )
      .get(userId)
    if (!row || row.expires_at <= Date.now() || row.tries >= WORK_CODE_TRIES) {
      db.prepare('DELETE FROM work_email_codes WHERE user_id = ?').run(userId)
      return { problem: 'expired' as const }
    }
    if (row.code_hash !== hashCode(userId, code)) {
      db.prepare('UPDATE work_email_codes SET tries = tries + 1 WHERE user_id = ?').run(userId)
      return {
        problem: row.tries + 1 >= WORK_CODE_TRIES ? ('expired' as const) : ('wrong' as const),
      }
    }
    db.prepare('DELETE FROM work_email_codes WHERE user_id = ?').run(userId)
    return { email: row.email }
  })()
}
