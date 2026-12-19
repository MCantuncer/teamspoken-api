-- Tasks: comments, asking for input, following and history.
--
-- A comment is on one item. A reply names its comment (`parent_id`); replies go one level deep.
-- `mentions` is a JSON list of the user ids its body names (`<@id>`). A removed comment that has
-- replies keeps its place with no body (`removed_at`); one without replies is deleted.
--
-- An ask is a comment that asks someone named in it for input. It stays open, as "Waiting on
-- input" on the item, until that person comments on the item (`answer_id`) or someone closes it.
--
-- Following an item brings its comments and moves to my Inbox. Reporters, assignees, commenters
-- and people named in a comment follow on their own; anyone can stop.
--
-- History keeps what changed on an item, by whom and when: a status, an assignee, a priority...
-- `before` and `after` keep the words shown then (a status's name, a sprint's name, a user id).

CREATE TABLE task_comments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  author_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  parent_id TEXT REFERENCES task_comments (id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  removed_at INTEGER
) STRICT;

CREATE INDEX task_comments_item ON task_comments (item_id, created_at);

CREATE TABLE task_asks (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  comment_id TEXT NOT NULL REFERENCES task_comments (id) ON DELETE CASCADE,
  asker_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  answer_id TEXT REFERENCES task_comments (id) ON DELETE SET NULL,
  answered_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX task_asks_item ON task_asks (item_id, created_at);

CREATE TABLE task_follows (
  item_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, user_id)
) STRICT;

CREATE TABLE task_history (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  actor_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  field TEXT NOT NULL,
  before TEXT,
  after TEXT,
  at INTEGER NOT NULL
) STRICT;

CREATE INDEX task_history_item ON task_history (item_id, at);

-- Images on comments. Uploaded first (comment_id NULL), then a comment takes them; files no
-- comment took are swept after an hour. The bytes are in object storage under `key`.
CREATE TABLE task_files (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES task_items (id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES task_comments (id) ON DELETE CASCADE,
  uploader_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX task_files_item ON task_files (item_id);
CREATE INDEX task_files_unsent ON task_files (created_at) WHERE comment_id IS NULL;

-- An Inbox item about a task names it.
ALTER TABLE inbox_items ADD COLUMN item_id TEXT;
