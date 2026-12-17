-- Work and Friends channels.
--
-- `kind` says what a channel is for. It sets the defaults a new channel starts with (Work:
-- Calendar and Tasks on, admins invite, no special-day themes or big emoji; Friends: Calendar on,
-- Tasks off, anyone invites, themes and big emoji on), and later what members fill in to join.
-- Every default stays a switch of its own. Channels made before this are Friends.
-- `fun_enabled`: special-day themes and big emoji-only messages.

ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'friends'
  CHECK (kind IN ('work', 'friends'));
ALTER TABLE channels ADD COLUMN fun_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (fun_enabled IN (0, 1));
