import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'
import { createRoom } from './rooms.ts'
import { toUser, type User, type UserRow } from './users.ts'
import { toWorkProfile, type WorkProfile, type WorkProfileRow } from './workProfiles.ts'

export type ChannelRole = 'owner' | 'admin' | 'manager' | 'member'

/** Who may create invite links: admins and the owner, or every member. */
export type InvitePolicy = 'admins' | 'everyone'

export type Channel = {
  id: string
  name: string
  /** 1 to 3 letters or digits for the dock; derived from the name unless set. */
  initials: string
  /** True when `initials` was set explicitly rather than derived from the name. */
  customInitials: boolean
  color: string
  /** The channel's own icon (`/api/channels/:id/icon?v=…`), or null for its colour tile. */
  iconUrl: string | null
  invitePolicy: InvitePolicy
  /** Seconds a member waits between messages in a room; 0 is off. Managers and up never wait. */
  slowModeSeconds: number
  /** The channel shows Calendar (off until an admin turns it on). */
  calendarEnabled: boolean
  /** The channel shows Tasks (off until an admin turns it on). */
  tasksEnabled: boolean
  /** What the channel is for; it set the channel's first settings. */
  kind: ChannelKind
  /** Special-day themes and big emoji-only messages. */
  funEnabled: boolean
  createdAt: string
}

/** A channel as seen by one of its members: their role in it. */
export type MyChannel = Channel & { role: ChannelRole }

/**
 * `voiceMuted`: a manager closed their mic in this channel's calls. `timedOutUntil`: they may only
 * read and listen until then (null when not timed out, or no longer).
 */
export type ChannelMember = User & {
  role: ChannelRole
  joinedAt: string
  voiceMuted: boolean
  timedOutUntil: string | null
  /** In a Work channel only, once they filled it in: their real name, role and time zone. */
  work?: WorkProfile
}

export const CHANNEL_KINDS = ['work', 'friends'] as const
export type ChannelKind = (typeof CHANNEL_KINDS)[number]

/** The settings a new channel of each kind starts with; each stays an admin's switch. */
export const KIND_DEFAULTS: Record<
  ChannelKind,
  {
    invitePolicy: InvitePolicy
    calendarEnabled: boolean
    tasksEnabled: boolean
    funEnabled: boolean
  }
> = {
  work: { invitePolicy: 'admins', calendarEnabled: true, tasksEnabled: true, funEnabled: false },
  friends: {
    invitePolicy: 'everyone',
    calendarEnabled: true,
    tasksEnabled: false,
    funEnabled: true,
  },
}

type ChannelRow = {
  id: string
  name: string
  initials: string | null
  color: string
  icon_key: string | null
  icon_mime: string | null
  invite_policy: InvitePolicy
  slow_mode_seconds: number
  calendar_enabled: number
  tasks_enabled: number
  kind: ChannelKind
  fun_enabled: number
  created_at: number
}

/** First letter or digit of up to two words, upper-cased: "My channel" → "MC". */
export function deriveInitials(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? []
  const initials = words
    .slice(0, 2)
    .map((word) => [...word][0] ?? '')
    .join('')
  return initials ? initials.toUpperCase() : '#'
}

const toChannel = (row: ChannelRow): Channel => ({
  id: row.id,
  name: row.name,
  initials: row.initials ?? deriveInitials(row.name),
  customInitials: row.initials !== null,
  color: row.color,
  iconUrl: row.icon_key ? iconUrl(row.id, row.icon_key) : null,
  invitePolicy: row.invite_policy,
  slowModeSeconds: row.slow_mode_seconds,
  calendarEnabled: row.calendar_enabled === 1,
  tasksEnabled: row.tasks_enabled === 1,
  kind: row.kind,
  funEnabled: row.fun_enabled === 1,
  createdAt: toIso(row.created_at),
})

/** The icon's address; `v` (the key's last part) changes with every upload, so it may be cached. */
export const iconUrl = (channelId: string, key: string) =>
  `/api/channels/${encodeURIComponent(channelId)}/icon?v=${encodeURIComponent(key.split('/').pop() ?? '')}`

