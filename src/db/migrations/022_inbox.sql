-- The Inbox: what happened that is for one person, kept so it can be read later.
--
-- Each item is one person's (`user_id`), in one channel, of one kind (a meeting invite, a moved
-- or cancelled meeting, a decline on my meeting, a meeting about to start). `data` is JSON with
-- what the item shows (a meeting's title and time), so it still reads after the meeting is gone.
-- Items of a channel I have left are not shown; items are kept 60 days.

CREATE TABLE inbox_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  meeting_id TEXT,
  actor_id TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  read_at INTEGER
) STRICT;

CREATE INDEX inbox_items_user ON inbox_items (user_id, created_at DESC);

-- When a meeting's "starts in 5 minutes" went out, so it goes once.
ALTER TABLE meetings ADD COLUMN reminded_at INTEGER;
