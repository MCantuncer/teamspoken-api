import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  atLeast,
  channelAccess,
  currentUser,
  outranks,
  requireUser,
  roomAccess,
} from '../auth/guards.ts'
import { endVoiceCalls } from '../channels/membership.ts'
import { voiceRightsOf } from '../channels/moderation.ts'
import type { ChannelRole } from '../db/channels.ts'
import { getMember, getRole } from '../db/channels.ts'
import { createMessage, deleteMessage, getMessage, listMessages } from '../db/messages.ts'
import { createRoom, deleteRoom, listRooms, moveRoom, type Room, updateRoom } from '../db/rooms.ts'
import { AppError, forbidden, notFound, parse } from '../errors.ts'
import { createVoiceToken } from '../livekit/tokens.ts'
import type { RoomWithVoice } from '../realtime/events.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })
const roomName = z.string().trim().min(1).max(50)
/** `voiceEnabled: false` makes a chat-only room. */
const createRoomBody = z.object({ name: roomName, voiceEnabled: z.boolean().optional() })
const patchRoomBody = z
  .object({
    name: roomName.optional(),
    chatEnabled: z.boolean().optional(),
    voiceEnabled: z.boolean().optional(),
    position: z.number().int().min(0).max(10_000).optional(),
  })
  .refine(
    (body) =>
      body.name !== undefined ||
      body.chatEnabled !== undefined ||
      body.voiceEnabled !== undefined ||
      body.position !== undefined,
    { message: 'Nothing to update' },
  )
const messagesQuery = z.object({
  before: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
const messageBody = z.object({
  body: z
    .string()
    .refine((value) => value.trim().length > 0, 'Message cannot be empty')
    .refine((value) => value.length <= 4000, 'Message must be at most 4000 characters'),
})

export async function roomRoutes(app: FastifyInstance) {
  const { db, config, hub, voice } = app
  app.addHook('preHandler', requireUser)

  const withVoice = (room: Room): RoomWithVoice => ({ ...room, voice: voice.usersIn(room.id) })

  /** Managers and up write when a room's chat is off; nobody timed out writes. */
  function checkCanWrite(room: Room, role: ChannelRole, userId: string) {
    if (!room.chatEnabled && !atLeast(role, 'manager')) {
      throw new AppError(403, 'chat_disabled', 'Chat in this room is turned off')
    }
    const until = getMember(db, room.channelId, userId)?.timedOutUntil
    if (until) throw new AppError(403, 'timed_out', 'You are timed out for now')
  }
  const roomId = (params: unknown) => parse(idParams, params).id

  app.get('/channels/:id/rooms', async (request) => {
    const { channel } = channelAccess(request, roomId(request.params))
    return { rooms: listRooms(db, channel.id).map(withVoice) }
  })

  app.post('/channels/:id/rooms', async (request, reply) => {
    const { channel } = channelAccess(request, roomId(request.params), 'admin')
    const { name, voiceEnabled } = parse(createRoomBody, request.body)
    const room = withVoice(createRoom(db, channel.id, name, { voiceEnabled }))
    hub.toChannel(channel.id, { type: 'room.created', data: room })
    return reply.code(201).send({ room })
  })

  app.patch('/rooms/:id', async (request) => {
    const { room: existing } = roomAccess(request, roomId(request.params), 'admin')
    const patch = parse(patchRoomBody, request.body)
    const { room, moved } = db.transaction(() => {
      const updated = updateRoom(db, existing.id, patch) ?? existing
      const moved = patch.position === undefined ? [] : moveRoom(db, updated, patch.position)
      const room = moved.find((each) => each.id === updated.id) ?? updated
      return { room, moved: moved.filter((each) => each.id !== updated.id) }
    })()
    // Turning voice off ends the room's call: the people in it are let go.
    if (existing.voiceEnabled && !room.voiceEnabled) endVoiceCalls(app, [room.id])
    const result = withVoice(room)
    hub.toChannel(room.channelId, { type: 'room.updated', data: result })
    // Moving a room shifts its neighbours too.
    for (const other of moved) {
      hub.toChannel(other.channelId, { type: 'room.updated', data: withVoice(other) })
    }
    return { room: result }
  })

  app.delete('/rooms/:id', async (request) => {
    const { room } = roomAccess(request, roomId(request.params), 'admin')
    deleteRoom(db, room.id)
    endVoiceCalls(app, [room.id])
    hub.toChannel(room.channelId, {
      type: 'room.deleted',
      data: { id: room.id, channelId: room.channelId },
    })
    return { ok: true }
  })

  app.get('/rooms/:id/messages', async (request) => {
    const { room } = roomAccess(request, roomId(request.params))
    const { before, limit } = parse(messagesQuery, request.query)
    return listMessages(db, { roomId: room.id, before, limit })
  })

  app.post(
    '/rooms/:id/messages',
    { config: { rateLimit: { max: 30, timeWindow: '10 seconds' } } },
    async (request, reply) => {
      const user = currentUser(request)
      const { room, role } = roomAccess(request, roomId(request.params))
      checkCanWrite(room, role, user.id)
      const { body } = parse(messageBody, request.body)
      const message = createMessage(db, { roomId: room.id, authorId: user.id, body: body.trim() })
      hub.toChannel(room.channelId, { type: 'message.created', data: message })
      return reply.code(201).send({ message })
    },
  )

  // "Is typing…": the client sends this every few seconds while its composer has text. Nothing is
  // stored; everyone else in the channel is told, and their clients forget it after a few seconds.
  app.post(
    '/rooms/:id/typing',
    { config: { rateLimit: { max: 20, timeWindow: '10 seconds' } } },
    async (request, reply) => {
      const user = currentUser(request)
      const { room, role } = roomAccess(request, roomId(request.params))
      checkCanWrite(room, role, user.id)
      hub.toChannelExcept(room.channelId, user.id, {
        type: 'typing.started',
        data: { roomId: room.id, userId: user.id },
      })
      return reply.code(204).send()
    },
  )

  app.post('/rooms/:id/voice-token', async (request) => {
    const user = currentUser(request)
    const { room } = roomAccess(request, roomId(request.params))
    if (!room.voiceEnabled) {
      throw new AppError(403, 'voice_disabled', 'This room is chat only')
    }
    const member = getMember(db, room.channelId, user.id)
    if (!member) throw notFound('Room')
    const rights = voiceRightsOf(member)
    return { token: await createVoiceToken(config, user, room.id, rights), url: config.LIVEKIT_URL }
  })

  /**
   * Deletes a message: your own, or, for managers and up, anyone's who ranks below you (someone
   * who has left the channel counts as a member).
   */
  app.delete('/messages/:id', async (request) => {
    const user = currentUser(request)
    const message = getMessage(db, parse(idParams, request.params).id)
    if (!message) throw notFound('Message')
    const { room, role } = roomAccess(request, message.roomId)
    if (message.authorId !== user.id) {
      const authorRole = getRole(db, room.channelId, message.authorId) ?? 'member'
      if (!atLeast(role, 'manager') || !outranks(role, authorRole)) {
        throw forbidden('You cannot delete this message')
      }
      app.log.info(
        { channelId: room.channelId, by: user.id, messageId: message.id },
        'message deleted',
      )
    }
    deleteMessage(db, message.id)
    hub.toChannel(room.channelId, {
      type: 'message.deleted',
      data: { id: message.id, roomId: room.id },
    })
    return { ok: true }
  })
}
