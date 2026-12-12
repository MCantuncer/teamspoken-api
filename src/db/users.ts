import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'

export type User = {
  id: string
  nickname: string
  color: string
  /** Their photo (`/api/users/:id/avatar?v=…`), or null for their portrait tile. */
  avatarUrl: string | null
  /** Picks the portrait tile's light: 0 is the one drawn from the id, others a chosen reroll. */
  avatarSeed: number
  createdAt: string
}

export type UserRow = {
  id: string
  nickname: string
  color: string
  avatar_key: string | null
  avatar_seed: number
  held_at: number | null
  created_at: number
}

/** The photo's address; `v` (the key's last part) changes with every upload, so it may be cached. */
export const avatarUrl = (userId: string, key: string) =>
  `/api/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(key.split('/').pop() ?? '')}`

/**
 * A person as others see them. While an account is on hold (a report is being reviewed) its photo
 * is not shown: everyone sees the portrait tile until a site admin decides.
 */
export const toUser = (row: UserRow): User => ({
  id: row.id,
  nickname: row.nickname,
  color: row.color,
  avatarUrl: row.avatar_key && row.held_at === null ? avatarUrl(row.id, row.avatar_key) : null,
  avatarSeed: row.avatar_seed,
  createdAt: toIso(row.created_at),
})

/** Key for finding people by nickname, ignoring case and width (nicknames are not unique). */
export const nicknameKey = (nickname: string) => nickname.normalize('NFKC').toLowerCase()

export function getUser(db: Db, id: string): User | undefined {
  const row = db.prepare<[string], UserRow>('SELECT * FROM users WHERE id = ?').get(id)
  return row && toUser(row)
}

/**
 * The account with this email or, failing that, everyone with this nickname (case and width do
 * not matter), oldest first. Nicknames are not unique, so one can name several people.
 */
export function findUsersByName(db: Db, name: string): (User & { email: string | null })[] {
  type Row = UserRow & { email: string | null }
  const byEmail = db
    .prepare<[string], Row>('SELECT * FROM users WHERE email_key = ?')
    .all(emailKey(name))
  const rows = byEmail.length
    ? byEmail
    : db
        .prepare<[string], Row>(
          'SELECT * FROM users WHERE nickname_key = ? ORDER BY created_at, id',
        )
        .all(nicknameKey(name.trim()))
  return rows.map((row) => ({ ...toUser(row), email: row.email }))
}

/** Everyone, as `nickname (email)`, oldest account first. */
export function listPeople(db: Db): string[] {
  return db
    .prepare<[], { nickname: string; email: string | null }>(
      'SELECT nickname, email FROM users ORDER BY created_at, id',
    )
    .all()
    .map((row) => (row.email ? `${row.nickname} (${row.email})` : row.nickname))
}

export function countUsers(db: Db): number {
  return db.prepare<[], { n: number }>('SELECT count(*) AS n FROM users').get()?.n ?? 0
}

/** Accounts made at or after `since` (ms). */
export function countUsersSince(db: Db, since: number): number {
  return (
    db
      .prepare<[number], { n: number }>('SELECT count(*) AS n FROM users WHERE created_at >= ?')
      .get(since)?.n ?? 0
  )
}

