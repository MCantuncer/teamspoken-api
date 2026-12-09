import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { nicknameSchema, randomAvatarColor } from '../auth/profile.ts'
import { clearSessionCookie, startSession } from '../auth/session.ts'
import { consumeInvite } from '../db/invites.ts'
import { deleteSession } from '../db/sessions.ts'
import { countUsers, createUser, isNicknameTaken } from '../db/users.ts'
import { badRequest, conflict, parse } from '../errors.ts'

const joinBody = z.object({
  code: z.string().min(1).max(128),
  nickname: nicknameSchema,
})

export async function authRoutes(app: FastifyInstance) {
  const { db, config } = app

  app.post(
    '/auth/join',
    { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { code, nickname } = parse(joinBody, request.body)

      const user = db.transaction(() => {
        // Check the invite first so outsiders cannot probe nicknames. Throwing rolls back.
        if (!consumeInvite(db, code)) {
          throw badRequest('invalid_invite', 'This invite is invalid, expired or used up')
        }
        if (isNicknameTaken(db, nickname)) {
          throw conflict('nickname_taken', 'That nickname is already taken')
        }
        // The very first member (who can only have joined via the bootstrap invite) owns the group.
        const role = countUsers(db) === 0 ? 'owner' : 'member'
        return createUser(db, { nickname, color: randomAvatarColor(), role })
      })()

      startSession(db, config, reply, user.id)
      app.log.info({ userId: user.id, role: user.role }, 'user joined')
      return reply.code(201).send({ user })
    },
  )

  app.post('/auth/logout', { preHandler: requireUser }, async (request, reply) => {
    currentUser(request)
    if (request.sessionHash) {
      deleteSession(db, request.sessionHash)
      app.hub.disconnectSession(request.sessionHash)
    }
    clearSessionCookie(config, reply)
    return { ok: true }
  })
}
