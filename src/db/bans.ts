import type { Db } from './database.ts'
import { toIso } from './ids.ts'
import { avatarUrl } from './users.ts'

/** Someone kept out of a channel: no invite lets them back in until an admin lifts the ban. */
export type ChannelBan = {
  user: { id: string; nickname: string; avatarUrl: string | null; avatarSeed: number }
  bannedBy: { id: string; nickname: string } | null
  bannedAt: string
}

export function banFromChannel(db: Db, channelId: string, userId: string, by: string) {
  db.prepare(
    `INSERT INTO channel_bans (channel_id, user_id, banned_by, banned_at) VALUES (?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run(channelId, userId, by, Date.now())
}

/** Lifts a ban. False when there was none. */
export function unbanFromChannel(db: Db, channelId: string, userId: string): boolean {
  return (
    db
      .prepare('DELETE FROM channel_bans WHERE channel_id = ? AND user_id = ?')
      .run(channelId, userId).changes === 1
  )
}

export function isBannedFrom(db: Db, channelId: string, userId: string): boolean {
  return (
    db
      .prepare<[string, string], { one: number }>(
        'SELECT 1 AS one FROM channel_bans WHERE channel_id = ? AND user_id = ?',
      )
      .get(channelId, userId) !== undefined
  )
}

/** The channel's bans, newest first. */
export function listChannelBans(db: Db, channelId: string): ChannelBan[] {
  type Row = {
    user_id: string
    nickname: string
    avatar_key: string | null
    held_at: number | null
    avatar_seed: number
    banned_by: string | null
    banner_nickname: string | null
    banned_at: number
  }
  return db
    .prepare<[string], Row>(
      `SELECT b.user_id, u.nickname, u.avatar_key, u.held_at, u.avatar_seed,
              b.banned_by, m.nickname AS banner_nickname, b.banned_at
       FROM channel_bans b
       JOIN users u ON u.id = b.user_id
       LEFT JOIN users m ON m.id = b.banned_by
       WHERE b.channel_id = ?
       ORDER BY b.banned_at DESC, b.user_id`,
    )
    .all(channelId)
    .map((row) => ({
      user: {
        id: row.user_id,
        nickname: row.nickname,
        // As everywhere else: a photo is hidden while its owner is on hold.
        avatarUrl:
          row.avatar_key && row.held_at === null ? avatarUrl(row.user_id, row.avatar_key) : null,
        avatarSeed: row.avatar_seed,
      },
      bannedBy:
        row.banned_by && row.banner_nickname
          ? { id: row.banned_by, nickname: row.banner_nickname }
          : null,
      bannedAt: toIso(row.banned_at),
    }))
}
