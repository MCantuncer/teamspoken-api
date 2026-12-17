import type { FastifyInstance } from 'fastify'
import { createEmailVerification, emailVerificationUrl } from '../db/emailVerifications.ts'
import { createPasswordReset, passwordResetUrl } from '../db/passwordResets.ts'
import { createWorkEmailCode } from '../db/workProfiles.ts'
import type { Email } from './mailer.ts'
import { passwordResetEmail, verificationEmail, workEmailCodeEmail } from './templates.ts'

/**
 * Sends in the background: the request does not wait on the provider, and a
 * failure is logged, never shown (a reset request must answer the same either way).
 */
function deliver(app: FastifyInstance, email: Email, userId: string) {
  app.mailer.send(email).then(
    () => app.log.info({ userId, subject: email.subject }, 'email sent'),
    (error: unknown) =>
      app.log.error({ err: error, userId, subject: email.subject }, 'email failed'),
  )
}

/** Mails a "confirm your email" link, unless one went to this address under a minute ago. */
export function sendVerification(
  app: FastifyInstance,
  user: { id: string; nickname: string },
  email: string,
): boolean {
  const token = createEmailVerification(app.db, user.id, email)
  if (!token) return false
  const url = emailVerificationUrl(app.config.PUBLIC_URL, token)
  deliver(app, verificationEmail(email, user.nickname, url), user.id)
  return true
}

/** Mails a reset link, unless one went out under a minute ago. */
export function sendPasswordReset(
  app: FastifyInstance,
  user: { id: string; nickname: string },
  email: string,
) {
  const token = createPasswordReset(app.db, user.id)
  if (!token) return
  deliver(
    app,
    passwordResetEmail(email, user.nickname, passwordResetUrl(app.config.PUBLIC_URL, token)),
    user.id,
  )
}

/** Mails a work email code, unless one went to this address under a minute ago. */
export function sendWorkEmailCode(
  app: FastifyInstance,
  user: { id: string; nickname: string },
  email: string,
): boolean {
  const code = createWorkEmailCode(app.db, user.id, email)
  if (!code) return false
  deliver(app, workEmailCodeEmail(email, user.nickname, code, app.config.PUBLIC_URL), user.id)
  return true
}