/** Where a channel's icon is kept in file storage, with its type; undefined when it has none. */
export function getChannelIcon(db: Db, id: string): { key: string; mime: string } | undefined {
  const row = db
    .prepare<[string], { icon_key: string | null; icon_mime: string | null }>(
      'SELECT icon_key, icon_mime FROM channels WHERE id = ?',
    )
    .get(id)
  return row?.icon_key && row.icon_mime ? { key: row.icon_key, mime: row.icon_mime } : undefined
}

/** Sets or clears the channel's icon; returns the key it replaced, to delete from storage. */
export function setChannelIcon(
  db: Db,
  id: string,
  icon: { key: string; mime: string } | null,
): string | null {
  const previous = getChannelIcon(db, id)?.key ?? null
  db.prepare('UPDATE channels SET icon_key = ?, icon_mime = ? WHERE id = ?').run(
    icon?.key ?? null,
    icon?.mime ?? null,
    id,
  )
  return previous
}

export function getChannel(db: Db, id: string): Channel | undefined {
  const row = db.prepare<[string], ChannelRow>('SELECT * FROM channels WHERE id = ?').get(id)
  return row && toChannel(row)
}

export function countChannels(db: Db): number {
  return db.prepare<[], { n: number }>('SELECT count(*) AS n FROM channels').get()?.n ?? 0
}

/** The oldest channel nobody has joined yet (the bootstrap channel on a fresh install). */
export function findEmptyChannel(db: Db): Channel | undefined {
  const row = db
    .prepare<[], ChannelRow>(
      `SELECT * FROM channels c
       WHERE NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id)
       ORDER BY created_at, id LIMIT 1`,
    )
    .get()
  return row && toChannel(row)
}

export function createChannel(
  db: Db,
  input: { name: string; initials: string | null; color: string; kind?: ChannelKind },
): Channel {
  const row: ChannelRow = {
    id: newId(),
    name: input.name,
    initials: input.initials,
    color: input.color,
    icon_key: null,
    icon_mime: null,
    invite_policy: 'admins',
    slow_mode_seconds: 0,
    calendar_enabled: 0,
    tasks_enabled: 0,
    kind: 'friends',
    fun_enabled: 1,
    created_at: Date.now(),
  }
  if (input.kind) {
    const defaults = KIND_DEFAULTS[input.kind]
    row.kind = input.kind
    row.invite_policy = defaults.invitePolicy
    row.calendar_enabled = defaults.calendarEnabled ? 1 : 0
    row.tasks_enabled = defaults.tasksEnabled ? 1 : 0
    row.fun_enabled = defaults.funEnabled ? 1 : 0
  }
  db.prepare(
    `INSERT INTO channels (id, name, initials, color, invite_policy, calendar_enabled,
       tasks_enabled, kind, fun_enabled, created_at)
     VALUES (@id, @name, @initials, @color, @invite_policy, @calendar_enabled, @tasks_enabled,
       @kind, @fun_enabled, @created_at)`,
  ).run(row)
  return toChannel(row)
}

export function updateChannel(
  db: Db,
  id: string,
  patch: {
    name?: string | undefined
    initials?: string | null | undefined
    color?: string | undefined
    invitePolicy?: InvitePolicy | undefined
    slowModeSeconds?: number | undefined
    calendarEnabled?: boolean | undefined
    tasksEnabled?: boolean | undefined
    kind?: ChannelKind | undefined
    funEnabled?: boolean | undefined
  },
): Channel | undefined {
  if (patch.kind !== undefined) {
    db.prepare('UPDATE channels SET kind = ? WHERE id = ?').run(patch.kind, id)
  }
  if (patch.funEnabled !== undefined) {
    db.prepare('UPDATE channels SET fun_enabled = ? WHERE id = ?').run(patch.funEnabled ? 1 : 0, id)
  }
  if (patch.name !== undefined) {
    db.prepare('UPDATE channels SET name = ? WHERE id = ?').run(patch.name, id)
  }
  if (patch.initials !== undefined) {
    db.prepare('UPDATE channels SET initials = ? WHERE id = ?').run(patch.initials, id)
  }
  if (patch.color !== undefined) {
    db.prepare('UPDATE channels SET color = ? WHERE id = ?').run(patch.color, id)
  }
  if (patch.invitePolicy !== undefined) {
    db.prepare('UPDATE channels SET invite_policy = ? WHERE id = ?').run(patch.invitePolicy, id)
  }
  if (patch.slowModeSeconds !== undefined) {
    db.prepare('UPDATE channels SET slow_mode_seconds = ? WHERE id = ?').run(
      patch.slowModeSeconds,
      id,
    )
  }
  if (patch.calendarEnabled !== undefined) {
    db.prepare('UPDATE channels SET calendar_enabled = ? WHERE id = ?').run(
      patch.calendarEnabled ? 1 : 0,
      id,
    )
  }
  if (patch.tasksEnabled !== undefined) {
    db.prepare('UPDATE channels SET tasks_enabled = ? WHERE id = ?').run(
      patch.tasksEnabled ? 1 : 0,
      id,
    )
  }
  return getChannel(db, id)
}

