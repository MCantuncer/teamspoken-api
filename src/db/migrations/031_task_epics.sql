-- Epics and sub-tasks.
--
-- Two more item types: an epic groups stories, tasks and bugs (their `parent_id`), and a sub-task
-- is a small step under a story, task or bug (its `parent_id`, which it must have). The app keeps
-- those rules; deleting an epic lets its items go free (SET NULL), and deleting an item takes its
-- sub-tasks with it (the app deletes them first).
--
-- task_items is rebuilt to widen its type CHECK. Runs with foreign keys off (see migrate()), so
-- nothing cascades and the tables pointing at it keep their rows.

CREATE TABLE task_items_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('epic', 'story', 'task', 'bug', 'subtask')),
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
  points INTEGER,
  sprint_id TEXT REFERENCES task_sprints (id) ON DELETE SET NULL,
  rank REAL NOT NULL DEFAULT 0,
  source_message_id TEXT REFERENCES messages (id) ON DELETE SET NULL,
  source_room_id TEXT REFERENCES rooms (id) ON DELETE SET NULL,
  meeting_id TEXT REFERENCES meetings (id) ON DELETE SET NULL,
  parent_id TEXT REFERENCES task_items (id) ON DELETE SET NULL,
  UNIQUE (project_id, number)
) STRICT;

INSERT INTO task_items_new (id, project_id, number, type, title, description, status_id, priority,
  assignee_id, reporter_id, due_on, status_at, created_at, updated_at, points, sprint_id, rank,
  source_message_id, source_room_id, meeting_id)
SELECT id, project_id, number, type, title, description, status_id, priority, assignee_id,
  reporter_id, due_on, status_at, created_at, updated_at, points, sprint_id, rank,
  source_message_id, source_room_id, meeting_id
FROM task_items;

DROP TABLE task_items;
ALTER TABLE task_items_new RENAME TO task_items;

CREATE INDEX task_items_assignee ON task_items (assignee_id);
CREATE INDEX task_items_sprint ON task_items (sprint_id);
CREATE INDEX task_items_source_room ON task_items (source_room_id) WHERE source_room_id IS NOT NULL;
CREATE INDEX task_items_meeting ON task_items (meeting_id) WHERE meeting_id IS NOT NULL;
CREATE INDEX task_items_due ON task_items (assignee_id, due_on) WHERE due_on IS NOT NULL;
CREATE INDEX task_items_parent ON task_items (parent_id) WHERE parent_id IS NOT NULL;
