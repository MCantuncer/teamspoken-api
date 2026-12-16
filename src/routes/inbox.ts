import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { parse } from '../errors.ts'
import { listInbox, markRead } from '../inbox/inbox.ts'

const listQuery = z.object({
  /** Items older than this (an item's createdAt), for the next page. */
  before: z.iso
    .datetime({ offset: true })
    .transform((value) => Date.parse(value))
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

const readBody = z.union([
  z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(200) }),
  z.object({ all: z.literal(true) }),
])

/** My Inbox: what happened that is for me, newest first, and marking it read. */
export async function inboxRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  app.get('/me/inbox', async (request) => {
    const { before, limit } = parse(listQuery, request.query)
    return listInbox(db, currentUser(request).id, before, limit)
  })

  app.post('/me/inbox/read', async (request) => {
    const body = parse(readBody, request.body)
    const userId = currentUser(request).id
    const ids = markRead(db, userId, 'all' in body ? 'all' : body.ids)
    // My other tabs and devices take the same items off their count.
    if (ids.length) hub.toUsers([userId], { type: 'inbox.read', data: { ids } })
    return { ids }
  })
}
