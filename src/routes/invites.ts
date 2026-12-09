import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { createInvite, findUsableInvite } from '../db/invites.ts'
import { parse } from '../errors.ts'

const HOUR_MS = 60 * 60 * 1000

const createInviteBody = z.object({
  maxUses: z.number().int().min(1).max(100).default(1),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24 * 7),
})

const codeParams = z.object({ code: z.string().min(1).max(128) })

export const inviteUrl = (publicUrl: string, code: string) =>
  `${publicUrl}/invite/${encodeURIComponent(code)}`

export async function inviteRoutes(app: FastifyInstance) {
  const { db, config } = app

  app.get(
    '/invites/:code',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request) => {
      const { code } = parse(codeParams, request.params)
      return { valid: findUsableInvite(db, code) !== undefined, groupName: config.GROUP_NAME }
    },
  )

  app.post('/invites', { preHandler: requireUser }, async (request, reply) => {
    const user = currentUser(request)
    const { maxUses, expiresInHours } = parse(createInviteBody, request.body)
    const code = createInvite(db, {
      createdBy: user.id,
      maxUses,
      expiresAt: Date.now() + expiresInHours * HOUR_MS,
    })
    return reply.code(201).send({ code, url: inviteUrl(config.PUBLIC_URL, code) })
  })
}
