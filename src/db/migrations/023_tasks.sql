-- Tasks: projects and their items.
--
-- A project belongs to one channel and has a short key (ATL), unique in the channel, that names
-- its items: ATL-1, ATL-2… (`next_number` hands them out; numbers are never reused). Each project
-- has its own flow: ordered statuses, each in a category (todo, doing, done) with an icon. New
-- projects get the default flow To do, In progress, In review, Done.
--
-- An item has a type (story, task, bug), a title, an optional description, a status of its
-- project, a priority (low, medium, high, highest), an optional assignee and due date (a calendar
-- day, YYYY-MM-DD, with no time zone), and who reported it. `status_at` is when it last changed
-- status ("In progress 2h").

CREATE TABLE task_projects (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  next_number INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel_id, key)
) STRICT;

CREATE TABLE task_statuses (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('todo', 'doing', 'done')),
  icon TEXT NOT NULL,
  position INTEGER NOT NULL
) STRICT;

CREATE INDEX task_statuses_project ON task_statuses (project_id, position);

CREATE TABLE task_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('story', 'task', 'bug')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status_id TEXT NOT NULL REFERENCES task_statuses (id),
  priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'highest')),
  assignee_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  reporter_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  due_on TEXT,
  status_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, number)
) STRICT;

CREATE INDEX task_items_assignee ON task_items (assignee_id);
