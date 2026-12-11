-- Images and voice messages. The bytes live in object storage (Cloudflare R2) under `key`; this
-- row says what they are and who may see them. A file is uploaded first (message_id NULL), then a
-- message takes it; files nobody sent are swept after an hour.
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  uploader_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  message_id TEXT UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'audio')),
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX files_room ON files (room_id);
CREATE INDEX files_unsent ON files (created_at) WHERE message_id IS NULL;
