-- Tasks: sprints, points, ranking and status limits.
--
-- A sprint belongs to a project and is planned, active (one at a time per project) or done.
-- Planned sprints may have no dates yet; starting one sets them. Items carry story points, the
-- sprint they are in (none = the backlog) and a rank: lower comes first in the backlog and on the
-- board. A status may have a limit of items in it at once (the board turns amber at it).

CREATE TABLE task_sprints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES task_projects (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  starts_on TEXT,
  ends_on TEXT,
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'active', 'done')),
  started_at INTEGER,
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, number)
) STRICT;

CREATE UNIQUE INDEX task_sprints_one_active ON task_sprints (project_id) WHERE state = 'active';

ALTER TABLE task_items ADD COLUMN points INTEGER;
ALTER TABLE task_items ADD COLUMN sprint_id TEXT REFERENCES task_sprints (id) ON DELETE SET NULL;
ALTER TABLE task_items ADD COLUMN rank REAL NOT NULL DEFAULT 0;
UPDATE task_items SET rank = number;
CREATE INDEX task_items_sprint ON task_items (sprint_id);

ALTER TABLE task_statuses ADD COLUMN wip_limit INTEGER;
