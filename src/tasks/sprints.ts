import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

export const SPRINT_STATES = ['planned', 'active', 'done'] as const
export type SprintState = (typeof SPRINT_STATES)[number]

export type Sprint = {
  id: string
  projectId: string
  channelId: string
  number: number
  name: string
  goal: string
  /** Calendar days, YYYY-MM-DD; a planned sprint may have none yet. */
  startsOn: string | null
  endsOn: string | null
  state: SprintState
  startedAt: string | null
  finishedAt: string | null
  createdAt: string
}

type SprintRow = {
  id: string
  project_id: string
  channel_id: string
  number: number
  name: string
  goal: string
  starts_on: string | null
  ends_on: string | null
  state: SprintState
  started_at: number | null
  finished_at: number | null
  created_at: number
}

const toSprint = (row: SprintRow): Sprint => ({
  id: row.id,
  projectId: row.project_id,
  channelId: row.channel_id,
  number: row.number,
  name: row.name,
  goal: row.goal,
  startsOn: row.starts_on,
  endsOn: row.ends_on,
  state: row.state,
  startedAt: row.started_at === null ? null : toIso(row.started_at),
  finishedAt: row.finished_at === null ? null : toIso(row.finished_at),
  createdAt: toIso(row.created_at),
})

const SELECT = `SELECT s.*, p.channel_id FROM task_sprints s
  JOIN task_projects p ON p.id = s.project_id`

/** Done sprints kept in the list: the last few, for "usual" points and the record. */
const DONE_SHOWN = 5

/** Active first, then planned in order, then the last few done ones, newest first. */
export function listSprints(db: Db, projectId: string): Sprint[] {
  const open = db
    .prepare<[string], SprintRow>(
      `${SELECT} WHERE s.project_id = ? AND s.state != 'done'
       ORDER BY s.state = 'active' DESC, s.number`,
    )
    .all(projectId)
  const done = db
    .prepare<[string, number], SprintRow>(
      `${SELECT} WHERE s.project_id = ? AND s.state = 'done' ORDER BY s.number DESC LIMIT ?`,
    )
    .all(projectId, DONE_SHOWN)
  return [...open, ...done].map(toSprint)
}

export function getSprint(db: Db, id: string): Sprint | undefined {
  const row = db.prepare<[string], SprintRow>(`${SELECT} WHERE s.id = ?`).get(id)
  return row && toSprint(row)
}

export function activeSprint(db: Db, projectId: string): Sprint | undefined {
  const row = db
    .prepare<[string], SprintRow>(`${SELECT} WHERE s.project_id = ? AND s.state = 'active'`)
    .get(projectId)
  return row && toSprint(row)
}

/** A new planned sprint, named "Sprint N" after the project's last one. */
export function createSprint(db: Db, projectId: string, now = Date.now()): Sprint {
  const id = newId()
  db.transaction(() => {
    const { last } = db
      .prepare<[string], { last: number | null }>(
        'SELECT MAX(number) AS last FROM task_sprints WHERE project_id = ?',
      )
      .get(projectId) ?? { last: null }
    const number = (last ?? 0) + 1
    db.prepare(
      `INSERT INTO task_sprints (id, project_id, number, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, projectId, number, `Sprint ${number}`, now, now)
  })()
  const sprint = getSprint(db, id)
  if (!sprint) throw new Error('sprint not saved')
  return sprint
}

export type SprintPatch = {
  name?: string
  goal?: string
  startsOn?: string | null
  endsOn?: string | null
}

export function updateSprint(db: Db, id: string, patch: SprintPatch, now = Date.now()) {
  const sprint = getSprint(db, id)
  if (!sprint) return undefined
  const next = { ...sprint, ...patch }
  db.prepare(
    `UPDATE task_sprints SET name = ?, goal = ?, starts_on = ?, ends_on = ?, updated_at = ?
     WHERE id = ?`,
  ).run(next.name, next.goal, next.startsOn, next.endsOn, now, id)
  return getSprint(db, id)
}

export function startSprint(
  db: Db,
  id: string,
  input: { goal: string; startsOn: string; endsOn: string },
  now = Date.now(),
) {
  db.prepare(
    `UPDATE task_sprints SET state = 'active', goal = ?, starts_on = ?, ends_on = ?,
       started_at = ?, updated_at = ? WHERE id = ?`,
  ).run(input.goal, input.startsOn, input.endsOn, now, now, id)
  return getSprint(db, id)
}

/**
 * Finishes the sprint. Its items that are not done go to `moveTo` (a planned sprint) or back to
 * the backlog; done items stay with it as its record. Returns the ids of the items moved.
 */
export function finishSprint(db: Db, id: string, moveTo: string | null, now = Date.now()) {
  const open = db
    .prepare<[string], { id: string }>(
      `SELECT i.id FROM task_items i JOIN task_statuses st ON st.id = i.status_id
       WHERE i.sprint_id = ? AND st.category != 'done'`,
    )
    .all(id)
    .map((row) => row.id)
  db.transaction(() => {
    const move = db.prepare('UPDATE task_items SET sprint_id = ?, updated_at = ? WHERE id = ?')
    for (const itemId of open) move.run(moveTo, now, itemId)
    db.prepare(
      `UPDATE task_sprints SET state = 'done', finished_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, id)
  })()
  return { sprint: getSprint(db, id), moved: open }
}

/** Deletes a planned sprint; its items go back to the backlog. Returns their ids. */
export function deleteSprint(db: Db, id: string, now = Date.now()) {
  const items = db
    .prepare<[string], { id: string }>('SELECT id FROM task_items WHERE sprint_id = ?')
    .all(id)
    .map((row) => row.id)
  db.transaction(() => {
    db.prepare('UPDATE task_items SET sprint_id = NULL, updated_at = ? WHERE sprint_id = ?').run(
      now,
      id,
    )
    db.prepare('DELETE FROM task_sprints WHERE id = ?').run(id)
  })()
  return items
}

/**
 * Each person's usual points per sprint: the average of the points they finished in the
 * project's last three done sprints (a sprint they finished nothing in counts as 0). Empty
 * until a sprint is done.
 */
export function usualPoints(db: Db, projectId: string): Record<string, number> {
  const last = db
    .prepare<[string], { id: string }>(
      `SELECT id FROM task_sprints WHERE project_id = ? AND state = 'done'
       ORDER BY number DESC LIMIT 3`,
    )
    .all(projectId)
    .map((row) => row.id)
  if (last.length === 0) return {}
  const rows = db
    .prepare<string[], { assignee_id: string; total: number }>(
      `SELECT i.assignee_id, SUM(COALESCE(i.points, 0)) AS total
       FROM task_items i JOIN task_statuses st ON st.id = i.status_id
       WHERE i.sprint_id IN (${last.map(() => '?').join(', ')})
         AND st.category = 'done' AND i.assignee_id IS NOT NULL
       GROUP BY i.assignee_id`,
    )
    .all(...last)
  return Object.fromEntries(
    rows.map((row) => [row.assignee_id, Math.round(row.total / last.length)]),
  )
}
