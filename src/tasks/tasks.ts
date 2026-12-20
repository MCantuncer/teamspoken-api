import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

export const ITEM_TYPES = ['story', 'task', 'bug'] as const
export type ItemType = (typeof ITEM_TYPES)[number]
export const PRIORITIES = ['low', 'medium', 'high', 'highest'] as const
export type Priority = (typeof PRIORITIES)[number]
export const CATEGORIES = ['todo', 'doing', 'done'] as const
export type Category = (typeof CATEGORIES)[number]

export type Status = {
  id: string
  name: string
  category: Category
  icon: string
  /** Most items in it at once; the board turns amber at it. */
  wipLimit: number | null
}

export type Project = {
  id: string
  channelId: string
  key: string
  name: string
  /** The flow, in order. */
  statuses: Status[]
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export type Item = {
  id: string
  projectId: string
  channelId: string
  /** "ATL-142". */
  key: string
  number: number
  type: ItemType
  title: string
  description: string
  statusId: string
  priority: Priority
  assigneeId: string | null
  reporterId: string | null
  /** A calendar day, YYYY-MM-DD. */
  dueOn: string | null
  /** When it last changed status. */
  statusAt: string
  /** Story points. */
  points: number | null
  /** Its sprint; none = the backlog. */
  sprintId: string | null
  /** Its place in the backlog and on the board: lower comes first. */
  rank: number
  /** The message it was made from, and that message's room. */
  sourceMessageId: string | null
  sourceRoomId: string | null
  /** The meeting it was made in, or put on. */
  meetingId: string | null
  createdAt: string
  updatedAt: string
}

/** The flow a new project starts with; the flow builder (step 15) lets a project make its own. */
export const DEFAULT_FLOW: Omit<Status, 'id' | 'wipLimit'>[] = [
  { name: 'To do', category: 'todo', icon: 'target' },
  { name: 'In progress', category: 'doing', icon: 'pulse' },
  { name: 'In review', category: 'doing', icon: 'eye' },
  { name: 'Done', category: 'done', icon: 'check' },
]

type ProjectRow = {
  id: string
  channel_id: string
  key: string
  name: string
  next_number: number
  created_by: string | null
  created_at: number
  updated_at: number
}

type ItemRow = {
  id: string
  project_id: string
  number: number
  type: ItemType
  title: string
  description: string
  status_id: string
  priority: Priority
  assignee_id: string | null
  reporter_id: string | null
  due_on: string | null
  status_at: number
  points: number | null
  sprint_id: string | null
  rank: number
  source_message_id: string | null
  source_room_id: string | null
  meeting_id: string | null
  created_at: number
  updated_at: number
  channel_id: string
  project_key: string
}

function statusesOf(db: Db, projectId: string): Status[] {
  return db
    .prepare<[string], Status>(
      `SELECT id, name, category, icon, wip_limit AS wipLimit FROM task_statuses
       WHERE project_id = ? ORDER BY position`,
    )
    .all(projectId)
}

const toProject = (db: Db, row: ProjectRow): Project => ({
  id: row.id,
  channelId: row.channel_id,
  key: row.key,
  name: row.name,
  statuses: statusesOf(db, row.id),
  createdBy: row.created_by,
  createdAt: toIso(row.created_at),
  updatedAt: toIso(row.updated_at),
})

const toItem = (row: ItemRow): Item => ({
  id: row.id,
  projectId: row.project_id,
  channelId: row.channel_id,
  key: `${row.project_key}-${row.number}`,
  number: row.number,
  type: row.type,
  title: row.title,
  description: row.description,
  statusId: row.status_id,
  priority: row.priority,
  assigneeId: row.assignee_id,
  reporterId: row.reporter_id,
  dueOn: row.due_on,
  statusAt: toIso(row.status_at),
  points: row.points,
  sprintId: row.sprint_id,
  rank: row.rank,
  sourceMessageId: row.source_message_id,
  sourceRoomId: row.source_room_id,
  meetingId: row.meeting_id,
  createdAt: toIso(row.created_at),
  updatedAt: toIso(row.updated_at),
})

const ITEM_SELECT = `SELECT i.*, p.channel_id, p.key AS project_key
  FROM task_items i JOIN task_projects p ON p.id = i.project_id`

export function listProjects(db: Db, channelId: string): Project[] {
  return db
    .prepare<[string], ProjectRow>(
      'SELECT * FROM task_projects WHERE channel_id = ? ORDER BY created_at, id',
    )
    .all(channelId)
    .map((row) => toProject(db, row))
}

export function getProject(db: Db, id: string): Project | undefined {
  const row = db.prepare<[string], ProjectRow>('SELECT * FROM task_projects WHERE id = ?').get(id)
  return row && toProject(db, row)
}

export const keyTaken = (db: Db, channelId: string, key: string, exceptId = '') =>
  !!db
    .prepare<[string, string, string], { id: string }>(
      'SELECT id FROM task_projects WHERE channel_id = ? AND key = ? AND id != ?',
    )
    .get(channelId, key, exceptId)

export function createProject(
  db: Db,
  input: { channelId: string; key: string; name: string; createdBy: string },
  now = Date.now(),
): Project {
  const id = newId()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO task_projects (id, channel_id, key, name, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.channelId, input.key, input.name, input.createdBy, now, now)
    const add = db.prepare(
      `INSERT INTO task_statuses (id, project_id, name, category, icon, position)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    DEFAULT_FLOW.forEach((status, position) => {
      add.run(newId(), id, status.name, status.category, status.icon, position)
    })
  })()
  const project = getProject(db, id)
  if (!project) throw new Error('project not saved')
  return project
}

export function updateProject(
  db: Db,
  id: string,
  patch: { key?: string; name?: string },
  now = Date.now(),
) {
  const row = db.prepare<[string], ProjectRow>('SELECT * FROM task_projects WHERE id = ?').get(id)
  if (!row) return undefined
  db.prepare('UPDATE task_projects SET key = ?, name = ?, updated_at = ? WHERE id = ?').run(
    patch.key ?? row.key,
    patch.name ?? row.name,
    now,
    id,
  )
  return getProject(db, id)
}

export function deleteProject(db: Db, id: string) {
  db.prepare('DELETE FROM task_projects WHERE id = ?').run(id)
}

export function listItems(db: Db, projectId: string): Item[] {
  return db
    .prepare<[string], ItemRow>(`${ITEM_SELECT} WHERE i.project_id = ? ORDER BY i.rank, i.number`)
    .all(projectId)
    .map(toItem)
}

export function getItem(db: Db, id: string): Item | undefined {
  const row = db.prepare<[string], ItemRow>(`${ITEM_SELECT} WHERE i.id = ?`).get(id)
  return row && toItem(row)
}

/** An item by its key ("ATL-142") in a channel; keys are not case-sensitive to type. */
export function itemByKey(db: Db, channelId: string, key: string): Item | undefined {
  const match = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})$/.exec(key)
  if (!match) return undefined
  const row = db
    .prepare<[string, string, number], ItemRow>(
      `${ITEM_SELECT} WHERE p.channel_id = ? AND p.key = ? AND i.number = ?`,
    )
    .get(channelId, (match[1] ?? '').toUpperCase(), Number(match[2]))
  return row && toItem(row)
}

export type ItemInput = {
  type: ItemType
  title: string
  description: string
  statusId: string
  priority: Priority
  assigneeId: string | null
  dueOn: string | null
  points: number | null
  sprintId: string | null
  meetingId?: string | null
}

/** Where a new item came from: a message (and its room), a meeting. */
export type ItemSource = {
  sourceMessageId: string | null
  sourceRoomId: string | null
  meetingId: string | null
}

export type ItemPatch = Partial<ItemInput> & { rank?: number }

export function createItem(
  db: Db,
  projectId: string,
  reporterId: string,
  input: ItemInput,
  now = Date.now(),
  source: ItemSource = { sourceMessageId: null, sourceRoomId: null, meetingId: null },
): Item {
  const id = newId()
  db.transaction(() => {
    const { next_number: number } = db
      .prepare<[string], { next_number: number }>(
        'SELECT next_number FROM task_projects WHERE id = ?',
      )
      .get(projectId) ?? { next_number: 1 }
    db.prepare('UPDATE task_projects SET next_number = ? WHERE id = ?').run(number + 1, projectId)
    // New items go to the bottom of the backlog.
    const { last } = db
      .prepare<[string], { last: number | null }>(
        'SELECT MAX(rank) AS last FROM task_items WHERE project_id = ?',
      )
      .get(projectId) ?? { last: null }
    db.prepare(
      `INSERT INTO task_items (id, project_id, number, type, title, description, status_id,
         priority, assignee_id, reporter_id, due_on, points, sprint_id, rank, status_at,
         source_message_id, source_room_id, meeting_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      projectId,
      number,
      input.type,
      input.title,
      input.description,
      input.statusId,
      input.priority,
      input.assigneeId,
      reporterId,
      input.dueOn,
      input.points,
      input.sprintId,
      (last ?? 0) + 1,
      now,
      source.sourceMessageId,
      source.sourceRoomId,
      source.meetingId,
      now,
      now,
    )
  })()
  const item = getItem(db, id)
  if (!item) throw new Error('item not saved')
  return item
}

