import { randomBytes } from 'node:crypto'
import type { Db } from './database.ts'
import { toIso, toIsoOrNull } from './ids.ts'

export type InviteRow = {
  code: string
  channel_id: string
  created_by: string | null
  max_uses: number
  uses: number
  expires_at: number | null
  revoked: number
  created_at: number
}

export type Invite = {
  code: string
  channelId: string
  createdBy: string | null
  maxUses: number
  uses: number
  expiresAt: string | null
  createdAt: string
}

const toInvite = (row: InviteRow): Invite => ({
  code: row.code,
  channelId: row.channel_id,
  createdBy: row.created_by,
  maxUses: row.max_uses,
  uses: row.uses,
  expiresAt: toIsoOrNull(row.expires_at),
  createdAt: toIso(row.created_at),
})

/** 128-bit random, URL-safe invite code. */
const newInviteCode = () => randomBytes(16).toString('base64url')

export function createInvite(
  db: Db,
  input: { channelId: string; createdBy: string | null; maxUses: number; expiresAt: number | null },
): string {
  const code = newInviteCode()
  db.prepare(
    `INSERT INTO invites (code, channel_id, created_by, max_uses, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(code, input.channelId, input.createdBy, input.maxUses, input.expiresAt, Date.now())
  return code
}

const USABLE = 'revoked = 0 AND uses < max_uses AND (expires_at IS NULL OR expires_at > @now)'

/** Returns the invite whatever its state (used, expired or revoked included). */
export function findInvite(db: Db, code: string): InviteRow | undefined {
  return db.prepare<[string], InviteRow>('SELECT * FROM invites WHERE code = ?').get(code)
}

/** Returns the invite if it exists, is not revoked or expired, and has uses left. */
export function findUsableInvite(db: Db, code: string): InviteRow | undefined {
  return db
    .prepare<{ code: string; now: number }, InviteRow>(
      `SELECT * FROM invites WHERE code = @code AND ${USABLE}`,
    )
    .get({ code, now: Date.now() })
}

/** Atomically consumes one use; returns the invite's channel id, or undefined if not usable. */
export function consumeInvite(db: Db, code: string): string | undefined {
  return db
    .prepare<{ code: string; now: number }, { channel_id: string }>(
      `UPDATE invites SET uses = uses + 1 WHERE code = @code AND ${USABLE} RETURNING channel_id`,
    )
    .get({ code, now: Date.now() })?.channel_id
}

/** The channel's usable invites, newest first. */
export function listUsableInvites(db: Db, channelId: string): Invite[] {
  return db
    .prepare<{ channelId: string; now: number }, InviteRow>(
      `SELECT * FROM invites WHERE channel_id = @channelId AND ${USABLE}
       ORDER BY created_at DESC, code`,
    )
    .all({ channelId, now: Date.now() })
    .map(toInvite)
}

export function revokeInvite(db: Db, channelId: string, code: string): boolean {
  return (
    db
      .prepare('UPDATE invites SET revoked = 1 WHERE code = ? AND channel_id = ? AND revoked = 0')
      .run(code, channelId).changes === 1
  )
}

/** The usable invite created by the system (no creator) for a channel, used to bootstrap its owner. */
export function findBootstrapInvite(db: Db, channelId: string): InviteRow | undefined {
  return db
    .prepare<{ channelId: string; now: number }, InviteRow>(
      `SELECT * FROM invites WHERE channel_id = @channelId AND created_by IS NULL AND ${USABLE}
       ORDER BY created_at LIMIT 1`,
    )
    .get({ channelId, now: Date.now() })
}
