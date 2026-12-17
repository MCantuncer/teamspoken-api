import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import {
  dummyHash,
  emailSchema,
  hashPassword,
  passwordSchema,
  verifyPassword,
} from '../auth/password.ts'
import { nicknameSchema, randomAvatarColor, workProfileSchema } from '../auth/profile.ts'
import { clearSessionCookie, startSession } from '../auth/session.ts'
import { addToChannel, announceJoin } from '../channels/membership.ts'
import { announceMember } from '../channels/moderation.ts'
import { getChannel } from '../db/channels.ts'
import { consumeEmailVerification } from '../db/emailVerifications.ts'
import { consumeInvite } from '../db/invites.ts'
import { consumePasswordReset } from '../db/passwordResets.ts'
import { deleteOtherSessions, deleteSession } from '../db/sessions.ts'
import { consumeSignInLink } from '../db/signInLinks.ts'
import {
  clearFailedLogins,
  countUsersSince,
  createUser,
  emailKey,
  findLogin,
  getAccount,
  getUser,
  isEmailBanned,
  isEmailTaken,
  markEmailVerified,
  recordFailedLogin,
  setEmail,
  setPasswordHash,
} from '../db/users.ts'
import { adoptWorkEmail, setWorkProfile, workChannelIds } from '../db/workProfiles.ts'
import { sendPasswordReset, sendVerification } from '../email/send.ts'
import { AppError, badRequest, conflict, emailNotAllowed, parse } from '../errors.ts'

const joinBody = z.object({
  code: z.string().min(1).max(128),
  nickname: nicknameSchema,
  email: emailSchema,
  password: passwordSchema,
  /** Required when the invite is for a Work channel. */
  workProfile: workProfileSchema.optional(),
})

const signUpBody = z.object({
  nickname: nicknameSchema,
  email: emailSchema,
  password: passwordSchema,
})

const loginBody = z.object({
  email: z.string().min(1).max(254),
  password: z.string().min(1).max(1024),
})

const tokenBody = z.object({ token: z.string().min(1).max(128) })
const forgotBody = z.object({ email: z.string().min(1).max(254) })
const resetBody = z.object({ token: z.string().min(1).max(128), password: passwordSchema })

/** Per address, on every route here that a stranger can reach. */
const LIMIT = { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }

/** New accounts, per address: enough for a household sharing one connection, not for a script. */
const SIGN_UP_LIMIT = { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }

const DAY_MS = 24 * 60 * 60 * 1000

