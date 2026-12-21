import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

/** The list's columns besides Item, which is always first. */
export const COLUMNS = [
  'flow',
  'priority',
  'points',
  'assignee',
  'due',
  'sprint',
  'reporter',
  'updated',
] as const
export type Column = (typeof COLUMNS)[number]
/** What a project shows before anyone picks: the list as it was. */
export const DEFAULT_COLUMNS: Column[] = ['flow', 'priority', 'points', 'assignee']

/** A filter on a project's items; every part is optional and they all must match. */
export type Filter = {
  text?: string
  /** Assignee ids; 'none' for items no one has. */
  people?: string[]
  priorities?: string[]
  types?: string[]
  epics?: string[]
  due?: 'overdue' | 'today' | 'week' | 'none'
}

export type View = {
  id: string
  projectId: string
  name: string
  filter: Filter
  createdAt: string
}

type ViewRow = { id: string; project_id: string; name: string; filter: string; created_at: number }

const toView = (row: ViewRow): View => ({
  id: row.id,
  projectId: row.project_id,
  name: row.name,
  filter: JSON.parse(row.filter) as Filter,
  createdAt: toIso(row.created_at),
})

/** One person's saved views on a project, oldest first. */
export function listViews(db: Db, projectId: string, userId: string): View[] {
  return db
    .prepare<[string, string], ViewRow>(
      'SELECT * FROM task_views WHERE project_id = ? AND user_id = ? ORDER BY created_at, id',
    )
    .all(projectId, userId)
    .map(toView)
}

export function countViews(db: Db, projectId: string, userId: string) {
  return (
    db
      .prepare<[string, string], { n: number }>(
        'SELECT count(*) AS n FROM task_views WHERE project_id = ? AND user_id = ?',
      )
      .get(projectId, userId)?.n ?? 0
  )
}

export function createView(
  db: Db,
  input: { projectId: string; userId: string; name: string; filter: Filter },
  now = Date.now(),
): View {
  const id = newId()
  db.prepare(
    'INSERT INTO task_views (id, project_id, user_id, name, filter, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, input.projectId, input.userId, input.name, JSON.stringify(input.filter), now)
  return {
    id,
    projectId: input.projectId,
    name: input.name,
    filter: input.filter,
    createdAt: toIso(now),
  }
}

export function getView(db: Db, id: string) {
  return db
    .prepare<[string], ViewRow & { user_id: string }>('SELECT * FROM task_views WHERE id = ?')
    .get(id)
}

export function deleteView(db: Db, id: string) {
  db.prepare('DELETE FROM task_views WHERE id = ?').run(id)
}

/** Keeps only known columns, each once, in the order given. */
const clean = (columns: string[]): Column[] =>
  [...new Set(columns)].filter((column): column is Column =>
    (COLUMNS as readonly string[]).includes(column),
  )

function readLayout(db: Db, projectId: string, userId: string | null) {
  const row = db
    .prepare<[string, string], { columns: string }>(
      "SELECT columns FROM task_layouts WHERE project_id = ? AND coalesce(user_id, '') = ?",
    )
    .get(projectId, userId ?? '')
  return row ? clean(JSON.parse(row.columns) as string[]) : null
}

/**
 * The columns someone sees: their own, else the project's default, else the built-in one. `own`
 * says whether they have their own.
 */
export function layoutFor(db: Db, projectId: string, userId: string) {
  const own = readLayout(db, projectId, userId)
  const shared = readLayout(db, projectId, null)
  return {
    columns: own ?? shared ?? DEFAULT_COLUMNS,
    own: own !== null,
    projectDefault: shared ?? DEFAULT_COLUMNS,
  }
}

/** Saves someone's own columns (`userId`), or the project's default (null). */
export function saveLayout(
  db: Db,
  projectId: string,
  userId: string | null,
  columns: Column[],
  now = Date.now(),
) {
  db.prepare("DELETE FROM task_layouts WHERE project_id = ? AND coalesce(user_id, '') = ?").run(
    projectId,
    userId ?? '',
  )
  db.prepare(
    'INSERT INTO task_layouts (project_id, user_id, columns, updated_at) VALUES (?, ?, ?, ?)',
  ).run(projectId, userId, JSON.stringify(clean(columns)), now)
}

/** Drops someone's own columns, back to the project's default. */
export function clearLayout(db: Db, projectId: string, userId: string) {
  db.prepare('DELETE FROM task_layouts WHERE project_id = ? AND user_id = ?').run(projectId, userId)
}
