-- A project's own flow: which statuses an item may move to from each one.
--
-- A status with no rows here lets items move to any status. Its rows name the only statuses
-- items in it may move to next.

CREATE TABLE task_status_moves (
  status_id TEXT NOT NULL REFERENCES task_statuses (id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES task_statuses (id) ON DELETE CASCADE,
  PRIMARY KEY (status_id, to_id),
  CHECK (status_id <> to_id)
) STRICT;