export async function authRoutes(app: FastifyInstance) {
  const { db, config } = app

  /** An account removed for abuse cannot come back with the same email. */
  const checkEmailAllowed = (email: string) => {
    if (isEmailBanned(db, email)) throw emailNotAllowed()
  }

  /** Sign-up: an invite creates the account and makes it a member of the invite's channel. */
  app.post('/auth/join', LIMIT, async (request, reply) => {
    const { code, nickname, email, password, workProfile } = parse(joinBody, request.body)
    // Hashed before the transaction: scrypt is slow on purpose and must not hold the database.
    const passwordHash = await hashPassword(password)

    const { user, channel } = db.transaction(() => {
      // Check the invite first so outsiders cannot probe emails. Throwing rolls back.
      const channelId = consumeInvite(db, code)
      const channel = channelId && getChannel(db, channelId)
      if (!channel) {
        throw badRequest('invalid_invite', 'This invite is invalid, expired or used up')
      }
      if (channel.kind === 'work' && !workProfile) {
        throw conflict('work_profile_required', 'Fill in your work profile to join a Work channel')
      }
      checkEmailAllowed(email)
      if (isEmailTaken(db, email)) {
        throw conflict('email_taken', 'That email already has an account')
      }
      const user = createUser(db, { nickname, color: randomAvatarColor() })
      setEmail(db, user.id, email)
      setPasswordHash(db, user.id, passwordHash)
      if (workProfile) setWorkProfile(db, user.id, workProfile)
      const role = addToChannel(db, channel.id, user.id)
      return { user, channel: { ...channel, role } }
    })()

    startSession(db, config, reply, user.id)
    sendVerification(app, user, email)
    announceJoin(app, channel.id, user.id)
    app.log.info({ userId: user.id, channelId: channel.id, role: channel.role }, 'user joined')
    return reply.code(201).send({ user, channel })
  })

  /**
   * Open sign-up: an account with no channel yet. It joins channels with invites, and can
   * create its own once its email is confirmed. Besides the per-address limit, the whole server
   * takes at most SIGN_UPS_PER_DAY new accounts a day, so a flood cannot spend the day's emails;
   * SIGN_UPS_PER_DAY=0 closes sign-up and leaves invites as the only way in.
   */
  app.post('/auth/sign-up', SIGN_UP_LIMIT, async (request, reply) => {
    if (config.SIGN_UPS_PER_DAY === 0) {
      throw new AppError(
        403,
        'sign_up_closed',
        'Sign-up is closed. Ask a friend for an invite link.',
      )
    }
    const { nickname, email, password } = parse(signUpBody, request.body)
    const passwordHash = await hashPassword(password)

    const user = db.transaction(() => {
      if (countUsersSince(db, Date.now() - DAY_MS) >= config.SIGN_UPS_PER_DAY) {
        throw new AppError(
          429,
          'sign_ups_full',
          'Speik has taken all the new accounts it can today. Try again tomorrow, or ask a friend for an invite link.',
        )
      }
      checkEmailAllowed(email)
      if (isEmailTaken(db, email)) {
        throw conflict('email_taken', 'That email already has an account')
      }
      const user = createUser(db, { nickname, color: randomAvatarColor() })
      setEmail(db, user.id, email)
      setPasswordHash(db, user.id, passwordHash)
      return user
    })()

    startSession(db, config, reply, user.id)
    sendVerification(app, user, email)
    app.log.info({ userId: user.id }, 'user signed up')
    return reply.code(201).send({ user })
  })

  /**
   * Log in with email and password, from any device. One answer for an unknown
   * email, an account with no password and a wrong password, and the same time
   * taken for each. Ten wrong passwords in a row lock the account for 15
   * minutes, on top of the per-address limit.
   */
  app.post('/auth/login', LIMIT, async (request, reply) => {
    const { email, password } = parse(loginBody, request.body)
    const login = findLogin(db, email)
    if (login?.lockedUntil) {
      throw new AppError(
        429,
        'account_locked',
        'Too many wrong passwords for this account. Try again in 15 minutes.',
      )
    }
    const ok = await verifyPassword(password, login?.passwordHash ?? (await dummyHash()))
    const user = ok && login?.passwordHash ? getUser(db, login.userId) : undefined
    if (!user) {
      if (login?.passwordHash) recordFailedLogin(db, login.userId)
      throw badRequest('invalid_credentials', 'Wrong email or password')
    }
    clearFailedLogins(db, user.id)
    startSession(db, config, reply, user.id)
    app.log.info({ userId: user.id }, 'user logged in')
    return { user }
  })

  /**
   * "Forgot password": mails a one-time link to the account with this email.
   * Always the same answer, so it cannot be used to find out who has an account.
   */
  app.post('/auth/forgot-password', LIMIT, async (request) => {
    const { email } = parse(forgotBody, request.body)
    const login = findLogin(db, email)
    const user = login && getUser(db, login.userId)
    if (user && login) sendPasswordReset(app, user, login.email)
    return { ok: true }
  })

  /**
   * Spends a reset link: sets the new password, ends every session of the account
   * (whoever might be in it), confirms the email (the link came through it) and
   * signs this browser in.
   */
  app.post('/auth/reset-password', LIMIT, async (request, reply) => {
    const { token, password } = parse(resetBody, request.body)
    const passwordHash = await hashPassword(password)
    const userId = consumePasswordReset(db, token)
    const user = userId && getUser(db, userId)
    if (!user) {
      throw badRequest('invalid_link', 'This link is invalid, expired or already used')
    }
    setPasswordHash(db, user.id, passwordHash)
    const { email } = getAccount(db, user.id)
    if (email) markEmailVerified(db, user.id, emailKey(email))
    for (const hash of deleteOtherSessions(db, user.id)) app.hub.disconnectSession(hash)
    startSession(db, config, reply, user.id)
    app.log.info({ userId: user.id }, 'password reset')
    return { user }
  })

  /** Spends a "confirm your email" link. Needs no session: it may be opened on a phone's mail app. */
  app.post('/auth/verify-email', LIMIT, async (request) => {
    const { token } = parse(tokenBody, request.body)
    const found = consumeEmailVerification(db, token)
    if (!found || !markEmailVerified(db, found.userId, found.emailKey)) {
      throw badRequest('invalid_link', 'This link is invalid, expired or already used')
    }
    // Someone who joined a Work channel when signing up has no work email yet: the address they
    // just confirmed becomes it, as the work profile said it would.
    const { email } = getAccount(db, found.userId)
    if (email && adoptWorkEmail(db, found.userId, email)) {
      for (const channelId of workChannelIds(db, found.userId))
        announceMember(app, channelId, found.userId)
    }
    app.log.info({ userId: found.userId }, 'email confirmed')
    return { ok: true }
  })

  /**
   * The last way back in, for an account with no email yet: a one-time link
   * made on the server (`pnpm sign-in-link <nickname>`). A POST, so that a link
   * preview or a prefetch, which only ever GETs the page, cannot use it up.
   */
  app.post('/auth/sign-in', LIMIT, async (request, reply) => {
    const { token } = parse(tokenBody, request.body)
    const userId = consumeSignInLink(db, token)
    const user = userId && getUser(db, userId)
    if (!user) {
      throw badRequest('invalid_link', 'This sign-in link is invalid, expired or already used')
    }
    startSession(db, config, reply, user.id)
    app.log.info({ userId: user.id }, 'user signed in with a link')
    return { user }
  })

  app.post('/auth/logout', { preHandler: requireUser }, async (request, reply) => {
    currentUser(request)
    if (request.sessionHash) {
      deleteSession(db, request.sessionHash)
      app.hub.disconnectSession(request.sessionHash)
    }
    clearSessionCookie(config, reply)
    return { ok: true }
  })
}
