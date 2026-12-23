import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { atLeast, channelAccess, currentUser, requireUser, roomAccess } from '../auth/guards.ts'
import { getMeeting } from '../calendar/meetings.ts'
import { getChannel, getMember } from '../db/channels.ts'
import { getMessage } from '../db/messages.ts'
import { getRoom } from '../db/rooms.ts'
import { heldAt } from '../db/users.ts'
import { AppError, conflict, forbidden, notFound, parse } from '../errors.ts'
import { purgeFiles } from '../files/purge.ts'
import { follow, type HistoryField, record, taskFileKeys } from '../tasks/comments.ts'
import {
  canMove,
  type FlowInput,
  flowProblem,
  MAX_STATUSES,
  STATUS_ICONS,
  saveFlow,
  statusCounts,
} from '../tasks/flow.ts'
import { blockedItems, openBlockers } from '../tasks/links.ts'
import { notifyAssigned, notifyMoved, notifyReady } from '../tasks/notify.ts'
import {
  activeSprint,
  createSprint,
  deleteSprint,
  finishSprint,
  getSprint,
  listSprints,
  type Sprint,
  startSprint,
  updateSprint,
  usualPoints,
} from '../tasks/sprints.ts'
import {
  CATEGORIES,
  childTypes,
  childTypesOf,
  createItem,
  createProject,
  deleteItem,
  deleteProject,
  dueItems,
  getItem,
  getProject,
  ITEM_TYPES,
  type Item,
  type ItemPatch,
  type ItemType,
  itemByKey,
  itemsFromRoom,
  itemsOfMeeting,
  keyTaken,
  listItems,
  listProjects,
  myDueItems,
  PRIORITIES,
  type Project,
  parentFits,
  setStatusLimit,
  statusProject,
  subtaskIds,
  updateItem,
  updateProject,
} from '../tasks/tasks.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })
const keyParams = z.object({ id: z.string().min(1).max(64), key: z.string().min(3).max(24) })

/** ATL, WEB2: 2 to 10 capitals and digits, a capital first. */
const projectKey = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(
    z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'A key is 2 to 10 letters or digits, a letter first'),
  )
const projectName = z.string().trim().min(1).max(60)

const projectBody = z.object({ key: projectKey, name: projectName })
const projectPatch = z
  .object({ key: projectKey.optional(), name: projectName.optional() })
  .refine((body) => body.key !== undefined || body.name !== undefined, {
    message: 'Nothing to update',
  })

const day = z.iso.date()
const itemFields = {
  type: z.enum(ITEM_TYPES),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000),
  statusId: z.string().min(1).max(64),
  priority: z.enum(PRIORITIES),
  assigneeId: z.string().min(1).max(64).nullable(),
  dueOn: day.nullable(),
  points: z.int().min(0).max(100).nullable(),
  sprintId: z.string().min(1).max(64).nullable(),
}
const itemBody = z.object({
  type: itemFields.type.default('task'),
  title: itemFields.title,
  description: itemFields.description.default(''),
  statusId: itemFields.statusId.optional(),
  priority: itemFields.priority.default('medium'),
  assigneeId: itemFields.assigneeId.default(null),
  dueOn: itemFields.dueOn.default(null),
  points: itemFields.points.default(null),
  sprintId: itemFields.sprintId.default(null),
  /** The message it is made from (T on a message). */
  sourceMessageId: z.string().min(1).max(64).optional(),
  /** A meeting to put it on. */
  meetingId: z.string().min(1).max(64).nullable().default(null),
  /** Its epic, or (a sub-task) its item. */
  parentId: z.string().min(1).max(64).nullable().default(null),
})
const itemPatch = z
  .object({
    type: itemFields.type.optional(),
    title: itemFields.title.optional(),
    description: itemFields.description.optional(),
    statusId: itemFields.statusId.optional(),
    priority: itemFields.priority.optional(),
    assigneeId: itemFields.assigneeId.optional(),
    dueOn: itemFields.dueOn.optional(),
    points: itemFields.points.optional(),
    sprintId: itemFields.sprintId.optional(),
    meetingId: z.string().min(1).max(64).nullable().optional(),
    parentId: z.string().min(1).max(64).nullable().optional(),
    rank: z.number().finite().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to update',
  })

