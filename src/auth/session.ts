import { createHash, randomBytes } from 'node:crypto'
import type { FastifyReply } from 'fastify'
import type { Config } from '../config.ts'
import type { Db } from '../db/database.ts'
import { createSession } from '../db/sessions.ts'

export const SESSION_COOKIE = 'ts_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** Creates a session (256-bit random token, only its hash stored) and sets the cookie. */
export function startSession(db: Db, config: Config, reply: FastifyReply, userId: string) {
  const token = randomBytes(32).toString('base64url')
  createSession(db, hashToken(token), userId, Date.now() + SESSION_TTL_MS)
  reply.setCookie(SESSION_COOKIE, token, cookieOptions(config, SESSION_TTL_MS / 1000))
}

export function clearSessionCookie(config: Config, reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, cookieOptions(config))
}

const cookieOptions = (config: Config, maxAge?: number) => ({
  httpOnly: true,
  secure: config.COOKIE_SECURE,
  sameSite: 'lax' as const,
  path: '/',
  ...(maxAge === undefined ? {} : { maxAge }),
})
