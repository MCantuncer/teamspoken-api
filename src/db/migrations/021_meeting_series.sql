-- Repeating meetings.
--
-- A series makes its meetings ahead of time as ordinary meetings (each with its own room,
-- answers and chat): every day, every weekday, every week, every 2 weeks or every month, from
-- `anchor_at` on the wall clock of `time_zone` (so 09:00 stays 09:00 across clock changes), up to
-- `until_at` if set. `made_until` is how far meetings have been made; the clock tops it up.
-- Editing "this and following" splits a series in two at that meeting; the parts share `root_id`
-- (the first series' id), so "following" still reaches every later part.

CREATE TABLE meeting_series (
  id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  every TEXT NOT NULL CHECK (every IN ('day', 'weekday', 'week', '2weeks', 'month')),
  anchor_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
  time_zone TEXT NOT NULL,
  until_at INTEGER,
  made_until INTEGER NOT NULL
) STRICT;

ALTER TABLE meetings ADD COLUMN series_id TEXT REFERENCES meeting_series (id) ON DELETE SET NULL;

CREATE INDEX meeting_series_root ON meeting_series (root_id);

CREATE INDEX meetings_series ON meetings (series_id, starts_at);