const bulkBody = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(100),
  patch: z
    .object({
      statusId: itemFields.statusId.optional(),
      priority: itemFields.priority.optional(),
      assigneeId: itemFields.assigneeId.optional(),
      sprintId: itemFields.sprintId.optional(),
      points: itemFields.points.optional(),
      /** An epic for all of them, or none. */
      parentId: z.string().min(1).max(64).nullable().optional(),
    })
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Nothing to update',
    }),
})

const sprintPatch = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    goal: z.string().trim().max(200).optional(),
    startsOn: day.nullable().optional(),
    endsOn: day.nullable().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to update',
  })
const sprintStart = z
  .object({ goal: z.string().trim().max(200).default(''), startsOn: day, endsOn: day })
  .refine((body) => body.endsOn >= body.startsOn, {
    message: 'A sprint ends on or after the day it starts',
  })
const sprintFinish = z.object({ moveTo: z.string().min(1).max(64).nullable().default(null) })
const statusPatch = z.object({ wipLimit: z.int().min(1).max(99).nullable() })
const flowBody = z.object({
  statuses: z
    .array(
      z.object({
        ref: z.string().min(1).max(64),
        name: z.string().trim().min(1).max(30),
        category: z.enum(CATEGORIES),
        icon: z.enum(STATUS_ICONS),
        wipLimit: z.int().min(1).max(99).nullable().default(null),
        moves: z.array(z.string().min(1).max(64)).max(MAX_STATUSES).default([]),
      }),
    )
    .min(1)
    .max(MAX_STATUSES),
  moveItems: z.record(z.string().min(1).max(64), z.string().min(1).max(64)).default({}),
})
const dueQuery = z
  .object({ from: day, to: day })
  .refine((query) => query.to >= query.from, { message: 'The range ends on or after its start' })
  .refine((query) => Date.parse(query.to) - Date.parse(query.from) <= 62 * 86_400_000, {
    message: 'Ask for up to two months at a time',
  })

/** The channel, when it has Tasks on. */
export function tasksAccess(request: FastifyRequest, channelId: string) {
  const access = channelAccess(request, channelId)
  if (!access.channel.tasksEnabled) {
    throw new AppError(403, 'tasks_off', 'Tasks is turned off in this channel')
  }
  return access
}

export function projectAccess(request: FastifyRequest, projectId: string) {
  const project = getProject(request.server.db, projectId)
  if (!project) throw notFound('Project')
  try {
    return { project, ...tasksAccess(request, project.channelId) }
  } catch (error) {
    // Outsiders learn nothing about the project.
    if (error instanceof AppError && error.statusCode === 404) throw notFound('Project')
    throw error
  }
}

export function itemAccess(request: FastifyRequest, itemId: string) {
  const item = getItem(request.server.db, itemId)
  if (!item) throw notFound('Item')
  try {
    return { item, ...projectAccess(request, item.projectId) }
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) throw notFound('Item')
    throw error
  }
}

/** On hold or timed out: reading is fine, writing waits. */
export function checkCanWrite(request: FastifyRequest, channelId: string) {
  const { db } = request.server
  const user = currentUser(request)
  if (heldAt(db, user.id) !== null) {
    throw new AppError(403, 'on_hold', 'Your account is on hold while a report is reviewed')
  }
  if (getMember(db, channelId, user.id)?.timedOutUntil) {
    throw new AppError(403, 'timed_out', 'You are timed out for now')
  }
}

const doneStatus = (project: Project, statusId: string) =>
  project.statuses.some((status) => status.id === statusId && status.category === 'done')

function checkStatus(project: Project, statusId: string) {
  if (!project.statuses.some((status) => status.id === statusId)) {
    throw new AppError(400, 'bad_status', 'That status is not in this project’s flow')
  }
}