export function updateItem(db: Db, id: string, patch: ItemPatch, now = Date.now()) {
  const item = getItem(db, id)
  if (!item) return undefined
  const next = { ...item, ...patch }
  const moved = patch.statusId !== undefined && patch.statusId !== item.statusId
  db.prepare(
    `UPDATE task_items SET type = ?, title = ?, description = ?, status_id = ?, priority = ?,
       assignee_id = ?, due_on = ?, points = ?, sprint_id = ?, rank = ?, status_at = ?,
       meeting_id = ?, updated_at = ? WHERE id = ?`,
  ).run(
    next.type,
    next.title,
    next.description,
    next.statusId,
    next.priority,
    next.assigneeId,
    next.dueOn,
    next.points,
    next.sprintId,
    next.rank,
    moved ? now : Date.parse(item.statusAt),
    next.meetingId,
    now,
    id,
  )
  return getItem(db, id)
}

export function deleteItem(db: Db, id: string) {
  db.prepare('DELETE FROM task_items WHERE id = ?').run(id)
}

export function setStatusLimit(db: Db, statusId: string, wipLimit: number | null) {
  db.prepare('UPDATE task_statuses SET wip_limit = ? WHERE id = ?').run(wipLimit, statusId)
}

export function statusProject(db: Db, statusId: string) {
  return db
    .prepare<[string], { project_id: string }>('SELECT project_id FROM task_statuses WHERE id = ?')
    .get(statusId)?.project_id
}

