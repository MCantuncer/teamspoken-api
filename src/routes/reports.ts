import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { channelAccess, currentUser, requireUser, roomAccess } from '../auth/guards.ts'
import { SESSION_COOKIE } from '../auth/session.ts'
import { getMember } from '../db/channels.ts'
import { getMessage } from '../db/messages.ts'
import {
  countEstablishedReporters,
  createReport,
  hasFalseUrgentReport,
  REPORT_REASONS,
  type ReportReason,
  URGENT_REASONS,
} from '../db/reports.ts'
import { heldAt, isSiteAdmin, siteAdminIds } from '../db/users.ts'
import { badRequest, conflict, notFound, parse } from '../errors.ts'
import { announceReports, isNewAccount, setOnHold } from '../safety/holds.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })
const memberParams = z.object({ id: z.string().min(1).max(64), userId: z.string().min(1).max(64) })
const reportBody = z.object({ reason: z.enum(REPORT_REASONS) })

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

/** Per session: a reporter cannot flood the review queue. */
const LIMIT = {
  config: {
    rateLimit: {
      max: 10,
      timeWindow: '10 minutes',
      keyGenerator: (request: FastifyRequest) => request.cookies[SESSION_COOKIE] ?? request.ip,
    },
  },
}

/**
 * Reports. Anyone can report a message, or a person, in a channel they share; site admins review
 * them on the Admin page. Nobody else is told who reported whom. When REPORTS_TO_HOLD different
 * established people report one account within a day, it goes on hold (reads and listens only)
 * until a site admin decides; one child safety or underage report from an established account is
 * enough, unless an admin once dismissed such a report of theirs. Site admins are never put on hold this way.
 */
export async function reportRoutes(app: FastifyInstance) {
  const { db, config } = app
  app.addHook('preHandler', requireUser)

  function file(
    reporterId: string,
    input: {
      targetId: string
      channelId: string
      messageId: string | null
      messageBody: string | null
      reason: ReportReason
    },
  ) {
    if (input.targetId === reporterId)
      throw badRequest('invalid_target', 'You cannot report yourself')
    const added = createReport(db, { reporterId, ...input })
    if (added) {
      app.log.info({ by: reporterId, userId: input.targetId, reason: input.reason }, 'report filed')
      announceReports(app, siteAdminIds(db))
      maybeHold(reporterId, input.targetId, input.reason)
    }
    return { ok: true }
  }

  function maybeHold(reporterId: string, targetId: string, reason: ReportReason) {
    if (config.REPORTS_TO_HOLD === 0 || heldAt(db, targetId) !== null) return
    if (isSiteAdmin(db, targetId)) return
    // Child safety and underage cannot wait for more reports: one from an established account is
    // enough, unless that reporter once filed such a report an admin dismissed.
    if (
      URGENT_REASONS.includes(reason) &&
      !isNewAccount(app, reporterId) &&
      !hasFalseUrgentReport(db, reporterId)
    ) {
      setOnHold(app, targetId, true, `${reason} report`)
      return
    }
    const now = Date.now()
    const reporters = countEstablishedReporters(
      db,
      targetId,
      now - DAY_MS,
      now - config.NEW_ACCOUNT_HOURS * HOUR_MS,
    )
    if (reporters >= config.REPORTS_TO_HOLD) setOnHold(app, targetId, true, 'reports')
  }

  /** Reports a message; a copy of its text is kept with the report for the reviewer. */
  app.post('/messages/:id/report', LIMIT, async (request, reply) => {
    const me = currentUser(request)
    const { reason } = parse(reportBody, request.body)
    const message = getMessage(db, parse(idParams, request.params).id)
    if (!message) throw notFound('Message')
    const { room } = roomAccess(request, message.roomId)
    // Already removed, and its copy is with Speik's admins.
    if (message.removedAt)
      throw conflict('message_removed', 'A moderator already removed this message')
    const result = file(me.id, {
      targetId: message.authorId,
      channelId: room.channelId,
      messageId: message.id,
      messageBody: message.body,
      reason,
    })
    return reply.code(201).send(result)
  })

  /** Reports a person in a channel both are in (their behaviour in calls, their name, a pattern). */
  app.post('/channels/:id/members/:userId/report', LIMIT, async (request, reply) => {
    const me = currentUser(request)
    const params = parse(memberParams, request.params)
    const { reason } = parse(reportBody, request.body)
    const { channel } = channelAccess(request, params.id)
    if (!getMember(db, channel.id, params.userId)) throw notFound('Member')
    const result = file(me.id, {
      targetId: params.userId,
      channelId: channel.id,
      messageId: null,
      messageBody: null,
      reason,
    })
    return reply.code(201).send(result)
  })
}
