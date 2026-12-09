import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'

export type Role = 'owner' | 'member'

export type User = {
  id: string
  nickname: string
  color: string
  role: Role
  createdAt: string
}

type UserRow = {
  id: string
  nickname: string
  color: string
  role: Role
  created_at: number
}

const toUser = (row: UserRow): User => ({
  id: row.id,
  nickname: row.nickname,
  color: row.color,
  role: row.role,
  createdAt: toIso(row.created_at),
})

/** Key used for case-insensitive nickname uniqueness. */
export const nicknameKey = (nickname: string) => nickname.normalize('NFKC').toLowerCase()

export function getUser(db: Db, id: string): User | undefined {
  const row = db.prepare<[string], UserRow>('SELECT * FROM users WHERE id = ?').get(id)
  return row && toUser(row)
}

export function listUsers(db: Db): User[] {
  return db.prepare<[], UserRow>('SELECT * FROM users ORDER BY created_at, id').all().map(toUser)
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

export function createUser(db: Db, input: { nickname: string; color: string; role: Role }): User {
  const row: UserRow = {
    id: newId(),
    nickname: input.nickname,
    color: input.color,
    role: input.role,
    created_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO users (id, nickname, nickname_key, color, role, created_at)
     VALUES (@id, @nickname, @key, @color, @role, @created_at)`,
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
