import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { migrate } from '../src/db/database.ts'

const MIGRATIONS = join(import.meta.dirname, '../src/db/migrations')

/** A database at schema 001 (the single friend group), like an existing install. */
function databaseAt001(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'teamspoken-migrations-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  copyFileSync(join(MIGRATIONS, '001_init.sql'), join(dir, '001_init.sql'))
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  assert.deepEqual(migrate(db, dir), ['001_init.sql'])
  return db
}

test('002 turns the friend group into one channel and keeps everything', async (t) => {
  const db = databaseAt001(t)
  db.exec(`
    INSERT INTO users VALUES ('u1', 'Alice', 'alice', '#111111', 'owner', 1000);
    INSERT INTO users VALUES ('u2', 'Bob', 'bob', '#222222', 'member', 2000);
    INSERT INTO sessions VALUES ('hash', 'u2', 2000, 9999999999999);
    INSERT INTO rooms VALUES ('r1', 'Lounge', 0, 500);
    INSERT INTO rooms VALUES ('r2', 'Games', 1, 600);
    INSERT INTO messages VALUES ('m1', 'r1', 'u1', 'hello', 3000, NULL);
    INSERT INTO messages VALUES ('m2', 'r2', 'u2', 'gg', 4000, 4500);
    INSERT INTO invites VALUES ('code1', 'u1', 5, 1, NULL, 0, 1500);
  `)

  assert.deepEqual(migrate(db, MIGRATIONS), [
    '002_channels.sql',
    '003_sign_in_links.sql',
    '004_room_voice.sql',
    '005_files.sql',
    '006_email_logins.sql',
    '007_upload_quota.sql',
    '008_roles_and_moderation.sql',
    '009_shared_nicknames.sql',
    '010_reports.sql',
    '011_underage_reports.sql',
    '012_channel_settings.sql',
    '013_profile_photos.sql',
    '014_message_extras.sql',
    '015_moderation_tools.sql',
    '016_calendar_tasks_switches.sql',
    '017_meetings.sql',
    '018_meeting_answers.sql',
    '019_meeting_rooms.sql',
    '020_meeting_after.sql',
    '021_meeting_series.sql',
    '022_inbox.sql',
    '023_tasks.sql',
    '024_sprints.sql',
    '025_channel_kind.sql',
    '026_work_profile.sql',
    '027_work_email.sql',
    '028_task_comments.sql',
    '029_task_sources.sql',
    '030_task_views.sql',
    '031_task_epics.sql',
    '032_task_links.sql',
    '033_task_flow.sql',
  ])
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1, 'foreign keys back on')
  assert.deepEqual(db.pragma('foreign_key_check'), [])

  const channels = db.prepare('SELECT * FROM channels').all() as { id: string; name: string }[]
  assert.equal(channels.length, 1)
  const channelId = channels[0]?.id
  assert.equal(channels[0]?.name, 'My channel')

  assert.deepEqual(
    db
      .prepare('SELECT user_id, role, position, joined_at FROM channel_members ORDER BY user_id')
      .all(),
    [
      { user_id: 'u1', role: 'owner', position: 0, joined_at: 1000 },
      { user_id: 'u2', role: 'member', position: 0, joined_at: 2000 },
    ],
  )
  const userColumns = (db.pragma('table_info(users)') as { name: string }[]).map((c) => c.name)
  assert.ok(!userColumns.includes('role'))
  assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(), 1)

  assert.deepEqual(db.prepare('SELECT * FROM rooms ORDER BY position').all(), [
    {
      id: 'r1',
      channel_id: channelId,
      name: 'Lounge',
      position: 0,
      chat_enabled: 1,
      // 004: rooms from before chat-only rooms keep their voice.
      voice_enabled: 1,
      created_at: 500,
      // 019: no room from before belongs to a meeting.
      meeting_id: null,
      closed_at: null,
    },
    {
      id: 'r2',
      channel_id: channelId,
      name: 'Games',
      position: 1,
      chat_enabled: 1,
      voice_enabled: 1,
      created_at: 600,
      meeting_id: null,
      closed_at: null,
    },
  ])
  assert.deepEqual(
    db.prepare('SELECT id, room_id, body, edited_at FROM messages ORDER BY id').all(),
    [
      { id: 'm1', room_id: 'r1', body: 'hello', edited_at: null },
      { id: 'm2', room_id: 'r2', body: 'gg', edited_at: 4500 },
    ],
  )
  assert.deepEqual(db.prepare('SELECT code, channel_id, created_by, uses FROM invites').all(), [
    { code: 'code1', channel_id: channelId, created_by: 'u1', uses: 1 },
  ])

  // Cascades still point at the rebuilt tables.
  db.prepare('DELETE FROM channels').run()
  for (const table of ['rooms', 'messages', 'invites', 'channel_members']) {
    assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0, table)
  }
  assert.equal(db.prepare('SELECT count(*) FROM users').pluck().get(), 2)
})