/** Deletes the channel and (via ON DELETE CASCADE) its members, rooms, messages and invites. */
export function deleteChannel(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM channels WHERE id = ?').run(id).changes === 1
}

// Memberships

/** The user's channels in their dock order. */
export function listMyChannels(db: Db, userId: string): MyChannel[] {
  return db
    .prepare<[string], ChannelRow & { role: ChannelRole }>(
      `SELECT c.*, m.role FROM channel_members m
       JOIN channels c ON c.id = m.channel_id
       WHERE m.user_id = ?
       ORDER BY m.position, m.joined_at, c.id`,
    )
    .all(userId)
    .map((row) => ({ ...toChannel(row), role: row.role }))
}

export function getRole(db: Db, channelId: string, userId: string): ChannelRole | undefined {
  return db
    .prepare<[string, string], { role: ChannelRole }>(
      'SELECT role FROM channel_members WHERE channel_id = ? AND user_id = ?',
    )
    .get(channelId, userId)?.role
}

export function countMembers(db: Db, channelId: string): number {
  return (
    db
      .prepare<[string], { n: number }>(
        'SELECT count(*) AS n FROM channel_members WHERE channel_id = ?',
      )
      .get(channelId)?.n ?? 0
  )
}

type MemberRow = UserRow &
  WorkProfileRow & {
    channel_kind: ChannelKind
    member_role: ChannelRole
    joined_at: number
    voice_muted: number
    timed_out_until: number | null
  }

const MEMBER_SELECT = `SELECT u.*, m.role AS member_role, m.joined_at, m.voice_muted, m.timed_out_until,
  c.kind AS channel_kind
  FROM channel_members m JOIN users u ON u.id = m.user_id JOIN channels c ON c.id = m.channel_id`

/** A member's work profile, shown in Work channels only. */
const workOf = (row: MemberRow) => {
  const work = row.channel_kind === 'work' ? toWorkProfile(row) : null
  return work ? { work } : {}
}

const toMember = (row: MemberRow): ChannelMember => ({
  ...toUser(row),
  role: row.member_role,
  joinedAt: toIso(row.joined_at),
  voiceMuted: row.voice_muted === 1,
  timedOutUntil:
    row.timed_out_until !== null && row.timed_out_until > Date.now()
      ? toIso(row.timed_out_until)
      : null,
  ...workOf(row),
})

export function listMembers(db: Db, channelId: string): ChannelMember[] {
  return db
    .prepare<[string], MemberRow>(
      `${MEMBER_SELECT} WHERE m.channel_id = ? ORDER BY m.joined_at, u.id`,
    )
    .all(channelId)
    .map(toMember)
}

export function getMember(db: Db, channelId: string, userId: string): ChannelMember | undefined {
  const row = db
    .prepare<[string, string], MemberRow>(
      `${MEMBER_SELECT} WHERE m.channel_id = ? AND m.user_id = ?`,
    )
    .get(channelId, userId)
  return row && toMember(row)
}

export function memberIds(db: Db, channelId: string): string[] {
  return db
    .prepare<[string], { user_id: string }>(
      'SELECT user_id FROM channel_members WHERE channel_id = ?',
    )
    .all(channelId)
    .map((row) => row.user_id)
}

