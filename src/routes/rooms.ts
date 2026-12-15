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
import { checkMeetingOpen, readersOf, roomView } from '../calendar/meetingRooms.ts'
import { endVoiceCalls } from '../channels/membership.ts'
import { checkCanWrite as checkWrite, voiceRightsOf } from '../channels/moderation.ts'
import type { ChannelRole } from '../db/channels.ts'
import { getChannel, getMember, getRole, memberIds } from '../db/channels.ts'
import { attachFile, fileKeysOfMessage, getFile, toFileInfo } from '../db/files.ts'
import {
  addReaction,
  countMessagesSince,
  createMessage,
  deleteMessage,
  editMessage,
  getMessage,
  lastMessageAt,
  listMessages,
  MAX_REACTIONS_PER_MESSAGE,
  removeMessage,
  removeReaction,
  replyIdsOf,
} from '../db/messages.ts'
import { createRoom, deleteRoom, listRooms, moveRoom, type Room, updateRoom } from '../db/rooms.ts'
import { heldAt } from '../db/users.ts'
import { AppError, forbidden, notFound, parse } from '../errors.ts'
import { fileKeysOf, purgeFiles } from '../files/purge.ts'
import { createVoiceToken } from '../livekit/tokens.ts'
import type { RoomWithVoice, ServerEvent } from '../realtime/events.ts'
import { isNewAccount } from '../safety/holds.ts'

/** Messages a minute that an account younger than NEW_ACCOUNT_HOURS may send. */
export const NEW_ACCOUNT_MESSAGES_PER_MINUTE = 10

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
const messageText = z
  .string()
  .refine((value) => value.length <= 4000, 'Message must be at most 4000 characters')
const messageBody = z
  .object({
    body: messageText.default(''),
    /** An image or voice message uploaded to this room by the sender (`POST /rooms/:id/files`). */
    fileId: z.string().min(1).max(64).optional(),
    /** The message in this room that this one answers. */
    replyToId: z.string().min(1).max(64).optional(),
  })
  .refine(
    (value) => value.body.trim().length > 0 || value.fileId !== undefined,
    'Message cannot be empty',
  )

const editBody = z.object({ body: messageText })

/**
 * One emoji as people type it: a pictograph, a flag or a keycap, with the skin tones and joiners
 * that may follow. Anything else (text, several emoji) is refused, so a reaction is always one
 * small picture.
 */
const EMOJI =
  /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}])*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)$/u
const reactionParams = z.object({
  id: z.string().min(1).max(64),
  emoji: z.string().min(1).max(40).regex(EMOJI, 'Not an emoji'),
})

/** How a body names a person: `<@` their id `>`. Clients draw it as @ and their current nickname. */
const MENTION = /<@([0-9A-HJKMNP-TV-Z]{26})>/g

