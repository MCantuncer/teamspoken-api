-- Reports and account holds.
--
-- Anyone can report a message or a person in a channel they share. Site admins review reports on
-- the Admin page. A report keeps a copy of the reported message's text (so deleting it does not
-- hide it from review); no other message is ever copied.
--
-- `held_at` puts an account on hold everywhere: it can read and listen, but not write, send files
-- or speak, until a site admin reviews it. Several reports from established accounts put an
-- account on hold on their own.
--
-- `banned_emails` keeps an account removed for abuse from signing up again with the same email.

ALTER TABLE users ADD COLUMN held_at INTEGER;

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- where it happened; kept if the channel or message goes away
  channel_id TEXT REFERENCES channels (id) ON DELETE SET NULL,
  message_id TEXT,
  -- the reported message's text at the time of the report; NULL for a report on a person
  message_body TEXT,
  reason TEXT NOT NULL CHECK (
    reason IN ('harassment', 'hate', 'threat', 'sexual', 'child_safety', 'spam', 'other')
  ),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  -- 'dismissed': an admin found nothing wrong. A reporter with a dismissed child safety report
  -- loses the power to put someone on hold with one report.
  outcome TEXT CHECK (outcome IN ('dismissed', 'actioned')),
  resolved_by TEXT REFERENCES users (id) ON DELETE SET NULL
) STRICT;

-- One open report per reporter and person: a second one from the same reporter adds nothing.
CREATE UNIQUE INDEX reports_open_once ON reports (reporter_id, target_id) WHERE resolved_at IS NULL;
CREATE INDEX reports_open_target ON reports (target_id, created_at) WHERE resolved_at IS NULL;

CREATE TABLE banned_emails (
  email_key TEXT PRIMARY KEY,
  banned_at INTEGER NOT NULL,
  banned_by TEXT REFERENCES users (id) ON DELETE SET NULL
) STRICT;

-- For the new-account message limit (messages by one author in the last minute).
CREATE INDEX messages_author_created ON messages (author_id, created_at);
