import type { FastifyInstance } from 'fastify'
import { WebhookReceiver } from 'livekit-server-sdk'
import { AppError } from '../errors.ts'
import { applyWebhookEvent } from '../livekit/webhook.ts'

/** LiveKit webhooks. Signature checks need the exact raw body, so it is kept as a string. */
export async function livekitRoutes(app: FastifyInstance) {
  const receiver = new WebhookReceiver(app.config.LIVEKIT_API_KEY, app.config.LIVEKIT_API_SECRET)

  app.removeContentTypeParser(['application/json'])
  app.addContentTypeParser(
    ['application/webhook+json', 'application/json'],
    { parseAs: 'string', bodyLimit: 1024 * 1024 },
    (_request, body, done) => done(null, body),
  )

  app.post('/livekit/webhook', { config: { allowNonJson: true } }, async (request) => {
    const body = typeof request.body === 'string' ? request.body : ''
    let event: Awaited<ReturnType<typeof receiver.receive>>
    try {
      event = await receiver.receive(body, request.headers.authorization)
    } catch {
      throw new AppError(401, 'invalid_signature', 'Webhook signature is invalid')
    }
    request.log.debug({ event: event.event, room: event.room?.name }, 'livekit webhook')
    applyWebhookEvent(event, app)
    return { ok: true }
  })
}
