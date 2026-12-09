import type { FastifyReply, FastifyRequest } from 'fastify'
import { findSessionUserId } from '../db/sessions.ts'
import { getUser } from '../db/users.ts'
import { forbidden, unauthorized } from '../errors.ts'
import { hashToken, SESSION_COOKIE } from './session.ts'

/** preHandler: resolves the session cookie to a user or fails with 401. */
export async function requireUser(request: FastifyRequest, _reply: FastifyReply) {
  const token = request.cookies[SESSION_COOKIE]
  if (!token) throw unauthorized()
  const hash = hashToken(token)
  const userId = findSessionUserId(request.server.db, hash)
  const user = userId ? getUser(request.server.db, userId) : undefined
  if (!user) throw unauthorized()
  request.user = user
  request.sessionHash = hash
}

/** preHandler: like requireUser, but the user must also be the group owner. */
export async function requireOwner(request: FastifyRequest, reply: FastifyReply) {
  await requireUser(request, reply)
  if (request.user?.role !== 'owner') throw forbidden()
}

/** For handlers behind requireUser: returns the signed-in user. */
export function currentUser(request: FastifyRequest) {
  if (!request.user) throw unauthorized()
  return request.user
}
