import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { AppError, notFound, parse } from '../errors.ts'
import { record } from '../tasks/comments.ts'
import {
  addLink,
  blocksReach,
  findLink,
  getLink,
  type Link,
  linksOf,
  projectLinks,
  removeLink,
} from '../tasks/links.ts'
import { getItem, type Item } from '../tasks/tasks.ts'
import { checkCanWrite, itemAccess, projectAccess } from './tasks.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })

/** How a link reads from the item it is made on. */
const LINK_WAYS = ['blocks', 'blocked_by', 'relates', 'duplicates', 'duplicated_by'] as const
type Way = (typeof LINK_WAYS)[number]
const linkBody = z.object({
  way: z.enum(LINK_WAYS),
  itemId: z.string().min(1).max(64),
})

/** The words a link takes in each item's history. */
const PHRASE: Record<Way, string> = {
  blocks: 'blocks',
  blocked_by: 'is blocked by',
  relates: 'relates to',
  duplicates: 'duplicates',
  duplicated_by: 'is duplicated by',
}
const OPPOSITE: Record<Way, Way> = {
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  relates: 'relates',
  duplicates: 'duplicated_by',
  duplicated_by: 'duplicates',
}

/** How a stored link reads from one of its items. */
function wayFrom(link: Link, itemId: string): Way {
  if (link.kind === 'relates') return 'relates'
  const forward = link.fromId === itemId
  if (link.kind === 'blocks') return forward ? 'blocks' : 'blocked_by'
  return forward ? 'duplicates' : 'duplicated_by'
}

/**
 * Links between items in one channel: blocks (and its other side, blocked by), relates to, and
 * duplicates. A chain of blocks never runs in a circle.
 */
export async function taskLinkRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  const linkChanged = (type: 'link.created' | 'link.deleted', link: Link, channelId: string) =>
    hub.toChannel(channelId, { type, data: { ...link, channelId } })
  const activityChanged = (item: Item) =>
    hub.toChannel(item.channelId, {
      type: 'item.activity',
      data: { itemId: item.id, channelId: item.channelId },
    })

  /** An item's links, with the items at their other ends (those may be in another project). */
  app.get('/items/:id/links', async (request) => {
    const { item } = itemAccess(request, parse(idParams, request.params).id)
    const links = linksOf(db, item.id)
    const others = links.flatMap((link) => {
      const other = getItem(db, link.fromId === item.id ? link.toId : link.fromId)
      return other ? [other] : []
    })
    return { links, items: others }
  })

  /** Every link that touches a project's items, for the waiting marks on rows and cards. */
  app.get('/projects/:id/links', async (request) => {
    const { project } = projectAccess(request, parse(idParams, request.params).id)
    return { links: projectLinks(db, project.id) }
  })

  app.post('/items/:id/links', async (request, reply) => {
    const { item } = itemAccess(request, parse(idParams, request.params).id)
    checkCanWrite(request, item.channelId)
    const { way, itemId } = parse(linkBody, request.body)
    const other = getItem(db, itemId)
    if (!other || other.channelId !== item.channelId) {
      throw new AppError(400, 'bad_link', 'Link to an item in this channel')
    }
    if (other.id === item.id) throw new AppError(400, 'bad_link', 'An item cannot link to itself')
    const forward = way === 'blocks' || way === 'relates' || way === 'duplicates'
    const fromId = forward ? item.id : other.id
    const toId = forward ? other.id : item.id
    const kind =
      way === 'blocks' || way === 'blocked_by'
        ? 'blocks'
        : way === 'relates'
          ? 'relates'
          : 'duplicates'
    if (findLink(db, fromId, toId, kind))
      throw new AppError(409, 'link_exists', 'These items are linked like that already')
    if (kind === 'blocks' && blocksReach(db, toId, fromId)) {
      throw new AppError(409, 'link_cycle', 'That would make the items wait on each other')
    }
    const userId = currentUser(request).id
    const link = db.transaction(() => {
      const made = addLink(db, { fromId, toId, kind, createdBy: userId })
      record(db, {
        itemId: item.id,
        actorId: userId,
        field: 'link',
        after: `${PHRASE[way]} ${other.key}`,
      })
      record(db, {
        itemId: other.id,
        actorId: userId,
        field: 'link',
        after: `${PHRASE[OPPOSITE[way]]} ${item.key}`,
      })
      return made
    })()
    linkChanged('link.created', link, item.channelId)
    activityChanged(item)
    activityChanged(other)
    reply.code(201)
    return { link, item: other }
  })

  app.delete('/links/:id', async (request) => {
    const link = getLink(db, parse(idParams, request.params).id)
    if (!link) throw notFound('Link')
    let item: Item
    try {
      item = itemAccess(request, link.fromId).item
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) throw notFound('Link')
      throw error
    }
    checkCanWrite(request, item.channelId)
    const other = getItem(db, link.toId)
    const userId = currentUser(request).id
    db.transaction(() => {
      removeLink(db, link.id)
      record(db, {
        itemId: item.id,
        actorId: userId,
        field: 'link',
        before: `${PHRASE[wayFrom(link, item.id)]} ${other?.key ?? ''}`.trim(),
      })
      if (other)
        record(db, {
          itemId: other.id,
          actorId: userId,
          field: 'link',
          before: `${PHRASE[wayFrom(link, other.id)]} ${item.key}`,
        })
    })()
    linkChanged('link.deleted', link, item.channelId)
    activityChanged(item)
    if (other) activityChanged(other)
    return { ok: true }
  })
}
