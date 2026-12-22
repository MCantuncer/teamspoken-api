import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

export const LINK_KINDS = ['blocks', 'relates', 'duplicates'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

/** "CUP-2 blocks CUP-5": read from `fromId` to `toId`. */
export type Link = {
  id: string
  fromId: string
  toId: string
  kind: LinkKind
  createdBy: string | null
  createdAt: string
}

type Row = {
  id: string
  from_id: string
  to_id: string
  kind: LinkKind
  created_by: string | null
  created_at: number
}

const toLink = (row: Row): Link => ({
  id: row.id,
  fromId: row.from_id,
  toId: row.to_id,
  kind: row.kind,
  createdBy: row.created_by,
  createdAt: toIso(row.created_at),
})

export function getLink(db: Db, id: string): Link | undefined {
  const row = db.prepare('SELECT * FROM task_links WHERE id = ?').get(id) as Row | undefined
  return row && toLink(row)
}

/** An item's links, both ways, oldest first. */
export function linksOf(db: Db, itemId: string): Link[] {
  return (
    db
      .prepare('SELECT * FROM task_links WHERE from_id = ? OR to_id = ? ORDER BY created_at, id')
      .all(itemId, itemId) as Row[]
  ).map(toLink)
}

/** Every link that touches a project's items. */
export function projectLinks(db: Db, projectId: string): Link[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT l.* FROM task_links l
         JOIN task_items i ON i.id = l.from_id OR i.id = l.to_id
         WHERE i.project_id = ? ORDER BY l.created_at, l.id`,
      )
      .all(projectId) as Row[]
  ).map(toLink)
}

/** The same link already there, either way round for `relates`. */
export function findLink(db: Db, fromId: string, toId: string, kind: LinkKind): Link | undefined {
  const row = db
    .prepare(
      `SELECT * FROM task_links WHERE kind = ? AND (
         (from_id = ? AND to_id = ?) OR (? = 'relates' AND from_id = ? AND to_id = ?))`,
    )
    .get(kind, fromId, toId, kind, toId, fromId) as Row | undefined
  return row && toLink(row)
}

/** Whether `startId` blocks `targetId`, directly or through a chain of blocks. */
export function blocksReach(db: Db, startId: string, targetId: string): boolean {
  const next = db.prepare(
    "SELECT to_id AS id FROM task_links WHERE kind = 'blocks' AND from_id = ?",
  )
  const seen = new Set<string>([startId])
  const queue = [startId]
  while (queue.length) {
    const id = queue.shift() as string
    if (id === targetId) return true
    for (const row of next.all(id) as { id: string }[]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      queue.push(row.id)
    }
  }
  return false
}

export function addLink(
  db: Db,
  input: { fromId: string; toId: string; kind: LinkKind; createdBy: string },
  now = Date.now(),
): Link {
  const id = newId()
  db.prepare(
    'INSERT INTO task_links (id, from_id, to_id, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, input.fromId, input.toId, input.kind, input.createdBy, now)
  return getLink(db, id) as Link
}

export function removeLink(db: Db, id: string) {
  db.prepare('DELETE FROM task_links WHERE id = ?').run(id)
}

/** The items that block this one and are not done yet. */
export function openBlockers(db: Db, itemId: string): string[] {
  return (
    db
      .prepare(
        `SELECT l.from_id AS id FROM task_links l
         JOIN task_items i ON i.id = l.from_id
         JOIN task_statuses s ON s.id = i.status_id
         WHERE l.kind = 'blocks' AND l.to_id = ? AND s.category <> 'done'`,
      )
      .all(itemId) as { id: string }[]
  ).map((row) => row.id)
}

/** The items this one blocks. */
export function blockedItems(db: Db, itemId: string): string[] {
  return (
    db
      .prepare("SELECT to_id AS id FROM task_links WHERE kind = 'blocks' AND from_id = ?")
      .all(itemId) as {
      id: string
    }[]
  ).map((row) => row.id)
}
