-- Calendar and Tasks switches, one per channel.
--
-- Calendar and Tasks are built step by step behind these switches. Both start off, so a channel
-- sees nothing new until its owner or an admin turns one on in Channel settings.

ALTER TABLE channels ADD COLUMN calendar_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (calendar_enabled IN (0, 1));
ALTER TABLE channels ADD COLUMN tasks_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (tasks_enabled IN (0, 1));
