import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, outranks, requireUser } from '../auth/guards.ts'
import { colorSchema, randomAvatarColor } from '../auth/profile.ts'
import { endVoiceCalls, removeFromChannel, withPresence } from '../channels/membership.ts'
import { announceMember } from '../channels/moderation.ts'
import {
  addMember,
  CHANNEL_KINDS,
  createChannelWithLounge,
  deleteChannel,
  getChannelIcon,
  getMember,
  listMembers,
  listMyChannels,
  memberIds,
  setRole,
  updateChannel,
} from '../db/channels.ts'
import { listRooms } from '../db/rooms.ts'
import { getAccount } from '../db/users.ts'
import { requireWorkProfile } from '../db/workProfiles.ts'
import { AppError, badRequest, conflict, forbidden, notFound, parse } from '../errors.ts'
import { fileKeysOf, purgeFiles } from '../files/purge.ts'
import { taskFileKeys } from '../tasks/comments.ts'

const channelParams = z.object({ id: z.string().min(1).max(64) })
const memberParams = z.object({
  id: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
})

const channelName = z.string().trim().min(1).max(50)

/** 1 to 3 letters or digits (no emoji or symbols), stored upper-cased. */
const initialsSchema = z
  .string()
  .transform((value) => value.normalize('NFC').trim().toUpperCase())
  .pipe(z.string().regex(/^[\p{L}\p{N}]{1,3}$/u, 'Initials must be 1 to 3 letters or digits'))

const createChannelBody = z.object({
  name: channelName,
  initials: initialsSchema.optional(),
  color: colorSchema.optional(),
  // Older apps send none: the channel is Friends, with today's defaults.
  kind: z.enum(CHANNEL_KINDS).optional(),
})

const patchChannelBody = z
  .object({
    name: channelName.optional(),
    // null goes back to initials derived from the name
    initials: initialsSchema.nullable().optional(),
    color: colorSchema.optional(),
    invitePolicy: z.enum(['admins', 'everyone']).optional(),
    // Up to 6 hours, as Discord allows; the app offers a few steps (off, 5 s … 5 min).
    slowModeSeconds: z
      .number()
      .int()
      .min(0)
      .max(6 * 60 * 60)
      .optional(),
    // Calendar and Tasks are off in every channel until an admin turns them on.
    calendarEnabled: z.boolean().optional(),
    tasksEnabled: z.boolean().optional(),
    // Only the owner changes what the channel is for; its other settings stay as they are.
    kind: z.enum(CHANNEL_KINDS).optional(),
    funEnabled: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to update',
  })

const patchMemberBody = z.object({ role: z.enum(['owner', 'admin', 'manager', 'member']) })

