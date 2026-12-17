import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireUser } from '../auth/guards.ts'
import { emailSchema, hashPassword, passwordSchema, verifyPassword } from '../auth/password.ts'
import { colorSchema, nicknameSchema, workProfileSchema } from '../auth/profile.ts'
import { announceMember } from '../channels/moderation.ts'
import { listMyChannels, setDockOrder } from '../db/channels.ts'
import { deleteOtherSessions } from '../db/sessions.ts'
import {
  emailKey,
  getAccount,
  getPasswordHash,
  isEmailBanned,
  isEmailTaken,
  setEmail,
  setPasswordHash,
  updateUser,
} from '../db/users.ts'
import {
  checkWorkEmailCode,
  getWorkProfile,
  pendingWorkEmail,
  setWorkEmail,
  setWorkProfile,
  workChannelIds,
} from '../db/workProfiles.ts'
import { sendVerification, sendWorkEmailCode } from '../email/send.ts'
import { badRequest, conflict, emailNotAllowed, parse, unauthorized } from '../errors.ts'

const patchMeBody = z
  .object({
    nickname: nicknameSchema.optional(),
    color: colorSchema.optional(),
    /** "Shuffle": another light for the portrait tile; 0 goes back to the first one. */
    avatarSeed: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .refine(
    (body) =>
      body.nickname !== undefined || body.color !== undefined || body.avatarSeed !== undefined,
    { message: 'Nothing to update' },
  )

const passwordBody = z.object({
  /** Required once the account has a password. */
  currentPassword: z.string().max(1024).optional(),
  newPassword: passwordSchema,
})

const emailBody = z.object({
  email: emailSchema,
  /** Required once the account has a password. */
  currentPassword: z.string().max(1024).optional(),
})

const workEmailBody = z.object({ email: emailSchema })
const workCodeBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'The code is 6 digits'),
})

const LIMIT = { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }

const dockOrderBody = z.object({
  channelIds: z.array(z.string().min(1).max(64)).max(1000),
})

