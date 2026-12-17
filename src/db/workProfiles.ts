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
}

export type WorkProfileRow = {
  work_first_name: string | null
  work_last_name: string | null
  work_role: string | null
  work_time_zone: string | null
}

/** The profile in a row, or null when the person has not filled it in. */
export function toWorkProfile(row: WorkProfileRow): WorkProfile | null {
  if (row.work_first_name === null || row.work_last_name === null) return null
  return {
    firstName: row.work_first_name,
    lastName: row.work_last_name,
    role: row.work_role,
    timeZone: row.work_time_zone,
  }
}

export function getWorkProfile(db: Db, userId: string): WorkProfile | null {
  const row = db
    .prepare<[string], WorkProfileRow>(
      'SELECT work_first_name, work_last_name, work_role, work_time_zone FROM users WHERE id = ?',
    )
    .get(userId)
  return row ? toWorkProfile(row) : null
}

export function setWorkProfile(db: Db, userId: string, profile: WorkProfile) {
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