export async function channelRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  app.get('/channels', async (request) => ({
    channels: listMyChannels(db, currentUser(request).id),
  }))

  app.post(
    '/channels',
    { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const user = currentUser(request)
      const body = parse(createChannelBody, request.body)
      // Anyone can sign up, so a new channel (and with it uploads and calls of one's own) waits
      // for a confirmed email. Invites need none: whoever sent one vouches for the person.
      const account = getAccount(db, user.id)
      if (!account.emailVerified) {
        throw new AppError(
          403,
          'email_unconfirmed',
          account.email
            ? 'Confirm your email to create a channel. The link is in your inbox.'
            : 'Add and confirm an email in Settings to create a channel.',
        )
      }
      if (body.kind === 'work') requireWorkProfile(db, user.id)
      const channel = db.transaction(() => {
        const created = createChannelWithLounge(db, {
          name: body.name,
          initials: body.initials ?? null,
          color: body.color ?? randomAvatarColor(),
          ...(body.kind ? { kind: body.kind } : {}),
        })
        addMember(db, created.id, user.id, 'owner')
        return { ...created, role: 'owner' as const }
      })()
      hub.toUsers([user.id], { type: 'channel.created', data: channel })
      return reply.code(201).send({ channel })
    },
  )

  app.patch('/channels/:id', async (request) => {
    const { id } = parse(channelParams, request.params)
    const { channel: existing, role } = channelAccess(request, id, 'admin')
    const patch = parse(patchChannelBody, request.body)
    if (patch.kind !== undefined && patch.kind !== existing.kind && role !== 'owner') {
      throw forbidden('Only the owner changes what the channel is for')
    }
    const channel = updateChannel(db, existing.id, patch) ?? existing
    hub.toChannel(channel.id, { type: 'channel.updated', data: channel })
    return { channel: { ...channel, role } }
  })

  app.delete('/channels/:id', async (request) => {
    const { id } = parse(channelParams, request.params)
    const { channel } = channelAccess(request, id, 'owner')
    const recipients = memberIds(db, channel.id)
    const roomIds = listRooms(db, channel.id).map((room) => room.id)
    const keys = [...fileKeysOf(app, roomIds), ...taskFileKeys(db, { channelId: channel.id })]
    const icon = getChannelIcon(db, channel.id)
    if (icon) keys.push(icon.key)
    deleteChannel(db, channel.id)
    purgeFiles(app, keys)
    endVoiceCalls(app, roomIds)
    hub.toUsers(recipients, { type: 'channel.deleted', data: { id: channel.id } })
    return { ok: true }
  })

  app.get('/channels/:id/members', async (request) => {
    const { id } = parse(channelParams, request.params)
    const { channel } = channelAccess(request, id)
    return { members: listMembers(db, channel.id).map((member) => withPresence(app, member)) }
  })

  /**
   * Changes someone's role. Admins and the owner give and take Manager and Admin, on people ranked
   * below them (so an admin cannot demote another admin; the owner can). `role: "owner"` is the
   * owner's alone and hands the channel over; the old owner becomes an admin.
   */
  app.patch('/channels/:id/members/:userId', async (request) => {
    const me = currentUser(request)
    const params = parse(memberParams, request.params)
    const { role } = parse(patchMemberBody, request.body)
    const { channel, role: myRole } = channelAccess(
      request,
      params.id,
      role === 'owner' ? 'owner' : 'admin',
    )
    if (params.userId === me.id) {
      throw badRequest('invalid_role_change', 'You cannot change your own role')
    }
    const changed = db.transaction(() => {
      const target = getMember(db, channel.id, params.userId)
      if (!target) throw notFound('Member')
      if (!outranks(myRole, target.role)) throw forbidden('You cannot change this member’s role')
      if (role === 'owner') {
        setRole(db, channel.id, me.id, 'admin')
        setRole(db, channel.id, params.userId, 'owner')
        return [me.id, params.userId]
      }
      setRole(db, channel.id, params.userId, role)
      return [params.userId]
    })()
    for (const userId of changed) announceMember(app, channel.id, userId)
    const member = getMember(db, channel.id, params.userId)
    if (!member) throw notFound('Member')
    app.log.info(
      { channelId: channel.id, by: me.id, userId: params.userId, role },
      'channel role changed',
    )
    return { member: withPresence(app, member) }
  })

  /** Removing yourself leaves the channel; removing someone else is a kick. */
  app.delete('/channels/:id/members/:userId', async (request) => {
    const me = currentUser(request)
    const params = parse(memberParams, request.params)
    const leaving = params.userId === me.id
    const { channel, role } = channelAccess(request, params.id, leaving ? 'member' : 'manager')
    if (leaving) {
      if (role === 'owner') {
        throw conflict(
          'owner_cannot_leave',
          'Transfer ownership to another member or delete the channel first',
        )
      }
    } else {
      const target = getMember(db, channel.id, params.userId)
      if (!target) throw notFound('Member')
      // Only people ranked below you: the owner removes anyone, admins managers and members,
      // managers members.
      if (!outranks(role, target.role)) throw forbidden('You cannot remove this member')
    }
    removeFromChannel(app, channel.id, params.userId, !leaving)
    if (!leaving)
      app.log.info({ channelId: channel.id, by: me.id, userId: params.userId }, 'member kicked')
    return { ok: true }
  })
}
