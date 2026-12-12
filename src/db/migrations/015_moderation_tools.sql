-- Removed messages and channel bans.
--
-- A manager or above who deletes someone else's message removes it: the row stays, its text,
-- mentions, reactions and file go, and everyone sees "Message removed" in its place. A copy of
-- the text goes to `removed_messages` for Speik's admins (the Admin page), kept 30 days. A file is
-- never copied: an image may be the very thing that must not be kept.
--
-- `channel_bans` keeps a person out of a channel: they are removed, and no invite lets them back
-- in until an admin lifts the ban in the channel's settings.

ALTER TABLE messages ADD COLUMN removed_at INTEGER;
ALTER TABLE messages ADD COLUMN removed_by TEXT REFERENCES users (id) ON DELETE SET NULL;

CREATE TABLE removed_messages (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT REFERENCES channels (id) ON DELETE SET NULL,
  -- the room's name at the time; the room may be renamed or deleted since
  room_name TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  -- what it carried besides text ('image', 'audio'), only so the reviewer knows; never the file
  file_kind TEXT,
  sent_at INTEGER NOT NULL,
  removed_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  removed_at INTEGER NOT NULL
) STRICT;

CREATE INDEX removed_messages_removed_at ON removed_messages (removed_at);

CREATE TABLE channel_bans (
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  banned_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  banned_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
) STRICT;
