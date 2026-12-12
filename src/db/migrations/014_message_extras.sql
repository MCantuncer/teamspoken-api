-- Replies, reactions and mentions on chat messages.
--
-- `reply_to_id` is the message this one answers (NULL: not a reply, or the answered message has
-- since been deleted). `mentions` is a JSON list of the user ids the body names as `<@id>`, kept
-- so nobody has to parse bodies to know who a message is for.
-- `message_reactions` holds one row per person and emoji on a message.

ALTER TABLE messages ADD COLUMN reply_to_id TEXT REFERENCES messages (id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';

CREATE INDEX messages_reply_to_id ON messages (reply_to_id) WHERE reply_to_id IS NOT NULL;

CREATE TABLE message_reactions (
  message_id TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
) STRICT;
