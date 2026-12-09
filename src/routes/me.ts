import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { colorSchema, nicknameSchema } from '../auth/profile.ts'
import { listMyChannels, setDockOrder } from '../db/channels.ts'
import { isNicknameTaken, updateUser } from '../db/users.ts'
import { badRequest, conflict, parse, unauthorized } from '../errors.ts'

const patchMeBody = z
  .object({ nickname: nicknameSchema.optional(), color: colorSchema.optional() })
  .refine((body) => body.nickname !== undefined || body.color !== undefined, {
    message: 'Nothing to update',
  })

const dockOrderBody = z.object({
  channelIds: z.array(z.string().min(1).max(64)).max(1000),
})

export async function meRoutes(app: FastifyInstance) {
  const { db } = app
  app.addHook('preHandler', requireUser)

  app.get('/me', async (request) => ({ user: currentUser(request) }))

  app.patch('/me', async (request) => {
    const me = currentUser(request)
    const patch = parse(patchMeBody, request.body)
    const user = db.transaction(() => {
      if (patch.nickname !== undefined && isNicknameTaken(db, patch.nickname, me.id)) {
        throw conflict('nickname_taken', 'That nickname is already taken')
      }
      return updateUser(db, me.id, patch)
    })()
    if (!user) throw unauthorized()
    app.hub.toContacts(user.id, { type: 'user.updated', data: user })
    return { user }
  })

  /** Reorders the dock: `channelIds` must list each of the user's channels exactly once. */
  app.put('/me/channels/order', async (request) => {
    const me = currentUser(request)
    const { channelIds } = parse(dockOrderBody, request.body)
    const channels = db.transaction(() => {
      const mine = new Set(listMyChannels(db, me.id).map((channel) => channel.id))
      const given = new Set(channelIds)
      const exact =
        given.size === channelIds.length &&
        given.size === mine.size &&
        channelIds.every((id) => mine.has(id))
      if (!exact) {
        throw badRequest('validation_error', 'channelIds must list each of your channels once')
      }
      setDockOrder(db, me.id, channelIds)
      return listMyChannels(db, me.id)
    })()
    app.hub.toUsers([me.id], {
      type: 'dock.updated',
      data: { channelIds: channels.map((channel) => channel.id) },
    })
    return { channels }
  })
}
