import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, requireUser, roomAccess } from '../auth/guards.ts'
import { SESSION_COOKIE } from '../auth/session.ts'
import { checkCanWrite } from '../channels/moderation.ts'
import {
  type ChannelRole,
  getChannel,
  getChannelIcon,
  setChannelIcon,
  sharesChannel,
} from '../db/channels.ts'
import {
  countUpload,
  createFile,
  deleteFileRow,
  getFile,
  toFileInfo,
  totalFileBytes,
  uploadsToday,
  userFileBytes,
} from '../db/files.ts'
import { newId } from '../db/ids.ts'
import { getRoom } from '../db/rooms.ts'
import { getAvatar, getUser, heldAt, isSiteAdmin, setAvatar } from '../db/users.ts'
import { AppError, parse, unauthorized } from '../errors.ts'
import { ALLOWED, isMime, MAX_BYTES, matchesType } from '../files/sniff.ts'
import { isNewAccount } from '../safety/holds.ts'
import { createTaskFile, deleteTaskFile, getTaskFile } from '../tasks/comments.ts'
import { checkCanWrite as checkTaskWrite, itemAccess } from './tasks.ts'

const roomParams = z.object({ id: z.string().min(1).max(64) })
const fileParams = z.object({ id: z.string().min(1).max(64) })
const channelParams = z.object({ id: z.string().min(1).max(64) })
const userParams = z.object({ id: z.string().min(1).max(64) })

/**
 * Channel icons and profile photos: still images only. The app sends a 256 px square WebP, a few
 * dozen KB.
 */
const ICON_TYPES = ['image/webp', 'image/png', 'image/jpeg'] as const
const ICON_MAX_BYTES = 512 * 1024
const ICON_EXT: Record<(typeof ICON_TYPES)[number], string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
}

/** The request's body as a still image (icon or photo), checked; throws a clear error if not. */
function takeStillImage(request: FastifyRequest, what: 'Icons' | 'Photos') {
  const mime = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? ''
  const type = ICON_TYPES.find((allowed) => allowed === mime)
  if (!type) throw new AppError(415, 'unsupported_media_type', 'Use a PNG, JPEG or WebP image')
  const body = request.body
  if (!(body instanceof Uint8Array) || body.byteLength === 0)
    throw new AppError(400, 'empty_file', 'The file is empty')
  if (body.byteLength > ICON_MAX_BYTES)
    throw new AppError(413, 'payload_too_large', `${what} can be up to 512 KB`)
  if (!matchesType(body, type))
    throw new AppError(415, 'unsupported_media_type', 'The file is not what its type says')
  return { bytes: body, type, ext: ICON_EXT[type] }
}

/** Sends an image's bytes with the headers that keep it an image (never a page or a script). */
export function sendIcon(reply: FastifyReply, mime: string, bytes: Uint8Array, cache: string) {
  return reply
    .header('Content-Type', mime)
    .header('Content-Length', String(bytes.byteLength))
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Disposition', 'inline')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .header('Cache-Control', cache)
    .send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
}
const dimension = z.coerce.number().int().min(1).max(20_000)
const uploadQuery = z.object({
  width: dimension.optional(),
  height: dimension.optional(),
  durationMs: z.coerce
    .number()
    .int()
    .min(0)
    .max(10 * 60_000)
    .optional(),
})
const LARGEST = Math.max(...Object.values(MAX_BYTES))
const MB = 1024 * 1024
/** Files a day that an account younger than NEW_ACCOUNT_HOURS may send. */
export const NEW_ACCOUNT_DAILY_UPLOADS = 5

/**
 * Rate limits count per session, not per address: friends behind one home router do not share a
 * limit, and one person cannot dodge it by changing networks. No session: per address.
 */
const perSession = (request: FastifyRequest) => request.cookies[SESSION_COOKIE] ?? request.ip

/**
 * Images and voice messages. The browser sends the file's bytes as the body, with its type as
 * Content-Type (no form), to `POST /rooms/:id/files`; then sends a message with `fileId`. The
 * bytes go to object storage; reading them back goes through here, so only the room's channel
 * members can.
 */
