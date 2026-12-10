import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'

export type User = {
  id: string
  nickname: string
  color: string
  createdAt: string
}

export type UserRow = {
  id: string
  nickname: string
  color: string
  created_at: number
}

export const toUser = (row: UserRow): User => ({
  id: row.id,
  nickname: row.nickname,
  color: row.color,
  createdAt: toIso(row.created_at),
})

/** Key used for case-insensitive nickname uniqueness. */
export const nicknameKey = (nickname: string) => nickname.normalize('NFKC').toLowerCase()

export function getUser(db: Db, id: string): User | undefined {
  const row = db.prepare<[string], UserRow>('SELECT * FROM users WHERE id = ?').get(id)
  return row && toUser(row)
}

/** The user with this nickname, compared the way uniqueness is (case and width do not matter). */
export function findUserByNickname(db: Db, nickname: string): User | undefined {
  const row = db
    .prepare<[string], UserRow>('SELECT * FROM users WHERE nickname_key = ?')
    .get(nicknameKey(nickname.trim()))
  return row && toUser(row)
}

/** Everyone's nickname, oldest account first. */
export function listNicknames(db: Db): string[] {
  return db
    .prepare<[], { nickname: string }>('SELECT nickname FROM users ORDER BY created_at, id')
    .all()
    .map((row) => row.nickname)
}

export function countUsers(db: Db): number {
  return db.prepare<[], { n: number }>('SELECT count(*) AS n FROM users').get()?.n ?? 0
}

export function isNicknameTaken(db: Db, nickname: string, exceptUserId?: string): boolean {
  const row = db
    .prepare<[string], { id: string }>('SELECT id FROM users WHERE nickname_key = ?')
    .get(nicknameKey(nickname))
  return row !== undefined && row.id !== exceptUserId
}

export function createUser(db: Db, input: { nickname: string; color: string }): User {
  const row: UserRow = {
    id: newId(),
    nickname: input.nickname,
    color: input.color,
    created_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO users (id, nickname, nickname_key, color, created_at)
     VALUES (@id, @nickname, @key, @color, @created_at)`,
  ).run({ ...row, key: nicknameKey(row.nickname) })
  return toUser(row)
}

export function updateUser(
  db: Db,
  id: string,
  patch: { nickname?: string | undefined; color?: string | undefined },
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
  return getUser(db, id)
}
