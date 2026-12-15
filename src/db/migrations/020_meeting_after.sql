-- After a meeting: who came and when it really ran.
--
-- `meetings.ended_at` is when its room closed: the last person said the meeting was over, or the
-- room closed by itself after the end time once its call was empty. `meeting_attendance` keeps
-- each person's first join and last leave of the meeting's call.

ALTER TABLE meetings ADD COLUMN ended_at INTEGER;

CREATE TABLE meeting_attendance (
  meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (meeting_id, user_id)
) STRICT;
