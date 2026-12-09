import type { FastifyInstance } from 'fastify'
import { currentUser, requireUser } from '../auth/guards.ts'
import { AppError } from '../errors.ts'

/** The live event stream. Server → client only; clients need not send anything. */
export async function wsRoutes(app: FastifyInstance) {
  const allowedOrigin = new URL(app.config.PUBLIC_URL).origin

  app.get(
    '/ws',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        // Browsers always send Origin on WebSocket upgrades: refuse other sites (CSWSH).
        const origin = request.headers.origin
        if (origin && origin !== allowedOrigin) {
          throw new AppError(403, 'forbidden_origin', 'WebSocket origin not allowed')
        }
        await requireUser(request, reply)
      },
    },
    (socket, request) => {
      const user = currentUser(request)
      app.hub.add(socket, user.id, request.sessionHash ?? '')
    },
  )
}
