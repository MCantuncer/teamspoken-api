import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, requireUser } from '../auth/guards.ts'
import { addToChannel, announceJoin } from '../channels/membership.ts'
import { getChannel, getRole, listMyChannels } from '../db/channels.ts'
import {
  consumeInvite,
  createInvite,
  findInvite,
  findUsableInvite,
  listUsableInvites,
  revokeInvite,
} from '../db/invites.ts'
import { badRequest, notFound, parse } from '../errors.ts'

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

const code = z.string().min(1).max(128)
const codeParams = z.object({ code })
const channelParams = z.object({ id: z.string().min(1).max(64) })
const channelInviteParams = z.object({ id: z.string().min(1).max(64), code })

const invalidInvite = () =>
  badRequest('invalid_invite', 'This invite is invalid, expired or used up')

export const inviteUrl = (publicUrl: string, inviteCode: string) =>
  `${publicUrl}/invite/${encodeURIComponent(inviteCode)}`

export async function inviteRoutes(app: FastifyInstance) {
  const { db, config } = app

  /** Public: is this invite usable, and which channel is it for? */
  app.get(
    '/invites/:code',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request) => {
      const params = parse(codeParams, request.params)
      const invite = findUsableInvite(db, params.code)
      const channel = invite && getChannel(db, invite.channel_id)
      if (!channel) return { valid: false, channel: null }
      return {
        valid: true,
        channel: { name: channel.name, initials: channel.initials, color: channel.color },
      }
    },
  )

  /** A signed-in user joins the invite's channel. Already a member: 200, no use consumed. */
  app.post(
    '/invites/:code/accept',
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 30, timeWindow: '10 minutes' } },
    },
    async (request, reply) => {
      const user = currentUser(request)
      const params = parse(codeParams, request.params)

      const result = db.transaction(() => {
        const invite = findInvite(db, params.code)
        if (!invite) throw invalidInvite()
        if (getRole(db, invite.channel_id, user.id))
          return { joined: false, channelId: invite.channel_id }
        const channelId = consumeInvite(db, params.code)
        if (!channelId) throw invalidInvite()
        addToChannel(db, channelId, user.id)
        return { joined: true, channelId }
      })()

      const channel = listMyChannels(db, user.id).find((each) => each.id === result.channelId)
      if (!channel) throw notFound('Channel')
      if (!result.joined) return { channel }
      announceJoin(app, channel.id, user.id)
      app.log.info({ userId: user.id, channelId: channel.id }, 'user joined a channel')
      return reply.code(201).send({ channel })
    },
  )

  app.get('/channels/:id/invites', { preHandler: requireUser }, async (request) => {
    const { id } = parse(channelParams, request.params)
    const { channel } = channelAccess(request, id, 'admin')
    const invites = listUsableInvites(db, channel.id).map((invite) => ({
      ...invite,
      url: inviteUrl(config.PUBLIC_URL, invite.code),
    }))
    return { invites }
  })

  app.post('/channels/:id/invites', { preHandler: requireUser }, async (request, reply) => {
    const user = currentUser(request)
    const { id } = parse(channelParams, request.params)
    const { channel } = channelAccess(request, id, 'admin')
    const { maxUses, expiresInHours } = parse(createInviteBody, request.body)
    const inviteCode = createInvite(db, {
      channelId: channel.id,
      createdBy: user.id,
      maxUses,
      expiresAt: Date.now() + expiresInHours * HOUR_MS,
    })
    return reply.code(201).send({ code: inviteCode, url: inviteUrl(config.PUBLIC_URL, inviteCode) })
  })

  app.delete('/channels/:id/invites/:code', { preHandler: requireUser }, async (request) => {
    const params = parse(channelInviteParams, request.params)
    const { channel } = channelAccess(request, params.id, 'admin')
    if (!revokeInvite(db, channel.id, params.code)) throw notFound('Invite')
    return { ok: true }
  })
}
