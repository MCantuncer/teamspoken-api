-- Roles and moderation.
--
-- Site admins run the whole instance (the people list on the Admin page). The
-- oldest account is the first one; whoever signs up on an instance with no
-- admin becomes one (see createUser).
--
-- Channels get a Manager role between Admin and Member, for keeping a
-- conversation civil: managers mute, time out, kick and move people ranked
-- below them. `voice_muted` keeps a member's mic closed in the channel's calls
-- until a manager lets them speak again; `timed_out_until` lets them only
-- read and listen until then.
--
-- channel_members is rebuilt to widen its role CHECK. Runs with foreign keys
-- off (see migrate()), so this does not cascade.

ALTER TABLE users ADD COLUMN site_admin INTEGER NOT NULL DEFAULT 0 CHECK (site_admin IN (0, 1));
UPDATE users SET site_admin = 1
WHERE id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1);

CREATE TABLE channel_members_new (
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'manager', 'member')),
  -- this member's own dock order (per user, not per channel)
  position INTEGER NOT NULL,
  joined_at INTEGER NOT NULL,
  -- 1: a manager closed this member's mic in the channel's calls
  voice_muted INTEGER NOT NULL DEFAULT 0 CHECK (voice_muted IN (0, 1)),
  -- read and listen only until then (ms); NULL or past: not timed out
  timed_out_until INTEGER,
  PRIMARY KEY (channel_id, user_id)
) STRICT;

INSERT INTO channel_members_new (channel_id, user_id, role, position, joined_at)
SELECT channel_id, user_id, role, position, joined_at FROM channel_members;

DROP TABLE channel_members;
ALTER TABLE channel_members_new RENAME TO channel_members;
CREATE INDEX channel_members_user_id ON channel_members (user_id, position);
CREATE UNIQUE INDEX channel_members_one_owner ON channel_members (channel_id) WHERE role = 'owner';