export async function roomRoutes(app: FastifyInstance) {
  const { db, config, hub } = app
  app.addHook('preHandler', requireUser)

  /** A meeting's room follows its meeting: it is renamed, moved and removed only through it. */
  const checkNotMeetingRoom = (room: Room) => {
    if (room.meetingId) {
      throw new AppError(403, 'meeting_room', 'This room belongs to a meeting; change the meeting')
    }
  }
  const withVoice = (room: Room): RoomWithVoice => roomView(app, room)
  /** A room's chat events go to whoever reads it: a meeting room's guests, or the channel. */
  const toReaders = (room: Room, event: ServerEvent) => hub.toUsers(readersOf(db, room), event)

  const checkCanWrite = (room: Room, role: ChannelRole, userId: string) =>
    checkWrite(db, room, role, userId)
  const roomId = (params: unknown) => parse(idParams, params).id

  /** The channel members a body names, each once, in the order named. */
  const mentionsIn = (body: string, channelId: string): string[] => {
    const named = [...new Set([...body.matchAll(MENTION)].map((match) => match[1] as string))]
    if (!named.length) return []
    const members = new Set(memberIds(db, channelId))
    return named.filter((id) => members.has(id))
  }

  /** Slow mode: a member waits the channel's seconds between messages in a room. */
  const checkSlowMode = (room: Room, role: ChannelRole, userId: string) => {
    if (atLeast(role, 'manager')) return
    const seconds = getChannel(db, room.channelId)?.slowModeSeconds ?? 0
    if (!seconds) return
    const now = Date.now()
    const last = lastMessageAt(db, userId, room.id, now - seconds * 1000)
    if (last === undefined) return
    const retryAfter = Math.max(1, Math.ceil((last + seconds * 1000 - now) / 1000))
    throw new AppError(
      429,
      'slow_mode',
      `Slow mode is on. You can write again in ${retryAfter} s.`,
      {
        retryAfter,
      },
    )
  }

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
    checkNotMeetingRoom(existing)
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
    checkNotMeetingRoom(room)
    const keys = fileKeysOf(app, [room.id])
    deleteRoom(db, room.id)
    purgeFiles(app, keys)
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
      const { body, fileId, replyToId } = parse(messageBody, request.body)
      const answered = replyToId === undefined ? undefined : getMessage(db, replyToId)
      if (replyToId !== undefined && (answered?.roomId !== room.id || answered.removedAt)) {
        throw new AppError(400, 'invalid_reply', 'That message is no longer here')
      }
      checkSlowMode(room, role, user.id)
      if (
        isNewAccount(app, user.id) &&
        countMessagesSince(db, user.id, Date.now() - 60_000) >= NEW_ACCOUNT_MESSAGES_PER_MINUTE
      ) {
        throw new AppError(
          429,
          'new_account_slow_down',
          `New accounts can send ${NEW_ACCOUNT_MESSAGES_PER_MINUTE} messages a minute. Try again in a moment.`,
        )
      }
      const message = db.transaction(() => {
        const text = body.trim()
        const created = createMessage(db, {
          roomId: room.id,
          authorId: user.id,
          body: text,
          replyToId,
          mentions: mentionsIn(text, room.channelId),
        })
        if (!fileId) return created
        if (
          !attachFile(db, { fileId, messageId: created.id, roomId: room.id, uploaderId: user.id })
        ) {
          throw new AppError(400, 'invalid_file', 'That file cannot be sent here')
        }
        const file = getFile(db, fileId)
        return { ...created, file: file ? toFileInfo(file) : null }
      })()
      toReaders(room, { type: 'message.created', data: message })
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
      hub.toUsers(
        readersOf(db, room).filter((id) => id !== user.id),
        {
          type: 'typing.started',
          data: { roomId: room.id, userId: user.id },
        },
      )
      return reply.code(204).send()
    },
  )

  app.post('/rooms/:id/voice-token', async (request) => {
    const user = currentUser(request)
    const { room } = roomAccess(request, roomId(request.params))
    if (!room.voiceEnabled) {
      throw new AppError(403, 'voice_disabled', 'This room is chat only')
    }
    checkMeetingOpen(db, room)
    const member = getMember(db, room.channelId, user.id)
    if (!member) throw notFound('Room')
    const rights = voiceRightsOf(member, heldAt(db, user.id) !== null)
    return { token: await createVoiceToken(config, user, room.id, rights), url: config.LIVEKIT_URL }
  })

  /**
   * Deletes your own message, for good. Managers and up remove someone else's (anyone ranked below
   * them; someone who has left counts as a member): it stays in place as "Message removed" with no
   * text or file, and a copy of its text goes to Speik's admins.
   */
  app.delete('/messages/:id', async (request) => {
    const user = currentUser(request)
    const message = getMessage(db, parse(idParams, request.params).id)
    if (!message) throw notFound('Message')
    const { room, role } = roomAccess(request, message.roomId)
    const keys = fileKeysOfMessage(db, message.id)
    const replies = replyIdsOf(db, message.id)
    if (message.authorId !== user.id) {
      const authorRole = getRole(db, room.channelId, message.authorId) ?? 'member'
      if (!atLeast(role, 'manager') || !outranks(role, authorRole)) {
        throw forbidden('You cannot delete this message')
      }
      if (message.removedAt) return { ok: true }
      db.transaction(() =>
        removeMessage(db, message, { channelId: room.channelId, roomName: room.name, by: user.id }),
      )()
      purgeFiles(app, keys)
      app.log.info(
        { channelId: room.channelId, by: user.id, messageId: message.id },
        'message removed by a moderator',
      )
      const removed = getMessage(db, message.id)
      if (removed) toReaders(room, { type: 'message.updated', data: removed })
    } else {
      // A removed message stays as it is: its author cannot wipe the trace.
      if (message.removedAt) throw forbidden('A moderator removed this message')
      // The attached image or voice message goes too: its row with the message, its bytes after.
      deleteMessage(db, message.id)
      purgeFiles(app, keys)
      toReaders(room, {
        type: 'message.deleted',
        data: { id: message.id, roomId: room.id },
      })
    }
    // Its replies' quotes change: gone, or "Message removed".
    for (const id of replies) {
      const reply = getMessage(db, id)
      if (reply) toReaders(room, { type: 'message.updated', data: reply })
    }
    return { ok: true }
  })

  /** Rewrites your own message's text. Its image or voice message stays as sent. */
  app.patch(
    '/messages/:id',
    { config: { rateLimit: { max: 30, timeWindow: '10 seconds' } } },
    async (request) => {
      const user = currentUser(request)
      const existing = getMessage(db, parse(idParams, request.params).id)
      if (!existing) throw notFound('Message')
      const { room, role } = roomAccess(request, existing.roomId)
      if (existing.authorId !== user.id) throw forbidden('You can only edit your own messages')
      if (existing.removedAt) throw forbidden('A moderator removed this message')
      checkCanWrite(room, role, user.id)
      const body = parse(editBody, request.body).body.trim()
      if (!body && !existing.file) {
        throw new AppError(400, 'validation_error', 'Message cannot be empty')
      }
      if (body === existing.body) return { message: existing }
      const message = editMessage(db, existing.id, {
        body,
        mentions: mentionsIn(body, room.channelId),
      })
      if (!message) throw notFound('Message')
      toReaders(room, { type: 'message.updated', data: message })
      return { message }
    },
  )

  /** Puts your emoji on a message. Doing it twice changes nothing. */
  app.put(
    '/messages/:id/reactions/:emoji',
    { config: { rateLimit: { max: 40, timeWindow: '10 seconds' } } },
    async (request) => {
      const user = currentUser(request)
      const { id, emoji } = parse(reactionParams, request.params)
      const existing = getMessage(db, id)
      if (!existing) throw notFound('Message')
      const { room, role } = roomAccess(request, existing.roomId)
      checkCanWrite(room, role, user.id)
      if (existing.removedAt) throw forbidden('A moderator removed this message')
      if (
        existing.reactions.length >= MAX_REACTIONS_PER_MESSAGE &&
        !existing.reactions.some((reaction) => reaction.emoji === emoji)
      ) {
        throw new AppError(
          400,
          'too_many_reactions',
          `A message can carry ${MAX_REACTIONS_PER_MESSAGE} different emoji`,
        )
      }
      if (!addReaction(db, id, user.id, emoji)) return { message: existing }
      const message = getMessage(db, id)
      if (!message) throw notFound('Message')
      toReaders(room, { type: 'message.updated', data: message })
      return { message }
    },
  )

  /** Takes your emoji off a message. */
  app.delete(
    '/messages/:id/reactions/:emoji',
    { config: { rateLimit: { max: 40, timeWindow: '10 seconds' } } },
    async (request) => {
      const user = currentUser(request)
      const { id, emoji } = parse(reactionParams, request.params)
      const existing = getMessage(db, id)
      if (!existing) throw notFound('Message')
      const { room } = roomAccess(request, existing.roomId)
      if (!removeReaction(db, id, user.id, emoji)) return { message: existing }
      const message = getMessage(db, id)
      if (!message) throw notFound('Message')
      toReaders(room, { type: 'message.updated', data: message })
      return { message }
    },
  )
}