export async function meRoutes(app: FastifyInstance) {
  const { db } = app
  app.addHook('preHandler', requireUser)

  /**
   * Me, my login (`{ email, emailVerified, hasPassword }`; no email nor password on old accounts)
   * and my work profile (null until I fill it in).
   */
  app.get('/me', async (request) => {
    const user = currentUser(request)
    return {
      user,
      account: getAccount(db, user.id),
      workProfile: getWorkProfile(db, user.id),
      workEmailPending: pendingWorkEmail(db, user.id),
    }
  })

  /** Every Work channel I am in sees my profile as it is now. */
  const announceWork = (userId: string) => {
    for (const channelId of workChannelIds(db, userId)) announceMember(app, channelId, userId)
  }

  /**
   * Sets my work profile: what Work channels show instead of my nickname. Every Work channel I am
   * in sees the change at once.
   */
  app.put('/me/work-profile', async (request) => {
    const me = currentUser(request)
    setWorkProfile(db, me.id, parse(workProfileSchema, request.body))
    announceWork(me.id)
    return { workProfile: getWorkProfile(db, me.id) }
  })

  /**
   * Sets my work email. The sign-in email, once confirmed, is kept at once; any other address
   * gets a 6-digit code first (`pending`), typed back through /me/work-email/confirm. Needs a
   * work profile. `sent: false`: a code went to that address under a minute ago.
   */
  app.put('/me/work-email', LIMIT, async (request) => {
    const me = currentUser(request)
    const { email } = parse(workEmailBody, request.body)
    if (!getWorkProfile(db, me.id)) {
      throw conflict('work_profile_required', 'Fill in your work profile first')
    }
    const account = getAccount(db, me.id)
    if (account.email && account.emailVerified && emailKey(account.email) === emailKey(email)) {
      setWorkEmail(db, me.id, account.email)
      announceWork(me.id)
      return { workProfile: getWorkProfile(db, me.id), pending: null, sent: false }
    }
    if (isEmailBanned(db, email)) throw emailNotAllowed()
    const sent = sendWorkEmailCode(app, me, email)
    return { workProfile: getWorkProfile(db, me.id), pending: email, sent }
  })

  /** Types back the code: right, and the address becomes my work email. */
  app.post('/me/work-email/confirm', LIMIT, async (request) => {
    const me = currentUser(request)
    const { code } = parse(workCodeBody, request.body)
    const result = checkWorkEmailCode(db, me.id, code)
    if ('problem' in result) {
      throw result.problem === 'wrong'
        ? badRequest('wrong_code', 'That code isn’t right')
        : badRequest('code_expired', 'That code has expired. Ask for a new one.')
    }
    setWorkEmail(db, me.id, result.email)
    announceWork(me.id)
    return { workProfile: getWorkProfile(db, me.id) }
  })

  /** Takes the work email off my member cards. */
  app.delete('/me/work-email', async (request) => {
    const me = currentUser(request)
    setWorkEmail(db, me.id, null)
    announceWork(me.id)
    return { workProfile: getWorkProfile(db, me.id) }
  })

  /** Checks `currentPassword` when the account has a password; a 400 wrong_password otherwise. */
  async function checkPassword(userId: string, given: string | undefined) {
    const existing = getPasswordHash(db, userId)
    if (existing && !(given && (await verifyPassword(given, existing)))) {
      throw badRequest('wrong_password', 'Your current password is not right')
    }
    return existing
  }

  /**
   * Adds the account's email (old accounts have none) or changes it, and mails a
   * confirmation link to it. Changing it needs the password, so a browser left
   * signed in cannot take the account over through "Forgot password".
   */
  app.put('/me/email', LIMIT, async (request) => {
    const me = currentUser(request)
    const { email, currentPassword } = parse(emailBody, request.body)
    await checkPassword(me.id, currentPassword)
    const before = getAccount(db, me.id)
    if (before.email && emailKey(before.email) === emailKey(email)) return { account: before }
    if (isEmailBanned(db, email)) throw emailNotAllowed()
    if (isEmailTaken(db, email, me.id)) {
      throw conflict('email_taken', 'That email already has an account')
    }
    setEmail(db, me.id, email)
    sendVerification(app, me, email)
    app.log.info({ userId: me.id, first: !before.email }, 'email set')
    return { account: getAccount(db, me.id) }
  })

  /** Mails the confirmation link again; `sent: false` when one went out under a minute ago. */
  app.post('/me/email/verify', LIMIT, async (request) => {
    const me = currentUser(request)
    const { email, emailVerified } = getAccount(db, me.id)
    if (!email) throw badRequest('no_email', 'Add an email first')
    if (emailVerified) return { sent: false }
    return { sent: sendVerification(app, me, email) }
  })

  /**
   * Sets the first password, or changes it (the current one is then required).
   * Every other session of the account ends, so a changed password also signs
   * out a device someone else might be using.
   */
  app.put('/me/password', LIMIT, async (request) => {
    const me = currentUser(request)
    const { currentPassword, newPassword } = parse(passwordBody, request.body)
    const existing = await checkPassword(me.id, currentPassword)
    setPasswordHash(db, me.id, await hashPassword(newPassword))
    if (request.sessionHash) {
      for (const hash of deleteOtherSessions(db, me.id, request.sessionHash)) {
        app.hub.disconnectSession(hash)
      }
    }
    app.log.info({ userId: me.id, first: !existing }, 'password set')
    return { ok: true }
  })

  app.patch('/me', async (request) => {
    const me = currentUser(request)
    const patch = parse(patchMeBody, request.body)
    // Nicknames are only what people see: two people may share one.
    const user = updateUser(db, me.id, patch)
    if (!user) throw unauthorized()
    app.hub.toContacts(user.id, { type: 'user.updated', data: user })
    return { user }
  })

  /** Reorders the dock: `channelIds` must list each of the user's channels exactly once. */
  app.put('/me/channels/order', async (request) => {
    const me = currentUser(request)
    const { channelIds } = parse(dockOrderBody, request.body)
    const channels = db.transaction(() => {
      const mine = new Set(listMyChannels(db, me.id).map((channel) => channel.id))
      const given = new Set(channelIds)
      const exact =
        given.size === channelIds.length &&
        given.size === mine.size &&
        channelIds.every((id) => mine.has(id))
      if (!exact) {
        throw badRequest('validation_error', 'channelIds must list each of your channels once')
      }
      setDockOrder(db, me.id, channelIds)
      return listMyChannels(db, me.id)
    })()
    app.hub.toUsers([me.id], {
      type: 'dock.updated',
      data: { channelIds: channels.map((channel) => channel.id) },
    })
    return { channels }
  })
}