export function createUser(db: Db, input: { nickname: string; color: string }): User {
  const row: UserRow = {
    id: newId(),
    nickname: input.nickname,
    color: input.color,
    avatar_key: null,
    avatar_seed: 0,
    held_at: null,
    created_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO users (id, nickname, nickname_key, color, created_at)
     VALUES (@id, @nickname, @key, @color, @created_at)`,
  ).run({ ...row, key: nicknameKey(row.nickname) })
  // The first account of an instance (or the first after every admin is gone) runs it.
  db.prepare(
    'UPDATE users SET site_admin = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE site_admin = 1)',
  ).run(row.id)
  return toUser(row)
}

export function updateUser(
  db: Db,
  id: string,
  patch: {
    nickname?: string | undefined
    color?: string | undefined
    avatarSeed?: number | undefined
  },
): User | undefined {
  if (patch.nickname !== undefined) {
    db.prepare('UPDATE users SET nickname = ?, nickname_key = ? WHERE id = ?').run(
      patch.nickname,
      nicknameKey(patch.nickname),
      id,
    )
  }
  if (patch.color !== undefined) {
    db.prepare('UPDATE users SET color = ? WHERE id = ?').run(patch.color, id)
  }
  if (patch.avatarSeed !== undefined) {
    db.prepare('UPDATE users SET avatar_seed = ? WHERE id = ?').run(patch.avatarSeed, id)
  }
  return getUser(db, id)
}

/** Where a person's photo is kept in file storage, with its type and hold; undefined: no photo. */
export function getAvatar(
  db: Db,
  userId: string,
): { key: string; mime: string; held: boolean } | undefined {
  const row = db
    .prepare<
      [string],
      { avatar_key: string | null; avatar_mime: string | null; held_at: number | null }
    >('SELECT avatar_key, avatar_mime, held_at FROM users WHERE id = ?')
    .get(userId)
  return row?.avatar_key && row.avatar_mime
    ? { key: row.avatar_key, mime: row.avatar_mime, held: row.held_at !== null }
    : undefined
}

/** Sets or clears the person's photo; returns the key it replaced, to delete from storage. */
export function setAvatar(
  db: Db,
  userId: string,
  avatar: { key: string; mime: string } | null,
): string | null {
  const previous = getAvatar(db, userId)?.key ?? null
  db.prepare('UPDATE users SET avatar_key = ?, avatar_mime = ? WHERE id = ?').run(
    avatar?.key ?? null,
    avatar?.mime ?? null,
    userId,
  )
  return previous
}

/** Key used for case-insensitive email uniqueness. */
export const emailKey = (email: string) => email.trim().toLowerCase()

/** Wrong passwords in a row that lock an account for a while. */
export const LOGIN_FAILURES_BEFORE_LOCK = 10
export const LOGIN_LOCK_MS = 15 * 60 * 1000

type LoginRow = {
  id: string
  email: string | null
  password_hash: string | null
  locked_until: number | null
}

/** What a login needs to know about the account with this email. */
export function findLogin(db: Db, email: string) {
  const row = db
    .prepare<[string], LoginRow>(
      'SELECT id, email, password_hash, locked_until FROM users WHERE email_key = ?',
    )
    .get(emailKey(email))
  if (!row) return undefined
  return {
    userId: row.id,
    email: row.email ?? '',
    passwordHash: row.password_hash,
    lockedUntil:
      row.locked_until !== null && row.locked_until > Date.now() ? row.locked_until : null,
  }
}

/**
 * The account's login: its email (null before it has one), whether it is confirmed, whether there is
 * a password; and whether it is a site admin.
 */
export function getAccount(db: Db, userId: string) {
  const row = db
    .prepare<
      [string],
      {
        email: string | null
        email_verified_at: number | null
        password_hash: string | null
        site_admin: number
        held_at: number | null
      }
    >('SELECT email, email_verified_at, password_hash, site_admin, held_at FROM users WHERE id = ?')
    .get(userId)
  return {
    email: row?.email ?? null,
    emailVerified: row?.email_verified_at != null,
    hasPassword: Boolean(row?.password_hash),
    siteAdmin: row?.site_admin === 1,
    /** On hold while a site admin reviews reports: reads and listens only. */
    onHold: row?.held_at != null,
  }
}

export function getPasswordHash(db: Db, userId: string): string | null {
  return (
    db
      .prepare<[string], { password_hash: string | null }>(
        'SELECT password_hash FROM users WHERE id = ?',
      )
      .get(userId)?.password_hash ?? null
  )
}

export function isEmailTaken(db: Db, email: string, exceptUserId?: string): boolean {
  const row = db
    .prepare<[string], { id: string }>('SELECT id FROM users WHERE email_key = ?')
    .get(emailKey(email))
  return row !== undefined && row.id !== exceptUserId
}

/** Sets a new, not yet confirmed, email. */
export function setEmail(db: Db, userId: string, email: string) {
  db.prepare(
    'UPDATE users SET email = ?, email_key = ?, email_verified_at = NULL WHERE id = ?',
  ).run(email, emailKey(email), userId)
}

/** Marks the email confirmed if it is still `key`; true when it now is. */
export function markEmailVerified(db: Db, userId: string, key: string): boolean {
  const result = db
    .prepare(
      'UPDATE users SET email_verified_at = coalesce(email_verified_at, ?) WHERE id = ? AND email_key = ?',
    )
    .run(Date.now(), userId, key)
  return result.changes > 0
}

/** Sets the password and clears any failed logins or lock. */
export function setPasswordHash(db: Db, userId: string, hash: string) {
  db.prepare(
    'UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?',
  ).run(hash, userId)
}

/** Counts a wrong password; the tenth in a row locks the account for 15 minutes and starts over. */
export function recordFailedLogin(db: Db, userId: string) {
  db.prepare(
    `UPDATE users SET
       failed_logins = CASE WHEN failed_logins + 1 >= @limit THEN 0 ELSE failed_logins + 1 END,
       locked_until = CASE WHEN failed_logins + 1 >= @limit THEN @until ELSE locked_until END
     WHERE id = @id`,
  ).run({ id: userId, limit: LOGIN_FAILURES_BEFORE_LOCK, until: Date.now() + LOGIN_LOCK_MS })
}

export function clearFailedLogins(db: Db, userId: string) {
  db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(userId)
}

// Site admins

export function isSiteAdmin(db: Db, userId: string): boolean {
  return (
    db
      .prepare<[string], { site_admin: number }>('SELECT site_admin FROM users WHERE id = ?')
      .get(userId)?.site_admin === 1
  )
}

export function countSiteAdmins(db: Db): number {
  return (
    db.prepare<[], { n: number }>('SELECT count(*) AS n FROM users WHERE site_admin = 1').get()
      ?.n ?? 0
  )
}

export function setSiteAdmin(db: Db, userId: string, admin: boolean) {
  db.prepare('UPDATE users SET site_admin = ? WHERE id = ?').run(admin ? 1 : 0, userId)
}

/** Everyone, as the Admin page lists them. */
export type AdminUser = User & {
  email: string | null
  emailVerified: boolean
  siteAdmin: boolean
  onHold: boolean
  channels: number
}

type AdminUserRow = UserRow & {
  email: string | null
  email_verified_at: number | null
  site_admin: number
  channels: number
}

const toAdminUser = (row: AdminUserRow): AdminUser => ({
  ...toUser(row),
  // Site admins see the photo even while the account is on hold: it may be what was reported.
  avatarUrl: row.avatar_key ? avatarUrl(row.id, row.avatar_key) : null,
  email: row.email,
  emailVerified: row.email_verified_at !== null,
  siteAdmin: row.site_admin === 1,
  onHold: row.held_at !== null,
  channels: row.channels,
})

const ADMIN_USER_SELECT = `SELECT u.*,
  (SELECT count(*) FROM channel_members m WHERE m.user_id = u.id) AS channels
  FROM users u`

/** Every account, oldest first. */
export function listAdminUsers(db: Db): AdminUser[] {
  return db
    .prepare<[], AdminUserRow>(`${ADMIN_USER_SELECT} ORDER BY u.created_at, u.id`)
    .all()
    .map(toAdminUser)
}

export function getAdminUser(db: Db, userId: string): AdminUser | undefined {
  const row = db.prepare<[string], AdminUserRow>(`${ADMIN_USER_SELECT} WHERE u.id = ?`).get(userId)
  return row && toAdminUser(row)
}

/** Deletes the account; its sessions, links, memberships and messages go with it (cascade). */
export function deleteUser(db: Db, userId: string): boolean {
  return db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes === 1
}

/** When the account was put on hold (ms), or null. On hold: it reads and listens, nothing more. */
export function heldAt(db: Db, userId: string): number | null {
  return (
    db
      .prepare<[string], { held_at: number | null }>('SELECT held_at FROM users WHERE id = ?')
      .get(userId)?.held_at ?? null
  )
}

/** Puts the account on hold, or lifts it. Returns true when that changed anything. */
export function setHeld(db: Db, userId: string, held: boolean): boolean {
  const sql = held
    ? 'UPDATE users SET held_at = ? WHERE id = ? AND held_at IS NULL'
    : 'UPDATE users SET held_at = NULL WHERE id = ? AND held_at IS NOT NULL'
  const result = held ? db.prepare(sql).run(Date.now(), userId) : db.prepare(sql).run(userId)
  return result.changes === 1
}

/** When the account was made (ms). */
export function createdAtOf(db: Db, userId: string): number | null {
  return (
    db
      .prepare<[string], { created_at: number }>('SELECT created_at FROM users WHERE id = ?')
      .get(userId)?.created_at ?? null
  )
}

/** The email of an account removed for abuse cannot sign up or be added again. */
export function banEmail(db: Db, email: string, by: string) {
  db.prepare(
    'INSERT INTO banned_emails (email_key, banned_at, banned_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
  ).run(emailKey(email), Date.now(), by)
}

export function isEmailBanned(db: Db, email: string): boolean {
  return (
    db
      .prepare<[string], { one: number }>('SELECT 1 AS one FROM banned_emails WHERE email_key = ?')
      .get(emailKey(email)) !== undefined
  )
}

export function siteAdminIds(db: Db): string[] {
  return db
    .prepare<[], { id: string }>('SELECT id FROM users WHERE site_admin = 1')
    .all()
    .map((row) => row.id)
}