/** Everyone who shares at least one channel with the user, the user included. */
export function contactIds(db: Db, userId: string): string[] {
  return db
    .prepare<{ userId: string }, { user_id: string }>(
      `SELECT DISTINCT other.user_id FROM channel_members mine
       JOIN channel_members other ON other.channel_id = mine.channel_id
       WHERE mine.user_id = @userId
       UNION SELECT @userId`,
    )
    .all({ userId })
    .map((row) => row.user_id)
}

/** True when the two people are members of at least one channel together. */
export function sharesChannel(db: Db, userId: string, otherId: string): boolean {
  return (
    db
      .prepare<[string, string], { one: number }>(
        `SELECT 1 AS one FROM channel_members mine
         JOIN channel_members other ON other.channel_id = mine.channel_id
         WHERE mine.user_id = ? AND other.user_id = ? LIMIT 1`,
      )
      .get(userId, otherId) !== undefined
  )
}

/** Adds the user at the end of their dock. */
export function addMember(db: Db, channelId: string, userId: string, role: ChannelRole) {
  const position =
    (db
      .prepare<[string], { p: number | null }>(
        'SELECT max(position) AS p FROM channel_members WHERE user_id = ?',
      )
      .get(userId)?.p ?? -1) + 1
  db.prepare(
    `INSERT INTO channel_members (channel_id, user_id, role, position, joined_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(channelId, userId, role, position, Date.now())
}

export function setRole(db: Db, channelId: string, userId: string, role: ChannelRole) {
  db.prepare('UPDATE channel_members SET role = ? WHERE channel_id = ? AND user_id = ?').run(
    role,
    channelId,
    userId,
  )
}

/** Closes or opens the member's mic in the channel's calls. */
export function setVoiceMuted(db: Db, channelId: string, userId: string, muted: boolean) {
  db.prepare('UPDATE channel_members SET voice_muted = ? WHERE channel_id = ? AND user_id = ?').run(
    muted ? 1 : 0,
    channelId,
    userId,
  )
}

/** Read and listen only until `until` (ms); null ends a time-out. */
export function setTimedOutUntil(db: Db, channelId: string, userId: string, until: number | null) {
  db.prepare(
    'UPDATE channel_members SET timed_out_until = ? WHERE channel_id = ? AND user_id = ?',
  ).run(until, channelId, userId)
}

/** The channels where the user is the owner. */
export function ownedChannelIds(db: Db, userId: string): string[] {
  return db
    .prepare<[string], { channel_id: string }>(
      "SELECT channel_id FROM channel_members WHERE user_id = ? AND role = 'owner'",
    )
    .all(userId)
    .map((row) => row.channel_id)
}

/** The user's channel ids, in no particular order. */
export function channelIdsOf(db: Db, userId: string): string[] {
  return db
    .prepare<[string], { channel_id: string }>(
      'SELECT channel_id FROM channel_members WHERE user_id = ?',
    )
    .all(userId)
    .map((row) => row.channel_id)
}

/**
 * Who takes a channel over when its owner's account goes: the highest role, then the longest
 * there. Undefined when nobody else is in it.
 */
export function successorOf(db: Db, channelId: string, ownerId: string): string | undefined {
  return db
    .prepare<[string, string], { user_id: string }>(
      `SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?
       ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, joined_at, user_id
       LIMIT 1`,
    )
    .get(channelId, ownerId)?.user_id
}

export function removeMember(db: Db, channelId: string, userId: string): boolean {
  return (
    db
      .prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?')
      .run(channelId, userId).changes === 1
  )
}

/** Rewrites the user's dock order; `channelIds` must be exactly their channels. */
export function setDockOrder(db: Db, userId: string, channelIds: string[]) {
  const update = db.prepare(
    'UPDATE channel_members SET position = ? WHERE channel_id = ? AND user_id = ?',
  )
  channelIds.forEach((channelId, position) => {
    update.run(position, channelId, userId)
  })
}

export const DEFAULT_ROOM_NAME = 'Lounge'

/** A new channel with its first room, so it is usable right away. */
export function createChannelWithLounge(
  db: Db,
  input: { name: string; initials: string | null; color: string; kind?: ChannelKind },
): Channel {
  const channel = createChannel(db, input)
  createRoom(db, channel.id, DEFAULT_ROOM_NAME)
  return channel
}
