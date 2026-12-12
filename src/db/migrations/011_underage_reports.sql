-- Reports gain the reason "underage": someone who seems younger than Speik allows. Like a child
-- safety report, one from an established account puts the person on hold for review.
-- SQLite cannot widen a CHECK, so the table is rebuilt (foreign keys are off during migrations).
CREATE TABLE reports_new (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels (id) ON DELETE SET NULL,
  message_id TEXT,
  message_body TEXT,
  reason TEXT NOT NULL CHECK (
    reason IN ('harassment', 'hate', 'threat', 'sexual', 'child_safety', 'underage', 'spam', 'other')
  ),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  outcome TEXT CHECK (outcome IN ('dismissed', 'actioned')),
  resolved_by TEXT REFERENCES users (id) ON DELETE SET NULL
) STRICT;

INSERT INTO reports_new SELECT
  id, reporter_id, target_id, channel_id, message_id, message_body, reason, created_at,
  resolved_at, outcome, resolved_by
FROM reports;

DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

CREATE UNIQUE INDEX reports_open_once ON reports (reporter_id, target_id) WHERE resolved_at IS NULL;
CREATE INDEX reports_open_target ON reports (target_id, created_at) WHERE resolved_at IS NULL;
