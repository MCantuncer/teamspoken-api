-- Multi-channel model: a user account belongs to the instance and can be a
-- member of many channels (like Discord servers). Roles move from users to
-- channel_members; rooms and invites now belong to a channel.
--
-- Runs with foreign keys off (see migrate()), so rebuilding rooms does not
-- cascade-delete messages; foreign_key_check runs before commit.

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- 1 to 3 letters or digits shown in the dock; NULL derives them from the name
  initials TEXT,
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE channel_members (
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  -- this member's own dock order (per user, not per channel)
  position INTEGER NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
) STRICT;

CREATE INDEX channel_members_user_id ON channel_members (user_id, position);
-- At most one owner per channel.
CREATE UNIQUE INDEX channel_members_one_owner ON channel_members (channel_id) WHERE role = 'owner';

-- Existing data (the old single friend group) becomes one channel.
INSERT INTO channels (id, name, initials, color, created_at)
SELECT
  lower(hex(randomblob(16))),
  'My channel',
  NULL,
  '#60a5fa',
  coalesce((SELECT min(created_at) FROM users), CAST(strftime('%s', 'now') AS INTEGER) * 1000)
WHERE EXISTS (SELECT 1 FROM users)
  OR EXISTS (SELECT 1 FROM rooms)
  OR EXISTS (SELECT 1 FROM invites);

INSERT INTO channel_members (channel_id, user_id, role, position, joined_at)
SELECT (SELECT id FROM channels), id, role, 0, created_at FROM users;

ALTER TABLE users DROP COLUMN role;

CREATE TABLE rooms_new (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  -- 0: only channel admins and the owner may post
  chat_enabled INTEGER NOT NULL DEFAULT 1 CHECK (chat_enabled IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;

INSERT INTO rooms_new (id, channel_id, name, position, chat_enabled, created_at)
SELECT id, (SELECT id FROM channels), name, position, 1, created_at FROM rooms;

DROP TABLE rooms;
ALTER TABLE rooms_new RENAME TO rooms;
CREATE INDEX rooms_channel_id ON rooms (channel_id, position);

CREATE TABLE invites_new (
  code TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  -- NULL for the bootstrap owner invite created on first start
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  max_uses INTEGER NOT NULL CHECK (max_uses > 0),
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;

INSERT INTO invites_new (code, channel_id, created_by, max_uses, uses, expires_at, revoked, created_at)
SELECT code, (SELECT id FROM channels), created_by, max_uses, uses, expires_at, revoked, created_at
FROM invites;

DROP TABLE invites;
ALTER TABLE invites_new RENAME TO invites;
CREATE INDEX invites_channel_id ON invites (channel_id);