test('002 on an empty database creates no channel', async (t) => {
  const db = databaseAt001(t)
  migrate(db, MIGRATIONS)
  assert.equal(db.prepare('SELECT count(*) FROM channels').pluck().get(), 0)
})

test('a channel has at most one owner', async (t) => {
  const db = databaseAt001(t)
  migrate(db, MIGRATIONS)
  db.exec(`
    INSERT INTO users (id, nickname, nickname_key, color, created_at) VALUES ('u1', 'Alice', 'alice', '#111111', 1000);
    INSERT INTO users (id, nickname, nickname_key, color, created_at) VALUES ('u2', 'Bob', 'bob', '#222222', 1000);
    INSERT INTO channels (id, name, initials, color, created_at) VALUES ('c1', 'C', NULL, '#333333', 1000);
    INSERT INTO channel_members (channel_id, user_id, role, position, joined_at) VALUES ('c1', 'u1', 'owner', 0, 1000);
  `)
  assert.throws(
    () =>
      db.exec(
        "INSERT INTO channel_members (channel_id, user_id, role, position, joined_at) VALUES ('c1', 'u2', 'owner', 0, 1000)",
      ),
    /UNIQUE/,
  )
})

test('a migration that breaks a foreign key is rolled back', async (t) => {
  const db = databaseAt001(t)
  const dir = mkdtempSync(join(tmpdir(), 'teamspoken-migrations-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    join(dir, '009_bad.sql'),
    "INSERT INTO messages VALUES ('m1', 'no-room', 'no-user', 'x', 1, NULL);",
  )
  assert.throws(() => migrate(db, dir), /foreign key/)
  assert.equal(db.prepare('SELECT count(*) FROM messages').pluck().get(), 0)
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
})

test('006 keeps existing accounts, with no password until they set one', async (t) => {
  const db = databaseAt001(t)
  db.exec("INSERT INTO users VALUES ('u1', 'Alice', 'alice', '#111111', 'owner', 1000)")
  migrate(db, MIGRATIONS)
  assert.deepEqual(
    {
      ...(db
        .prepare('SELECT nickname, password_hash, failed_logins, locked_until FROM users')
        .get() as object),
    },
    { nickname: 'Alice', password_hash: null, failed_logins: 0, locked_until: null },
  )
})

test('009 lets two people share a nickname and keeps every account and its links', async (t) => {
  const db = databaseAt001(t)
  const upTo008 = mkdtempSync(join(tmpdir(), 'teamspoken-migrations-'))
  t.after(() => rmSync(upTo008, { recursive: true, force: true }))
  for (const file of readdirSync(MIGRATIONS).filter((name) => name < '009')) {
    copyFileSync(join(MIGRATIONS, file), join(upTo008, file))
  }
  migrate(db, upTo008)
  db.exec(`
    INSERT INTO users (id, nickname, nickname_key, color, created_at, email, email_key, password_hash, site_admin)
      VALUES ('u1', 'Alice', 'alice', '#111111', 1000, 'a@example.com', 'a@example.com', 'hash', 1);
    INSERT INTO sessions VALUES ('s1', 'u1', 1000, 9999999999999);
  `)
  migrate(db, MIGRATIONS)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.deepEqual(
    db.prepare('SELECT id, nickname, email, password_hash, site_admin FROM users').all(),
    [{ id: 'u1', nickname: 'Alice', email: 'a@example.com', password_hash: 'hash', site_admin: 1 }],
  )
  db.exec(
    "INSERT INTO users (id, nickname, nickname_key, color, created_at) VALUES ('u2', 'ALICE', 'alice', '#222222', 2000)",
  )
  assert.throws(
    () =>
      db.exec(
        "INSERT INTO users (id, nickname, nickname_key, color, created_at, email_key) VALUES ('u3', 'C', 'c', '#333333', 3000, 'a@example.com')",
      ),
    /UNIQUE/,
  )
  // Deleting an account still takes its sessions with it.
  db.exec("DELETE FROM users WHERE id = 'u1'")
  assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(), 0)
})