function checkAssignee(request: FastifyRequest, channelId: string, assigneeId: string | null) {
  if (assigneeId && !getMember(request.server.db, channelId, assigneeId)) {
    throw new AppError(400, 'bad_assignee', 'Only people in the channel can be assigned')
  }
}

/** A meeting of the channel, to put items on. */
function checkMeeting(request: FastifyRequest, channelId: string, meetingId: string | null) {
  if (!meetingId) return
  const meeting = getMeeting(request.server.db, meetingId)
  if (!meeting || meeting.channelId !== channelId) {
    throw new AppError(400, 'bad_meeting', 'Items go on a meeting of this channel')
  }
}

/**
 * The message an item is made from: one I can read, in the project's channel, not removed. A
 * message in a meeting's room puts the item on that meeting.
 */
function sourceOf(request: FastifyRequest, channelId: string, messageId: string) {
  const { db } = request.server
  const message = getMessage(db, messageId)
  const room = message && getRoom(db, message.roomId)
  if (!message || !room || room.channelId !== channelId || message.removedAt) {
    throw new AppError(400, 'bad_message', 'Make items from messages in this channel')
  }
  roomAccess(request, room.id)
  return { sourceMessageId: message.id, sourceRoomId: room.id, meetingId: room.meetingId }
}

function sprintAccess(request: FastifyRequest, sprintId: string) {
  const sprint = getSprint(request.server.db, sprintId)
  if (!sprint) throw notFound('Sprint')
  try {
    return { sprint, ...projectAccess(request, sprint.projectId) }
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) throw notFound('Sprint')
    throw error
  }
}

/** Items go into the project's planned or active sprints, never a done one. */
function checkSprint(request: FastifyRequest, project: Project, sprintId: string | null) {
  if (!sprintId) return
  const sprint = getSprint(request.server.db, sprintId)
  if (!sprint || sprint.projectId !== project.id || sprint.state === 'done') {
    throw new AppError(400, 'bad_sprint', 'Items go into a planned or active sprint of the project')
  }
}

