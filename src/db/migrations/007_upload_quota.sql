-- What each person uploaded per day (UTC), for the daily upload limits. Kept apart from `files`
-- so files deleted later (unsent ones swept after an hour) still count against the day.
CREATE TABLE upload_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL, -- YYYY-MM-DD, UTC
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) STRICT;
