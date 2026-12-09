import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { nicknameSchema, randomAvatarColor } from '../auth/profile.ts'
import { clearSessionCookie, startSession } from '../auth/session.ts'
import { addToChannel, announceJoin } from '../channels/membership.ts'
import { getChannel } from '../db/channels.ts'
import { consumeInvite } from '../db/invites.ts'
import { deleteSession } from '../db/sessions.ts'
import { createUser, isNicknameTaken } from '../db/users.ts'
import { badRequest, conflict, parse } from '../errors.ts'

const joinBody = z.object({
  code: z.string().min(1).max(128),
  nickname: nicknameSchema,
})

export async function authRoutes(app: FastifyInstance) {
  const { db, config } = app

  /** Sign-up: an invite creates the account and makes it a member of the invite's channel. */
  app.post(
    '/auth/join',
    { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { code, nickname } = parse(joinBody, request.body)

      const { user, channel } = db.transaction(() => {
        // Check the invite first so outsiders cannot probe nicknames. Throwing rolls back.
        const channelId = consumeInvite(db, code)
        const channel = channelId && getChannel(db, channelId)
        if (!channel) {
          throw badRequest('invalid_invite', 'This invite is invalid, expired or used up')
        }
        if (isNicknameTaken(db, nickname)) {
          throw conflict('nickname_taken', 'That nickname is already taken')
        }
        const user = createUser(db, { nickname, color: randomAvatarColor() })
        const role = addToChannel(db, channel.id, user.id)
        return { user, channel: { ...channel, role } }
      })()

      startSession(db, config, reply, user.id)
      announceJoin(app, channel.id, user.id)
      app.log.info({ userId: user.id, channelId: channel.id, role: channel.role }, 'user joined')
      return reply.code(201).send({ user, channel })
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