export async function fileRoutes(app: FastifyInstance) {
  const { db, files, config } = app
  app.addHook('preHandler', requireUser)

  // The raw bytes of the allowed types. A browser form cannot send these types to another site
  // without CORS allowing it, so the JSON-only CSRF rule is not needed here.
  app.addContentTypeParser(
    Object.keys(ALLOWED),
    { parseAs: 'buffer', bodyLimit: LARGEST },
    (_request, body, done) => done(null, body),
  )

  /**
   * The request's body as a file someone may store: its type allowed (only images, when `images`)
   * and true to its bytes, within its size, and within the day's, the account's and the server's
   * limits. Every limit is checked before anything reaches the bucket.
   */
  const checkUpload = (request: FastifyRequest, userId: string, images = false) => {
    if (!files)
      throw new AppError(
        503,
        'files_off',
        'Images and voice messages are not set up on this server',
      )
    const mime = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!isMime(mime) || (images && ALLOWED[mime] !== 'image'))
      throw new AppError(
        415,
        'unsupported_media_type',
        images ? 'Only images' : 'Only images and voice recordings',
      )
    const kind = ALLOWED[mime]
    const body = request.body
    if (!(body instanceof Uint8Array) || body.byteLength === 0)
      throw new AppError(400, 'empty_file', 'The file is empty')
    if (body.byteLength > MAX_BYTES[kind]) {
      throw new AppError(
        413,
        'payload_too_large',
        `${kind === 'image' ? 'Images' : 'Voice messages'} can be up to ${MAX_BYTES[kind] / 1024 / 1024} MB`,
      )
    }
    if (!matchesType(body, mime))
      throw new AppError(415, 'unsupported_media_type', 'The file is not what its type says')
    // Every limit is checked before anything reaches the bucket: a refused upload costs nothing.
    const day = uploadsToday(db, userId)
    if (
      day.files >= config.FILES_DAILY_UPLOADS ||
      day.bytes + body.byteLength > config.FILES_DAILY_MB * MB
    ) {
      throw new AppError(429, 'daily_limit', 'You have sent all the files you can today')
    }
    if (isNewAccount(app, userId) && day.files >= NEW_ACCOUNT_DAILY_UPLOADS) {
      throw new AppError(
        429,
        'new_account_daily_limit',
        `New accounts can send ${NEW_ACCOUNT_DAILY_UPLOADS} files a day`,
      )
    }
    if (userFileBytes(db, userId) + body.byteLength > config.FILES_USER_MAX_MB * MB) {
      throw new AppError(507, 'user_storage_full', 'You have no room left for more files')
    }
    if (totalFileBytes(db) + body.byteLength > config.FILES_MAX_TOTAL_MB * MB) {
      throw new AppError(507, 'storage_full', 'This server has no room for more files')
    }
    return { mime, kind, body }
  }

  app.get('/features', async () => ({ files: files !== null, maxBytes: MAX_BYTES }))

  app.post(
    '/rooms/:id/files',
    {
      bodyLimit: LARGEST,
      config: {
        allowNonJson: true,
        rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: perSession },
      },
    },
    async (request, reply) => {
      if (!files)
        throw new AppError(
          503,
          'files_off',
          'Images and voice messages are not set up on this server',
        )
      const user = currentUser(request)
      const { room, role } = roomAccess(request, parse(roomParams, request.params).id)
      checkCanWrite(app.db, room, role, user.id)
      const { mime, kind, body } = checkUpload(request, user.id)
      const query = parse(uploadQuery, request.query)
      const row = createFile(db, {
        roomId: room.id,
        uploaderId: user.id,
        kind,
        mime,
        size: body.byteLength,
        width: kind === 'image' ? (query.width ?? null) : null,
        height: kind === 'image' ? (query.height ?? null) : null,
        durationMs: kind === 'audio' ? (query.durationMs ?? null) : null,
      })
      try {
        await files.put(row.key, body, mime)
      } catch (error) {
        deleteFileRow(db, row.id)
        request.log.error({ err: error }, 'file upload to storage failed')
        throw new AppError(502, 'storage_failed', 'The file could not be stored. Try again.')
      }
      countUpload(db, user.id, body.byteLength)
      return reply.code(201).send({ file: toFileInfo(row) })
    },
  )

  // Each read is a request to the bucket; browsers keep a file once fetched, so this is plenty.
  app.get(
    '/files/:id',
    { config: { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: perSession } } },
    async (request, reply) => {
      const file = getFile(db, parse(fileParams, request.params).id)
      const room = file && getRoom(db, file.room_id)
      if (!file || !room || !files) throw new AppError(404, 'not_found', 'File not found')
      // Membership of the room's channel (404 otherwise), as for its messages.
      roomAccess(request, room.id)
      // An unsent file is its uploader's alone.
      if (!file.message_id && file.uploader_id !== currentUser(request).id) {
        throw new AppError(404, 'not_found', 'File not found')
      }
      const bytes = await files.get(file.key)
      if (!bytes) throw new AppError(404, 'not_found', 'File not found')
      return (
        reply
          .header('Content-Type', file.mime)
          .header('Content-Length', String(bytes.byteLength))
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Disposition', 'inline')
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          // A file never changes under its id; it is private to the people who can see the room.
          .header('Cache-Control', 'private, max-age=31536000, immutable')
          .send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      )
    },
  )

  /** Images for a comment on a task: uploaded first, then a comment takes them by id. */
  app.post(
    '/items/:id/files',
    {
      bodyLimit: MAX_BYTES.image,
      config: {
        allowNonJson: true,
        rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: perSession },
      },
    },
    async (request, reply) => {
      const user = currentUser(request)
      const { item } = itemAccess(request, parse(fileParams, request.params).id)
      checkTaskWrite(request, item.channelId)
      const { mime, body } = checkUpload(request, user.id, true)
      if (!files) throw new AppError(503, 'files_off', 'Images are not set up on this server')
      const query = parse(uploadQuery, request.query)
      const { row, file } = createTaskFile(db, {
        itemId: item.id,
        uploaderId: user.id,
        mime,
        size: body.byteLength,
        width: query.width ?? null,
        height: query.height ?? null,
      })
      try {
        await files.put(row.key, body, mime)
      } catch (error) {
        deleteTaskFile(db, row.id)
        request.log.error({ err: error }, 'task image upload to storage failed')
        throw new AppError(502, 'storage_failed', 'The image could not be stored. Try again.')
      }
      countUpload(db, user.id, body.byteLength)
      return reply.code(201).send({ file })
    },
  )

  app.get(
    '/task-files/:id',
    { config: { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: perSession } } },
    async (request, reply) => {
      const file = getTaskFile(db, parse(fileParams, request.params).id)
      if (!file || !files) throw new AppError(404, 'not_found', 'File not found')
      // Who can read the item (404 otherwise); an image no comment took is its uploader's alone.
      try {
        itemAccess(request, file.item_id)
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) {
          throw new AppError(404, 'not_found', 'File not found')
        }
        throw error
      }
      if (!file.comment_id && file.uploader_id !== currentUser(request).id) {
        throw new AppError(404, 'not_found', 'File not found')
      }
      const bytes = await files.get(file.key)
      if (!bytes) throw new AppError(404, 'not_found', 'File not found')
      return sendIcon(reply, file.mime, bytes, 'private, max-age=31536000, immutable')
    },
  )

  /**
   * The channel's icon, for admins and the owner: the image's bytes as the body, its type as
   * Content-Type. Replaces the one before (deleted from storage).
   */
  app.put(
    '/channels/:id/icon',
    {
      bodyLimit: LARGEST,
      config: {
        allowNonJson: true,
        rateLimit: { max: 10, timeWindow: '10 minutes', keyGenerator: perSession },
      },
    },
    async (request) => {
      const { channel, role } = channelAccess(
        request,
        parse(channelParams, request.params).id,
        'admin',
      )
      if (!files) throw new AppError(503, 'files_off', 'Images are not set up on this server')
      const image = takeStillImage(request, 'Icons')
      const key = `channel-icons/${channel.id}/${newId()}.${image.ext}`
      try {
        await files.put(key, image.bytes, image.type)
      } catch (error) {
        request.log.error({ err: error }, 'icon upload to storage failed')
        throw new AppError(502, 'storage_failed', 'The icon could not be stored. Try again.')
      }
      const previous = setChannelIcon(db, channel.id, { key, mime: image.type })
      if (previous) void files.delete(previous).catch(() => {})
      return announceChannel(channel.id, role)
    },
  )

  app.delete('/channels/:id/icon', async (request) => {
    const { channel, role } = channelAccess(
      request,
      parse(channelParams, request.params).id,
      'admin',
    )
    const previous = setChannelIcon(db, channel.id, null)
    if (previous && files) void files.delete(previous).catch(() => {})
    return announceChannel(channel.id, role)
  })

  /** Members only. Each upload has its own address (`?v=`), so a browser may keep it for good. */
  app.get(
    '/channels/:id/icon',
    { config: { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: perSession } } },
    async (request, reply) => {
      const { channel } = channelAccess(request, parse(channelParams, request.params).id)
      const icon = getChannelIcon(db, channel.id)
      const bytes = icon && files ? await files.get(icon.key) : null
      if (!icon || !bytes) throw new AppError(404, 'not_found', 'Icon not found')
      return sendIcon(reply, icon.mime, bytes, 'private, max-age=31536000, immutable')
    },
  )

  /**
   * My profile photo: the image's bytes as the body, its type as Content-Type. Replaces the one
   * before (deleted from storage). Not while my account is on hold: a photo is something others see.
   */
  app.put(
    '/me/avatar',
    {
      bodyLimit: LARGEST,
      config: {
        allowNonJson: true,
        rateLimit: { max: 10, timeWindow: '10 minutes', keyGenerator: perSession },
      },
    },
    async (request) => {
      const me = currentUser(request)
      if (heldAt(db, me.id) !== null)
        throw new AppError(403, 'on_hold', 'Your account is on hold while a report is reviewed')
      if (!files) throw new AppError(503, 'files_off', 'Images are not set up on this server')
      const image = takeStillImage(request, 'Photos')
      const key = `avatars/${me.id}/${newId()}.${image.ext}`
      try {
        await files.put(key, image.bytes, image.type)
      } catch (error) {
        request.log.error({ err: error }, 'photo upload to storage failed')
        throw new AppError(502, 'storage_failed', 'The photo could not be stored. Try again.')
      }
      const previous = setAvatar(db, me.id, { key, mime: image.type })
      if (previous) void files.delete(previous).catch(() => {})
      return announceUser(me.id)
    },
  )

  /** Back to the portrait tile. */
  app.delete('/me/avatar', async (request) => {
    const me = currentUser(request)
    const previous = setAvatar(db, me.id, null)
    if (previous && files) void files.delete(previous).catch(() => {})
    return announceUser(me.id)
  })

  /**
   * A person's photo, for people who share a channel with them (and themselves). Hidden while their
   * account is on hold, except to site admins reviewing it. Each upload has its own address
   * (`?v=`), so a browser may keep it for good.
   */
  app.get(
    '/users/:id/avatar',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute', keyGenerator: perSession } } },
    async (request, reply) => {
      const me = currentUser(request)
      const { id } = parse(userParams, request.params)
      const admin = isSiteAdmin(db, me.id)
      if (id !== me.id && !admin && !sharesChannel(db, me.id, id))
        throw new AppError(404, 'not_found', 'Photo not found')
      const avatar = getAvatar(db, id)
      const visible = avatar && (!avatar.held || admin)
      const bytes = visible && files ? await files.get(avatar.key) : null
      if (!avatar || !bytes) throw new AppError(404, 'not_found', 'Photo not found')
      return sendIcon(reply, avatar.mime, bytes, 'private, max-age=31536000, immutable')
    },
  )

  /** Tells everyone who shares a channel with them; answers with the person as they now are. */
  const announceUser = (userId: string) => {
    const user = getUser(db, userId)
    if (!user) throw unauthorized()
    app.hub.toContacts(user.id, { type: 'user.updated', data: user })
    return { user }
  }

  /** Tells the channel its icon changed; answers with the channel as the caller sees it. */
  const announceChannel = (channelId: string, role: ChannelRole) => {
    const channel = getChannel(db, channelId)
    if (!channel) throw new AppError(404, 'not_found', 'Channel not found')
    app.hub.toChannel(channel.id, { type: 'channel.updated', data: channel })
    return { channel: { ...channel, role } }
  }
}
