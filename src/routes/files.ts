import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, requireUser, roomAccess } from '../auth/guards.ts'
import { SESSION_COOKIE } from '../auth/session.ts'
import { checkCanWrite } from '../channels/moderation.ts'
import { type ChannelRole, getChannel, getChannelIcon, setChannelIcon } from '../db/channels.ts'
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
import { AppError, parse } from '../errors.ts'
import { ALLOWED, isMime, MAX_BYTES, matchesType } from '../files/sniff.ts'
import { isNewAccount } from '../safety/holds.ts'

const roomParams = z.object({ id: z.string().min(1).max(64) })
const fileParams = z.object({ id: z.string().min(1).max(64) })
const channelParams = z.object({ id: z.string().min(1).max(64) })

/** Channel icons: still images only. The app sends a 256 px square WebP, a few dozen KB. */
const ICON_TYPES = ['image/webp', 'image/png', 'image/jpeg'] as const
const ICON_MAX_BYTES = 512 * 1024
const ICON_EXT: Record<(typeof ICON_TYPES)[number], string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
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
      const mime = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!isMime(mime))
        throw new AppError(415, 'unsupported_media_type', 'Only images and voice recordings')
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
      const day = uploadsToday(db, user.id)
      if (
        day.files >= config.FILES_DAILY_UPLOADS ||
        day.bytes + body.byteLength > config.FILES_DAILY_MB * MB
      ) {
        throw new AppError(429, 'daily_limit', 'You have sent all the files you can today')
      }
      if (isNewAccount(app, user.id) && day.files >= NEW_ACCOUNT_DAILY_UPLOADS) {
        throw new AppError(
          429,
          'new_account_daily_limit',
          `New accounts can send ${NEW_ACCOUNT_DAILY_UPLOADS} files a day`,
        )
      }
      if (userFileBytes(db, user.id) + body.byteLength > config.FILES_USER_MAX_MB * MB) {
        throw new AppError(507, 'user_storage_full', 'You have no room left for more files')
      }
      if (totalFileBytes(db) + body.byteLength > config.FILES_MAX_TOTAL_MB * MB) {
        throw new AppError(507, 'storage_full', 'This server has no room for more files')
      }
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
      const mime = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? ''
      const iconType = ICON_TYPES.find((type) => type === mime)
      if (!iconType)
        throw new AppError(415, 'unsupported_media_type', 'Use a PNG, JPEG or WebP image')
      const body = request.body
      if (!(body instanceof Uint8Array) || body.byteLength === 0)
        throw new AppError(400, 'empty_file', 'The file is empty')
      if (body.byteLength > ICON_MAX_BYTES)
        throw new AppError(413, 'payload_too_large', 'Icons can be up to 512 KB')
      if (!matchesType(body, iconType))
        throw new AppError(415, 'unsupported_media_type', 'The file is not what its type says')
      const key = `channel-icons/${channel.id}/${newId()}.${ICON_EXT[iconType]}`
      try {
        await files.put(key, body, iconType)
      } catch (error) {
        request.log.error({ err: error }, 'icon upload to storage failed')
        throw new AppError(502, 'storage_failed', 'The icon could not be stored. Try again.')
      }
      const previous = setChannelIcon(db, channel.id, { key, mime: iconType })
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

  /** Tells the channel its icon changed; answers with the channel as the caller sees it. */
  const announceChannel = (channelId: string, role: ChannelRole) => {
    const channel = getChannel(db, channelId)
    if (!channel) throw new AppError(404, 'not_found', 'Channel not found')
    app.hub.toChannel(channel.id, { type: 'channel.updated', data: channel })
    return { channel: { ...channel, role } }
  }
}
