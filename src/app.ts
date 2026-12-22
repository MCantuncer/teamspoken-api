import fastifyCookie from '@fastify/cookie'
import fastifyRateLimit from '@fastify/rate-limit'
import fastifyWebsocket from '@fastify/websocket'
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify'
import { startMeetingRooms } from './calendar/meetingRooms.ts'
import { TimeOutTimers } from './channels/moderation.ts'
import type { Config } from './config.ts'
import { bootstrap } from './db/bootstrap.ts'
import { type Db, openDatabase } from './db/database.ts'
import { createMailer, type Mailer } from './email/mailer.ts'
import { AppError } from './errors.ts'
import { sweepUnsentFiles } from './files/purge.ts'
import { type FileStore, memoryStore, storeFromConfig } from './files/store.ts'
import { sweepInbox } from './inbox/inbox.ts'
import { VoicePresence } from './livekit/presence.ts'
import { Hub } from './realtime/hub.ts'
import { adminRoutes } from './routes/admin.ts'
import { authRoutes } from './routes/auth.ts'
import { channelRoutes } from './routes/channels.ts'
import { fileRoutes } from './routes/files.ts'
import { healthRoutes } from './routes/health.ts'
import { inboxRoutes } from './routes/inbox.ts'
import { inviteRoutes, inviteUrl } from './routes/invites.ts'
import { livekitRoutes } from './routes/livekit.ts'
import { meRoutes } from './routes/me.ts'
import { meetingRoutes } from './routes/meetings.ts'
import { moderationRoutes } from './routes/moderation.ts'
import { reportRoutes } from './routes/reports.ts'
import { roomRoutes } from './routes/rooms.ts'
import { shareRoutes } from './routes/share.ts'
import { taskCommentRoutes } from './routes/taskComments.ts'
import { taskLinkRoutes } from './routes/taskLinks.ts'
import { taskRoutes } from './routes/tasks.ts'
import { taskViewRoutes } from './routes/taskViews.ts'
import { wsRoutes } from './routes/ws.ts'

export type BuildAppOptions = {
  config: Config
  /** Use an already open database (tests); otherwise DATABASE_PATH is opened. */
  db?: Db
  /** File storage to use (tests); otherwise from FILES_STORE and the FILES_S3_* settings. */
  files?: FileStore | null
  logger?: FastifyServerOptions['logger']
  /** Where emails go (tests); otherwise Resend, or the log without RESEND_API_KEY. */
  mailer?: Mailer
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options
  const app = Fastify({
    logger: options.logger ?? { level: config.LOG_LEVEL },
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 64 * 1024,
  })

  const db = options.db ?? openDatabase(config.DATABASE_PATH)
  app.decorate('config', config)
  app.decorate('db', db)
  app.decorate('hub', new Hub(db))
  app.decorate('voice', new VoicePresence())
  app.decorate('mailer', options.mailer ?? createMailer(config, app.log))
  app.decorate('timeOuts', new TimeOutTimers())
  const files =
    options.files !== undefined
      ? options.files
      : config.FILES_STORE === 'memory'
        ? memoryStore()
        : storeFromConfig(config)
  app.decorate('files', files)
  // Uploads nobody sent within the hour are removed, rows and bytes.
  // Inbox items older than 60 days go too.
  const sweep = setInterval(() => {
    void sweepUnsentFiles(app)
    sweepInbox(app.db)
  }, 10 * 60_000)
  sweep.unref()
  app.decorateRequest('user', null)
  app.decorateRequest('sessionHash', null)
  app.addHook('onClose', async () => {
    clearInterval(sweep)
    app.hub.close()
    app.timeOuts.close()
    db.close()
  })

  // JSON parser that also accepts an empty body (e.g. logout or delete with no payload).
  const parseJson = app.getDefaultJsonParser('error', 'error')
  app.removeContentTypeParser(['application/json'])
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body === '' || body === undefined) return done(null, undefined)
    parseJson(request, body as string, done)
  })

  // CSRF: a cross-site form cannot send application/json, so require it on writes.
  app.addHook('onRequest', async (request) => {
    if (!STATE_CHANGING.has(request.method) || request.routeOptions.config.allowNonJson) return
    const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
    if (type !== 'application/json') {
      throw new AppError(415, 'unsupported_media_type', 'Content-Type must be application/json')
    }
  })

  app.setErrorHandler<FastifyError | AppError>((error, request, reply) => {
    const status = error.statusCode ?? 500
    if (status >= 500) request.log.error({ err: error }, 'request failed')
    else request.log.debug({ err: error }, 'request rejected')
    return reply.code(status).send({ error: describeError(error, status) })
  })
  app.setNotFoundHandler((request, reply) => {
    const message = `Route ${request.method} ${request.url} not found`
    return reply.code(404).send({ error: { code: 'not_found', message } })
  })

  await app.register(fastifyCookie)
  await app.register(fastifyRateLimit, { global: false })
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } })

  await app.register(
    async (api) => {
      await api.register(healthRoutes)
      await api.register(inviteRoutes)
      await api.register(authRoutes)
      await api.register(meRoutes)
      await api.register(channelRoutes)
      await api.register(meetingRoutes)
      await api.register(inboxRoutes)
      await api.register(taskRoutes)
      await api.register(taskCommentRoutes)
      await api.register(taskViewRoutes)
      await api.register(taskLinkRoutes)
      await api.register(roomRoutes)
      await api.register(moderationRoutes)
      await api.register(reportRoutes)
      await api.register(adminRoutes)
      await api.register(fileRoutes)
      await api.register(livekitRoutes)
      await api.register(wsRoutes)
      await api.register(shareRoutes)
    },
    { prefix: '/api' },
  )

  // One-time meeting rooms appear, open and close by the clock.
  const stopMeetingRooms = startMeetingRooms(app)
  app.addHook('onClose', async () => stopMeetingRooms())

  const { ownerInviteCode } = bootstrap(db)
  if (ownerInviteCode) {
    app.log.info(
      `No users yet. Owner invite for the first channel (single use): ${inviteUrl(config.PUBLIC_URL, ownerInviteCode)}`,
    )
  }

  return app
}

function describeError(error: FastifyError | AppError, status: number) {
  if (error instanceof AppError)
    return { ...error.details, code: error.code, message: error.message }
  if (status === 429) return { code: 'rate_limited', message: error.message || 'Too many requests' }
  if (status >= 500) return { code: 'internal_error', message: 'Something went wrong' }
  const code = FASTIFY_CODES[error.code] ?? 'bad_request'
  return { code, message: error.message }
}

const FASTIFY_CODES: Record<string, string> = {
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'unsupported_media_type',
  FST_ERR_CTP_BODY_TOO_LARGE: 'payload_too_large',
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: 'bad_request',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'invalid_json',
  FST_ERR_CTP_INVALID_JSON_BODY: 'invalid_json',
}
