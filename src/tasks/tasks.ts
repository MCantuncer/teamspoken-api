import type { Db } from '../db/database.ts'
import { newId, toIso } from '../db/ids.ts'

export const ITEM_TYPES = ['epic', 'story', 'task', 'bug', 'subtask'] as const
export type ItemType = (typeof ITEM_TYPES)[number]
/** The everyday types: under an epic, over sub-tasks. */
export const WORK_TYPES = ['story', 'task', 'bug'] as const

/**
 * What an item of a type may sit under: an epic under nothing, a story, task or bug under an epic
 * (or nothing), a sub-task under a story, task or bug (always).
 */
export function parentFits(type: ItemType, parentType: ItemType | null) {
  if (type === 'epic') return parentType === null
  if (type === 'subtask')
    return parentType !== null && (WORK_TYPES as readonly string[]).includes(parentType)
  return parentType === null || parentType === 'epic'
}

/** What an item of a type may hold. */
export const childTypesOf = (type: ItemType): readonly ItemType[] =>
  type === 'epic' ? WORK_TYPES : type === 'subtask' ? [] : ['subtask']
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
  /** The statuses items may move to from here; none for any status. */
  moves: string[]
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
  /** Its epic (a story, task or bug), or its item (a sub-task). */
  parentId: string | null
  createdAt: string
  updatedAt: string
}

/** The flow a new project starts with; the flow builder (step 15) lets a project make its own. */
export const DEFAULT_FLOW: Omit<Status, 'id' | 'wipLimit' | 'moves'>[] = [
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
  parent_id: string | null
  created_at: number
  updated_at: number
  channel_id: string
  project_key: string
}

function statusesOf(db: Db, projectId: string): Status[] {
  const moves = db
    .prepare<[string], { status_id: string; to_id: string }>(
      `SELECT m.status_id, m.to_id FROM task_status_moves m
       JOIN task_statuses s ON s.id = m.to_id
       WHERE s.project_id = ? ORDER BY s.position`,
    )
    .all(projectId)
  return db
    .prepare<[string], Omit<Status, 'moves'>>(
      `SELECT id, name, category, icon, wip_limit AS wipLimit FROM task_statuses
       WHERE project_id = ? ORDER BY position`,
    )
    .all(projectId)
    .map((status) => ({
      ...status,
      moves: moves.filter((move) => move.status_id === status.id).map((move) => move.to_id),
    }))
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
  parentId: row.parent_id,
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
  parentId?: string | null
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
         source_message_id, source_room_id, meeting_id, parent_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      input.parentId ?? null,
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
       meeting_id = ?, parent_id = ?, updated_at = ? WHERE id = ?`,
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
    next.parentId,
    now,
    id,
  )
  return getItem(db, id)
}

/** Deletes an item and its sub-tasks; an epic's items stay, with no epic. */
export function deleteItem(db: Db, id: string) {
  db.transaction(() => {
    db.prepare("DELETE FROM task_items WHERE parent_id = ? AND type = 'subtask'").run(id)
    db.prepare('DELETE FROM task_items WHERE id = ?').run(id)
  })()
}

/** The ids of an item's sub-tasks, so their files can go with them. */
export function subtaskIds(db: Db, id: string) {
  return db
    .prepare<[string], { id: string }>(
      "SELECT id FROM task_items WHERE parent_id = ? AND type = 'subtask'",
    )
    .all(id)
    .map((row) => row.id)
}

/** How many items sit under an item. */
export function childCount(db: Db, id: string) {
  return (
    db
      .prepare<[string], { n: number }>('SELECT count(*) AS n FROM task_items WHERE parent_id = ?')
      .get(id)?.n ?? 0
  )
}

/** Each child type under an item, to check a type change against. */
export function childTypes(db: Db, id: string): ItemType[] {
  return db
    .prepare<[string], { type: ItemType }>(
      'SELECT DISTINCT type FROM task_items WHERE parent_id = ?',
    )
    .all(id)
    .map((row) => row.type)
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
