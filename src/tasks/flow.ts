import type { Db } from '../db/database.ts'
import { newId } from '../db/ids.ts'
import type { Category, Project } from './tasks.ts'

/** The marks a status may wear; the app draws each. */
export const STATUS_ICONS = [
  'target',
  'pulse',
  'eye',
  'check',
  'flask',
  'inbox',
  'user',
  'rocket',
  'pause',
  'cross',
] as const

export const MAX_STATUSES = 12

/** One status of a flow as the builder sends it: `ref` is its id, or a new one's own name for it. */
export type FlowStatus = {
  ref: string
  name: string
  category: Category
  icon: string
  wipLimit: number | null
  /** Refs of the statuses items may move to; none for any status. */
  moves: string[]
}

export type FlowInput = {
  statuses: FlowStatus[]
  /** Where the items of each status taken out go: removed status id to a ref. */
  moveItems: Record<string, string>
}

/** The statuses each status lets items move to; a status left out moves anywhere. */
export function movesOf(db: Db, projectId: string): Map<string, string[]> {
  const rows = db
    .prepare<[string], { status_id: string; to_id: string }>(
      `SELECT m.status_id, m.to_id FROM task_status_moves m
       JOIN task_statuses s ON s.id = m.status_id
       WHERE s.project_id = ? ORDER BY m.status_id`,
    )
    .all(projectId)
  const moves = new Map<string, string[]>()
  for (const row of rows) moves.set(row.status_id, [...(moves.get(row.status_id) ?? []), row.to_id])
  return moves
}

/** Whether an item may go from one status straight to another. */
export function canMove(db: Db, fromId: string, toId: string) {
  if (fromId === toId) return true
  const allowed = db
    .prepare<[string], { to_id: string }>('SELECT to_id FROM task_status_moves WHERE status_id = ?')
    .all(fromId)
  return !allowed.length || allowed.some((row) => row.to_id === toId)
}

/** How many items sit in each status of a project. */
export function statusCounts(db: Db, projectId: string): Map<string, number> {
  const rows = db
    .prepare<[string], { status_id: string; count: number }>(
      'SELECT status_id, COUNT(*) AS count FROM task_items WHERE project_id = ? GROUP BY status_id',
    )
    .all(projectId)
  return new Map(rows.map((row) => [row.status_id, row.count]))
}

/** Why a flow cannot be saved, in words; undefined when it can. */
export function flowProblem(
  project: Project,
  input: FlowInput,
  counts: Map<string, number>,
): string | undefined {
  const { statuses } = input
  if (!statuses.length) return 'A flow needs at least one status'
  if (statuses.length > MAX_STATUSES) return `A flow has at most ${MAX_STATUSES} statuses`
  const refs = new Set(statuses.map((each) => each.ref))
  if (refs.size !== statuses.length) return 'Each status appears once'
  const names = new Set(statuses.map((each) => each.name.trim().toLowerCase()))
  if (names.size !== statuses.length) return 'Two statuses have the same name'
  if (statuses[0]?.category !== 'todo')
    return 'The first status is where new items start: make it a To do one'
  if (!statuses.some((each) => each.category === 'done')) return 'A flow needs a Done status'
  const known = new Set(project.statuses.map((each) => each.id))
  for (const status of statuses) {
    if (!known.has(status.ref) && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(status.ref))
      return 'A status is not in this project'
    for (const to of status.moves) {
      if (!refs.has(to)) return `${status.name} moves to a status not in the flow`
      if (to === status.ref) return `${status.name} cannot move to itself`
    }
  }
  for (const gone of project.statuses.filter((each) => !refs.has(each.id))) {
    const target = input.moveItems[gone.id]
    if ((counts.get(gone.id) ?? 0) > 0 && (!target || !refs.has(target)))
      return `Say where the items in ${gone.name} go`
  }
  return undefined
}

/**
 * Saves a whole flow in one go: renames, new statuses, order, limits, marks and moves. Items of a
 * status taken out go where `moveItems` says first. Returns the items that moved, with where from.
 */
export function saveFlow(
  db: Db,
  project: Project,
  input: FlowInput,
  now = Date.now(),
): { id: string; from: string }[] {
  return db.transaction(() => {
    const ids = new Map<string, string>()
    const known = new Set(project.statuses.map((each) => each.id))
    const update = db.prepare(
      'UPDATE task_statuses SET name = ?, category = ?, icon = ?, wip_limit = ?, position = ? WHERE id = ?',
    )
    const insert = db.prepare(
      `INSERT INTO task_statuses (id, project_id, name, category, icon, wip_limit, position)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    input.statuses.forEach((status, position) => {
      const id = known.has(status.ref) ? status.ref : newId()
      ids.set(status.ref, id)
      const values = [
        status.name.trim(),
        status.category,
        status.icon,
        status.wipLimit,
        position,
      ] as const
      if (known.has(status.ref)) update.run(...values, id)
      else insert.run(id, project.id, ...values)
    })
    const moved: { id: string; from: string }[] = []
    const take = db.prepare<[string, string], { id: string }>(
      'SELECT id FROM task_items WHERE project_id = ? AND status_id = ?',
    )
    const put = db.prepare(
      'UPDATE task_items SET status_id = ?, status_at = ?, updated_at = ? WHERE id = ?',
    )
    for (const gone of project.statuses.filter((each) => !ids.has(each.id))) {
      const target = ids.get(input.moveItems[gone.id] ?? '')
      for (const row of take.all(project.id, gone.id)) {
        if (!target) throw new Error(`No place for the items of ${gone.name}`)
        put.run(target, now, now, row.id)
        moved.push({ id: row.id, from: gone.id })
      }
      db.prepare('DELETE FROM task_statuses WHERE id = ?').run(gone.id)
    }
    db.prepare(
      'DELETE FROM task_status_moves WHERE status_id IN (SELECT id FROM task_statuses WHERE project_id = ?)',
    ).run(project.id)
    const addMove = db.prepare('INSERT INTO task_status_moves (status_id, to_id) VALUES (?, ?)')
    for (const status of input.statuses)
      for (const to of new Set(status.moves)) addMove.run(ids.get(status.ref), ids.get(to))
    db.prepare('UPDATE task_projects SET updated_at = ? WHERE id = ?').run(now, project.id)
    return moved
  })()
}