/** Items made from messages in a room, for the messages to show them. */
export function itemsFromRoom(db: Db, roomId: string): Item[] {
  return db
    .prepare<[string], ItemRow>(`${ITEM_SELECT} WHERE i.source_room_id = ? ORDER BY i.created_at`)
    .all(roomId)
    .map(toItem)
}

/** A meeting's tasks: made in it, or put on it. */
export function itemsOfMeeting(db: Db, meetingId: string): Item[] {
  return db
    .prepare<[string], ItemRow>(`${ITEM_SELECT} WHERE i.meeting_id = ? ORDER BY i.rank, i.number`)
    .all(meetingId)
    .map(toItem)
}

/** Items someone has, due between two days (YYYY-MM-DD, both kept), in channels with Tasks on. */
export function myDueItems(db: Db, userId: string, from: string, to: string): Item[] {
  return db
    .prepare<[string, string, string, string], ItemRow>(
      `${ITEM_SELECT} JOIN channels c ON c.id = p.channel_id
       JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ?
       WHERE c.tasks_enabled = 1 AND i.assignee_id = ? AND i.due_on BETWEEN ? AND ?
       ORDER BY i.due_on, i.rank`,
    )
    .all(userId, userId, from, to)
    .map(toItem)
}

/** A channel's items due between two days, for its Calendar. */
export function dueItems(db: Db, channelId: string, from: string, to: string): Item[] {
  return db
    .prepare<[string, string, string], ItemRow>(
      `${ITEM_SELECT} WHERE p.channel_id = ? AND i.due_on BETWEEN ? AND ? ORDER BY i.due_on, i.rank`,
    )
    .all(channelId, from, to)
    .map(toItem)
}