/** Projects (made by the channel's admins) and their items (anyone in the channel). */
export async function taskRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  const projectChanged = (project: Project) =>
    hub.toChannel(project.channelId, { type: 'project.updated', data: project })
  const itemChanged = (type: 'item.created' | 'item.updated', item: Item) =>
    hub.toChannel(item.channelId, { type, data: item })
  const activityChanged = (item: Item) =>
    hub.toChannel(item.channelId, {
      type: 'item.activity',
      data: { itemId: item.id, channelId: item.channelId },
    })

  app.get('/channels/:id/projects', async (request) => {
    const { id } = parse(idParams, request.params)
    const { channel } = tasksAccess(request, id)
    return { projects: listProjects(db, channel.id) }
  })

  app.post(
    '/channels/:id/projects',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { id } = parse(idParams, request.params)
      const { channel, role } = tasksAccess(request, id)
      if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins make projects')
      const body = parse(projectBody, request.body)
      if (keyTaken(db, channel.id, body.key)) {
        throw conflict('key_taken', 'Another project here has that key')
      }
      const project = createProject(db, {
        ...body,
        channelId: channel.id,
        createdBy: currentUser(request).id,
      })
      hub.toChannel(channel.id, { type: 'project.created', data: project })
      return reply.code(201).send({ project })
    },
  )

  app.patch('/projects/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project, role } = projectAccess(request, id)
    if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins change projects')
    const patch = parse(projectPatch, request.body)
    if (patch.key && keyTaken(db, project.channelId, patch.key, project.id)) {
      throw conflict('key_taken', 'Another project here has that key')
    }
    const updated = updateProject(db, project.id, patch)
    if (!updated) throw notFound('Project')
    projectChanged(updated)
    // A new key renames every item: they are read again.
    if (patch.key && patch.key !== project.key) {
      for (const item of listItems(db, project.id)) itemChanged('item.updated', item)
    }
    return { project: updated }
  })

  app.delete('/projects/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project, role } = projectAccess(request, id)
    if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins delete projects')
    const keys = taskFileKeys(db, { projectId: project.id })
    deleteProject(db, project.id)
    purgeFiles(app, keys)
    hub.toChannel(project.channelId, {
      type: 'project.deleted',
      data: { id: project.id, channelId: project.channelId },
    })
    return { ok: true }
  })

  app.get('/projects/:id/items', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    return { items: listItems(db, project.id) }
  })

  app.post(
    '/projects/:id/items',
    { config: { rateLimit: { max: 120, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { id } = parse(idParams, request.params)
      const { project } = projectAccess(request, id)
      checkCanWrite(request, project.channelId)
      const body = parse(itemBody, request.body)
      const first = project.statuses[0]
      if (!first) throw new AppError(409, 'no_flow', 'This project has no statuses')
      const statusId = body.statusId ?? first.id
      checkStatus(project, statusId)
      checkAssignee(request, project.channelId, body.assigneeId)
      checkSprint(request, project, body.sprintId)
      checkMeeting(request, project.channelId, body.meetingId)
      checkFamily(project, null, body.type, body.parentId)
      const { sourceMessageId, meetingId, ...input } = body
      const source = sourceMessageId
        ? sourceOf(request, project.channelId, sourceMessageId)
        : { sourceMessageId: null, sourceRoomId: null, meetingId }
      if (!source.meetingId) source.meetingId = meetingId
      const userId = currentUser(request).id
      const item = createItem(db, project.id, userId, { ...input, statusId }, Date.now(), source)
      record(db, { itemId: item.id, actorId: userId, field: 'created' })
      // Who reported it and who has it follow it.
      follow(db, item.id, userId)
      if (item.assigneeId) {
        follow(db, item.id, item.assigneeId)
        notifyAssigned(app, item, userId)
      }
      itemChanged('item.created', item)
      return reply.code(201).send({ item })
    },
  )

  app.get('/channels/:id/items/:key', async (request) => {
    const { id, key } = parse(keyParams, request.params)
    const { channel } = tasksAccess(request, id)
    const item = itemByKey(db, channel.id, key)
    if (!item) throw notFound('Item')
    return { item }
  })

  app.patch('/items/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { item, project } = itemAccess(request, id)
    checkCanWrite(request, project.channelId)
    const patch = parse(itemPatch, request.body) as ItemPatch
    checkPatch(request, project, patch)
    return { item: applyPatch(request, project, item, patch) }
  })

  /**
   * Bulk edit: one change (status, priority, who, sprint, points) to up to 100 items of a project
   * at once. All or nothing; each item gets its history line, alert and live update as if changed
   * one by one.
   */
  app.post('/projects/:id/items/bulk', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    checkCanWrite(request, project.channelId)
    const body = parse(bulkBody, request.body)
    const patch = body.patch as ItemPatch
    checkPatch(request, project, patch)
    const ids = [...new Set(body.ids)]
    const items = ids.map((itemId) => getItem(db, itemId))
    if (items.some((item) => !item || item.projectId !== project.id)) {
      throw new AppError(400, 'bad_items', 'Some of these items are not in this project')
    }
    const updated = db.transaction(() =>
      items.map((item) => applyPatch(request, project, item as Item, patch)),
    )()
    return { items: updated }
  })

  function checkPatch(request: FastifyRequest, project: Project, patch: ItemPatch) {
    if (patch.statusId !== undefined) checkStatus(project, patch.statusId)
    if (patch.assigneeId !== undefined) checkAssignee(request, project.channelId, patch.assigneeId)
    if (patch.sprintId !== undefined) checkSprint(request, project, patch.sprintId)
    if (patch.meetingId !== undefined) checkMeeting(request, project.channelId, patch.meetingId)
  }

  /**
   * Keeps epics, items and sub-tasks in their places: the parent is in the same project and is a
   * type this one may sit under, and a changed type still fits the items under it.
   */
  function checkFamily(
    project: Project,
    item: Item | null,
    type: ItemType,
    parentId: string | null,
  ) {
    let parentType: ItemType | null = null
    if (parentId) {
      const parent = getItem(db, parentId)
      if (!parent || parent.projectId !== project.id || parent.id === item?.id) {
        throw new AppError(400, 'bad_parent', 'That item is not in this project')
      }
      parentType = parent.type
    }
    if (!parentFits(type, parentType)) {
      throw new AppError(
        400,
        'bad_parent',
        type === 'subtask'
          ? 'A sub-task sits under a story, task or bug'
          : type === 'epic'
            ? 'An epic sits under nothing'
            : 'A story, task or bug sits under an epic',
      )
    }
    if (item && type !== item.type) {
      const allowed = childTypesOf(type)
      if (childTypes(db, item.id).some((each) => !allowed.includes(each))) {
        throw new AppError(409, 'has_children', 'Move the items under it first')
      }
    }
  }

  /** Saves one item's change, with its history, follow, alerts and live updates. */
  function applyPatch(request: FastifyRequest, project: Project, item: Item, patch: ItemPatch) {
    if (patch.type !== undefined || patch.parentId !== undefined) {
      checkFamily(
        project,
        item,
        patch.type ?? item.type,
        patch.parentId === undefined ? item.parentId : patch.parentId,
      )
    }
    if (patch.statusId !== undefined && !canMove(db, item.statusId, patch.statusId)) {
      const name = (id: string) =>
        project.statuses.find((each) => each.id === id)?.name ?? 'that status'
      throw new AppError(
        409,
        'move_not_allowed',
        `${name(item.statusId)} does not move to ${name(patch.statusId)} in this flow`,
      )
    }
    const updated = updateItem(db, item.id, patch)
    if (!updated) throw notFound('Item')
    const userId = currentUser(request).id
    const statusName = (id: string) => project.statuses.find((each) => each.id === id)?.name ?? null
    const sprintName = (id: string | null) => (id ? (getSprint(db, id)?.name ?? null) : null)
    const changes: [HistoryField, string | null, string | null][] = []
    if (updated.statusId !== item.statusId)
      changes.push(['status', statusName(item.statusId), statusName(updated.statusId)])
    if (updated.assigneeId !== item.assigneeId)
      changes.push(['assignee', item.assigneeId, updated.assigneeId])
    if (updated.priority !== item.priority)
      changes.push(['priority', item.priority, updated.priority])
    if (updated.type !== item.type) changes.push(['type', item.type, updated.type])
    if (updated.title !== item.title) changes.push(['title', item.title, updated.title])
    if (updated.dueOn !== item.dueOn) changes.push(['due', item.dueOn, updated.dueOn])
    if (updated.points !== item.points)
      changes.push(['points', item.points?.toString() ?? null, updated.points?.toString() ?? null])
    if (updated.sprintId !== item.sprintId)
      changes.push(['sprint', sprintName(item.sprintId), sprintName(updated.sprintId)])
    if (updated.parentId !== item.parentId) {
      const keyOf = (id: string | null) => (id ? (getItem(db, id)?.key ?? null) : null)
      changes.push(['parent', keyOf(item.parentId), keyOf(updated.parentId)])
    }
    for (const [field, before, after] of changes) {
      record(db, { itemId: item.id, actorId: userId, field, before, after })
    }
    if (updated.assigneeId && updated.assigneeId !== item.assigneeId) {
      follow(db, item.id, updated.assigneeId)
      notifyAssigned(app, updated, userId)
    }
    if (updated.statusId !== item.statusId && doneStatus(project, updated.statusId)) {
      // The last thing it blocked on is done: the waiting items can start.
      for (const waitingId of blockedItems(db, updated.id)) {
        const waiting = getItem(db, waitingId)
        if (waiting && !openBlockers(db, waitingId).length)
          notifyReady(app, waiting, updated, userId)
      }
    }
    if (updated.statusId !== item.statusId) {
      notifyMoved(
        app,
        updated,
        statusName(item.statusId) ?? '',
        statusName(updated.statusId) ?? '',
        userId,
      )
    }
    itemChanged('item.updated', updated)
    if (changes.length) activityChanged(updated)
    return updated
  }

  /** Who reported it, and the channel's admins, delete an item. */
  app.delete('/items/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { item, role } = itemAccess(request, id)
    if (item.reporterId !== currentUser(request).id && !atLeast(role, 'admin')) {
      throw forbidden('Only who reported it and the channel’s admins delete an item')
    }
    const keys = [item.id, ...subtaskIds(db, item.id)].flatMap((each) =>
      taskFileKeys(db, { itemId: each }),
    )
    const subtasks = subtaskIds(db, item.id)
    // An epic's items lose their epic: tell everyone.
    const freed =
      item.type === 'epic'
        ? listItems(db, item.projectId).filter((each) => each.parentId === item.id)
        : []
    deleteItem(db, item.id)
    for (const subtask of subtasks) {
      hub.toChannel(item.channelId, {
        type: 'item.deleted',
        data: { id: subtask, channelId: item.channelId, projectId: item.projectId },
      })
    }
    for (const each of freed) {
      const now = getItem(db, each.id)
      if (now) itemChanged('item.updated', now)
    }
    purgeFiles(app, keys)
    hub.toChannel(item.channelId, {
      type: 'item.deleted',
      data: { id: item.id, channelId: item.channelId, projectId: item.projectId },
    })
    return { ok: true }
  })

  /** Items made from messages in a room: the messages show them, live. */
  app.get('/rooms/:id/tasks', async (request) => {
    const { room } = roomAccess(request, parse(idParams, request.params).id)
    const channel = getChannel(db, room.channelId)
    return { items: channel?.tasksEnabled ? itemsFromRoom(db, room.id) : [] }
  })

  /** A meeting's tasks: made in its room, or put on it. */
  app.get('/meetings/:id/tasks', async (request) => {
    const meeting = getMeeting(db, parse(idParams, request.params).id)
    if (!meeting) throw notFound('Meeting')
    const { channel } = channelAccess(request, meeting.channelId)
    return { items: channel.tasksEnabled ? itemsOfMeeting(db, meeting.id) : [] }
  })

  /** Items I have that are due in a range of days, across my channels with Tasks on. */
  app.get('/me/items/due', async (request) => {
    const { from, to } = parse(dueQuery, request.query)
    return { items: myDueItems(db, currentUser(request).id, from, to) }
  })

  /** A channel's items due in a range of days, for its Calendar. */
  app.get('/channels/:id/items/due', async (request) => {
    const { channel } = tasksAccess(request, parse(idParams, request.params).id)
    const { from, to } = parse(dueQuery, request.query)
    return { items: dueItems(db, channel.id, from, to) }
  })

  // Sprints: the channel's admins plan, start and finish them; anyone moves items in and out.
  const sprintChanged = (type: 'sprint.created' | 'sprint.updated', sprint: Sprint) =>
    hub.toChannel(sprint.channelId, { type, data: sprint })
  const itemsChanged = (ids: string[]) => {
    for (const itemId of ids) {
      const item = getItem(db, itemId)
      if (item) itemChanged('item.updated', item)
    }
  }
  const adminOnly = (role: Parameters<typeof atLeast>[0]) => {
    if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins plan sprints')
  }

  app.get('/projects/:id/sprints', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    return { sprints: listSprints(db, project.id), usual: usualPoints(db, project.id) }
  })

  app.post(
    '/projects/:id/sprints',
    { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { id } = parse(idParams, request.params)
      const { project, role } = projectAccess(request, id)
      adminOnly(role)
      const sprint = createSprint(db, project.id)
      sprintChanged('sprint.created', sprint)
      return reply.code(201).send({ sprint })
    },
  )

  app.patch('/sprints/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { sprint, role } = sprintAccess(request, id)
    adminOnly(role)
    if (sprint.state === 'done') throw conflict('sprint_done', 'That sprint is finished')
    const updated = updateSprint(db, sprint.id, parse(sprintPatch, request.body))
    if (!updated) throw notFound('Sprint')
    sprintChanged('sprint.updated', updated)
    return { sprint: updated }
  })

  app.post('/sprints/:id/start', async (request) => {
    const { id } = parse(idParams, request.params)
    const { sprint, role } = sprintAccess(request, id)
    adminOnly(role)
    if (sprint.state !== 'planned') throw conflict('not_planned', 'That sprint has started')
    if (activeSprint(db, sprint.projectId)) {
      throw conflict('sprint_active', 'Finish the active sprint first')
    }
    const started = startSprint(db, sprint.id, parse(sprintStart, request.body))
    if (!started) throw notFound('Sprint')
    sprintChanged('sprint.updated', started)
    return { sprint: started }
  })

  app.post('/sprints/:id/finish', async (request) => {
    const { id } = parse(idParams, request.params)
    const { sprint, role } = sprintAccess(request, id)
    adminOnly(role)
    if (sprint.state !== 'active') throw conflict('not_active', 'That sprint is not running')
    const { moveTo } = parse(sprintFinish, request.body ?? {})
    if (moveTo) {
      const next = getSprint(db, moveTo)
      if (!next || next.projectId !== sprint.projectId || next.state !== 'planned') {
        throw new AppError(400, 'bad_sprint', 'Unfinished items go to a planned sprint')
      }
    }
    const { sprint: finished, moved } = finishSprint(db, sprint.id, moveTo)
    if (!finished) throw notFound('Sprint')
    sprintChanged('sprint.updated', finished)
    itemsChanged(moved)
    return { sprint: finished, moved: moved.length }
  })

  app.delete('/sprints/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const { sprint, role } = sprintAccess(request, id)
    adminOnly(role)
    if (sprint.state !== 'planned') {
      throw conflict('not_planned', 'Only a sprint that has not started can be deleted')
    }
    itemsChanged(deleteSprint(db, sprint.id))
    hub.toChannel(sprint.channelId, {
      type: 'sprint.deleted',
      data: { id: sprint.id, channelId: sprint.channelId, projectId: sprint.projectId },
    })
    return { ok: true }
  })

  /**
   * The project's whole flow, saved at once when an admin publishes the builder's draft: its
   * statuses in order, their names, marks, limits and where items may move from each. Items of a
   * status taken out go where `moveItems` says.
   */
  app.put('/projects/:id/flow', async (request) => {
    const { project, role } = projectAccess(request, parse(idParams, request.params).id)
    if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins change the flow')
    checkCanWrite(request, project.channelId)
    const input = parse(flowBody, request.body) as FlowInput
    const problem = flowProblem(project, input, statusCounts(db, project.id))
    if (problem) throw new AppError(400, 'bad_flow', problem)
    const moved = saveFlow(db, project, input)
    const updated = getProject(db, project.id)
    if (!updated) throw notFound('Project')
    const userId = currentUser(request).id
    const nameOf = (statuses: typeof project.statuses, id: string) =>
      statuses.find((each) => each.id === id)?.name ?? null
    for (const { id: itemId, from } of moved) {
      const item = getItem(db, itemId)
      if (!item) continue
      record(db, {
        itemId,
        actorId: userId,
        field: 'status',
        before: nameOf(project.statuses, from),
        after: nameOf(updated.statuses, item.statusId),
      })
    }
    projectChanged(updated)
    itemsChanged(moved.map((each) => each.id))
    return { project: updated, moved: moved.length }
  })

  /** A status's limit of items at once, set by the channel's admins. */
  app.patch('/statuses/:id', async (request) => {
    const { id } = parse(idParams, request.params)
    const projectId = statusProject(db, id)
    if (!projectId) throw notFound('Status')
    const { project, role } = projectAccess(request, projectId)
    if (!atLeast(role, 'admin')) throw forbidden('Only the channel’s admins change the flow')
    setStatusLimit(db, id, parse(statusPatch, request.body).wipLimit)
    const updated = getProject(db, project.id)
    if (!updated) throw notFound('Project')
    projectChanged(updated)
    return { project: updated }
  })
}
