import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { colorSchema, nicknameSchema } from '../auth/profile.ts'
import { isNicknameTaken, listUsers, updateUser } from '../db/users.ts'
import { conflict, parse, unauthorized } from '../errors.ts'

const patchMeBody = z
  .object({ nickname: nicknameSchema.optional(), color: colorSchema.optional() })
  .refine((body) => body.nickname !== undefined || body.color !== undefined, {
    message: 'Nothing to update',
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
    app.hub.broadcast({ type: 'user.updated', data: user })
    return { user }
  })

  app.get('/users', async () => {
    const online = app.hub.onlineUserIds()
    return { users: listUsers(db).map((user) => ({ ...user, online: online.has(user.id) })) }
  })
}
