import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireOwner, requireUser } from '../auth/guards.ts'
import { createMessage, listMessages } from '../db/messages.ts'
import { createRoom, deleteRoom, getRoom, listRooms, type Room, renameRoom } from '../db/rooms.ts'
import { notFound, parse } from '../errors.ts'
import { createVoiceToken } from '../livekit/tokens.ts'

const roomParams = z.object({ id: z.string().min(1).max(64) })
const roomBody = z.object({ name: z.string().trim().min(1).max(50) })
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

  const withVoice = (room: Room) => ({ ...room, voice: voice.usersIn(room.id) })
  const findRoom = (params: unknown) => {
    const { id } = parse(roomParams, params)
    const room = getRoom(db, id)
    if (!room) throw notFound('Room')
    return room
  }

  app.get('/rooms', { preHandler: requireUser }, async () => ({
    rooms: listRooms(db).map(withVoice),
  }))

  app.post('/rooms', { preHandler: requireOwner }, async (request, reply) => {
    const { name } = parse(roomBody, request.body)
    const room = withVoice(createRoom(db, name))
    hub.broadcast({ type: 'room.created', data: room })
    return reply.code(201).send({ room })
  })

  app.patch('/rooms/:id', { preHandler: requireOwner }, async (request) => {
    const existing = findRoom(request.params)
    const { name } = parse(roomBody, request.body)
    const room = withVoice(renameRoom(db, existing.id, name) ?? existing)
    hub.broadcast({ type: 'room.updated', data: room })
    return { room }
  })

  app.delete('/rooms/:id', { preHandler: requireOwner }, async (request) => {
    const room = findRoom(request.params)
    deleteRoom(db, room.id)
    voice.clear(room.id)
    hub.broadcast({ type: 'room.deleted', data: { id: room.id } })
    return { ok: true }
  })

  app.get('/rooms/:id/messages', { preHandler: requireUser }, async (request) => {
    const room = findRoom(request.params)
    const { before, limit } = parse(messagesQuery, request.query)
    return listMessages(db, { roomId: room.id, before, limit })
  })

  app.post(
    '/rooms/:id/messages',
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 30, timeWindow: '10 seconds' } },
    },
    async (request, reply) => {
      const user = currentUser(request)
      const room = findRoom(request.params)
      const { body } = parse(messageBody, request.body)
      const message = createMessage(db, { roomId: room.id, authorId: user.id, body: body.trim() })
      hub.broadcast({ type: 'message.created', data: message })
      return reply.code(201).send({ message })
    },
  )

  app.post('/rooms/:id/voice-token', { preHandler: requireUser }, async (request) => {
    const user = currentUser(request)
    const room = findRoom(request.params)
    return { token: await createVoiceToken(config, user, room.id), url: config.LIVEKIT_URL }
  })
}
