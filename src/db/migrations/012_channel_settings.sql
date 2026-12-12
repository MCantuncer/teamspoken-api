-- Channel settings: an icon of the channel's own, who may invite, and slow mode for chat.
--
-- `icon_key` is the icon's object in file storage (NULL: the channel shows its colour tile).
-- Each upload gets a fresh key, so the icon's address changes with it and browsers may keep it.
-- `invite_policy`: 'admins' lets admins and the owner invite; 'everyone' lets any member.
-- `slow_mode_seconds`: how long a member waits between messages in a room (0: off). Managers and
-- up are never slowed.

ALTER TABLE channels ADD COLUMN icon_key TEXT;
ALTER TABLE channels ADD COLUMN icon_mime TEXT;
ALTER TABLE channels ADD COLUMN invite_policy TEXT NOT NULL DEFAULT 'admins'
  CHECK (invite_policy IN ('admins', 'everyone'));
ALTER TABLE channels ADD COLUMN slow_mode_seconds INTEGER NOT NULL DEFAULT 0
  CHECK (slow_mode_seconds BETWEEN 0 AND 21600);
