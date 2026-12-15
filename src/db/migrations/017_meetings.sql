-- Calendar meetings.
--
-- A meeting belongs to one channel and has an owner (whoever made it, unless handed over later),
-- a title and a time. Times are UTC milliseconds; each person's app shows them in their own time
-- zone. `meeting_invites` lists who is invited, owner not included. Only people still in the
-- channel are read back, so someone who leaves drops off the meetings they were invited to.

CREATE TABLE meetings (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX meetings_channel_time ON meetings (channel_id, starts_at);

CREATE TABLE meeting_invites (
  meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  invited_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, user_id)
) STRICT;

CREATE INDEX meeting_invites_user ON meeting_invites (user_id);
