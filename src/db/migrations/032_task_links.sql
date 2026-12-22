-- Links between items: one blocks another, relates to it, or duplicates it.
--
-- A link reads from `from_id` to `to_id`: "CUP-2 blocks CUP-5". Both items are in one channel. A
-- link goes with either item.

CREATE TABLE task_links (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('blocks', 'relates', 'duplicates')),
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  CHECK (from_id <> to_id)
) STRICT;

CREATE UNIQUE INDEX task_links_pair ON task_links (from_id, to_id, kind);
CREATE INDEX task_links_to ON task_links (to_id);
