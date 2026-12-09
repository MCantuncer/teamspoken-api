import { randomBytes } from 'node:crypto'
import type { Db } from './database.ts'

export type InviteRow = {
  code: string
  created_by: string | null
  max_uses: number
  uses: number
  expires_at: number | null
  revoked: number
  created_at: number
}

/** 128-bit random, URL-safe invite code. */
const newInviteCode = () => randomBytes(16).toString('base64url')

export function createInvite(
  db: Db,
  input: { createdBy: string | null; maxUses: number; expiresAt: number | null },
): string {
  const code = newInviteCode()
  db.prepare(
    `INSERT INTO invites (code, created_by, max_uses, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(code, input.createdBy, input.maxUses, input.expiresAt, Date.now())
  return code
}

const USABLE = 'revoked = 0 AND uses < max_uses AND (expires_at IS NULL OR expires_at > @now)'

/** Returns the invite if it exists, is not revoked or expired, and has uses left. */
export function findUsableInvite(db: Db, code: string): InviteRow | undefined {
  return db
    .prepare<{ code: string; now: number }, InviteRow>(
      `SELECT * FROM invites WHERE code = @code AND ${USABLE}`,
    )
    .get({ code, now: Date.now() })
}

/** Atomically consumes one use; returns false if the invite is no longer usable. */
export function consumeInvite(db: Db, code: string): boolean {
  return (
    db
      .prepare(`UPDATE invites SET uses = uses + 1 WHERE code = @code AND ${USABLE}`)
      .run({ code, now: Date.now() }).changes === 1
  )
}

/** The usable invite created by the system (no creator), used to bootstrap the owner. */
export function findBootstrapInvite(db: Db): InviteRow | undefined {
  return db
    .prepare<{ now: number }, InviteRow>(
      `SELECT * FROM invites WHERE created_by IS NULL AND ${USABLE} ORDER BY created_at LIMIT 1`,
    )
    .get({ now: Date.now() })
}
