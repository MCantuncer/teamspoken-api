-- Saved views and columns for a project's items.
--
-- A saved view is one person's named filter (people, priorities, types, due, words) on a project.
-- A layout is the list's columns in order: one person's own (`user_id`), or the project's default
-- (`user_id` NULL) that an admin set, used by everyone without their own.

CREATE TABLE task_views (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  filter TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX task_views_owner ON task_views (project_id, user_id, created_at);

CREATE TABLE task_layouts (
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  -- NULL for the project's default.
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  columns TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX task_layouts_one ON task_layouts (project_id, coalesce(user_id, ''));
