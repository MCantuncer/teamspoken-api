import type { Db } from './database.ts'
import { newId, toIso } from './ids.ts'
import { avatarUrl } from './users.ts'

export const REPORT_REASONS = [
  'harassment',
  'hate',
  'threat',
  'sexual',
  'child_safety',
  'underage',
  'spam',
  'other',
] as const
export type ReportReason = (typeof REPORT_REASONS)[number]

/** Reasons that cannot wait for more reports: one from an established account holds the person. */
export const URGENT_REASONS: readonly ReportReason[] = ['child_safety', 'underage']

/**
 * Files a report. Returns false when the reporter already has an open report on this person:
 * one open report per reporter and person, so reporting someone again adds nothing.
 */
export function createReport(
  db: Db,
  input: {
    reporterId: string
    targetId: string
    channelId: string
    messageId: string | null
    messageBody: string | null
    reason: ReportReason
  },
): boolean {
  const result = db
    .prepare(
      `INSERT INTO reports (id, reporter_id, target_id, channel_id, message_id, message_body, reason, created_at)
       VALUES (@id, @reporterId, @targetId, @channelId, @messageId, @messageBody, @reason, @createdAt)
       ON CONFLICT DO NOTHING`,
    )
    .run({ id: newId(), ...input, createdAt: Date.now() })
  return result.changes === 1
}

/**
 * How many different people reported `targetId` since `since` (ms) with reports still open,
 * counting only reporters whose own account is older than `reporterCreatedBefore` (ms): a batch
 * of fresh accounts cannot put someone on hold.
 */
export function countEstablishedReporters(
  db: Db,
  targetId: string,
  since: number,
  reporterCreatedBefore: number,
): number {
  return (
    db
      .prepare<[string, number, number], { n: number }>(
        `SELECT count(DISTINCT r.reporter_id) AS n
         FROM reports r JOIN users u ON u.id = r.reporter_id
         WHERE r.target_id = ? AND r.resolved_at IS NULL AND r.created_at >= ? AND u.created_at < ?`,
      )
      .get(targetId, since, reporterCreatedBefore)?.n ?? 0
  )
}

export type OpenReport = {
  id: string
  reporter: { id: string; nickname: string }
  channel: { id: string; name: string } | null
  messageId: string | null
  messageBody: string | null
  reason: ReportReason
  createdAt: string
}

export type ReportedPerson = {
  user: {
    id: string
    nickname: string
    color: string
    /** Shown to site admins even while the account is on hold. */
    avatarUrl: string | null
    avatarSeed: number
    email: string | null
    createdAt: string
    heldAt: string | null
  }
  reports: OpenReport[]
}

type Row = {
  id: string
  reporter_id: string
  reporter_nickname: string
  target_id: string
  target_nickname: string
  target_color: string
  target_avatar_key: string | null
  target_avatar_seed: number
  target_email: string | null
  target_created_at: number
  target_held_at: number | null
  channel_id: string | null
  channel_name: string | null
  message_id: string | null
  message_body: string | null
  reason: ReportReason
  created_at: number
}

/** Open reports, grouped by the person reported; the most recently reported person first. */
export function listOpenReports(db: Db): ReportedPerson[] {
  const rows = db
    .prepare<[], Row>(
      `SELECT r.id, r.reporter_id, rep.nickname AS reporter_nickname,
              r.target_id, t.nickname AS target_nickname, t.color AS target_color, t.avatar_key AS target_avatar_key,
              t.avatar_seed AS target_avatar_seed,
              t.email AS target_email, t.created_at AS target_created_at, t.held_at AS target_held_at,
              r.channel_id, c.name AS channel_name, r.message_id, r.message_body, r.reason, r.created_at
       FROM reports r
       JOIN users rep ON rep.id = r.reporter_id
       JOIN users t ON t.id = r.target_id
       LEFT JOIN channels c ON c.id = r.channel_id
       WHERE r.resolved_at IS NULL
       ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all()
  const people = new Map<string, ReportedPerson>()
  for (const row of rows) {
    let person = people.get(row.target_id)
    if (!person) {
      person = {
        user: {
          id: row.target_id,
          nickname: row.target_nickname,
          color: row.target_color,
          avatarUrl: row.target_avatar_key ? avatarUrl(row.target_id, row.target_avatar_key) : null,
          avatarSeed: row.target_avatar_seed,
          email: row.target_email,
          createdAt: toIso(row.target_created_at),
          heldAt: row.target_held_at === null ? null : toIso(row.target_held_at),
        },
        reports: [],
      }
      people.set(row.target_id, person)
    }
    person.reports.push({
      id: row.id,
      reporter: { id: row.reporter_id, nickname: row.reporter_nickname },
      channel:
        row.channel_id && row.channel_name ? { id: row.channel_id, name: row.channel_name } : null,
      messageId: row.message_id,
      messageBody: row.message_body,
      reason: row.reason,
      createdAt: toIso(row.created_at),
    })
  }
  return [...people.values()]
}

export function countOpenReports(db: Db): number {
  return (
    db
      .prepare<[], { n: number }>(
        'SELECT count(DISTINCT target_id) AS n FROM reports WHERE resolved_at IS NULL',
      )
      .get()?.n ?? 0
  )
}

/** Closes every open report on `targetId` with an outcome; returns how many were open. */
export function resolveReports(
  db: Db,
  targetId: string,
  by: string,
  outcome: 'dismissed' | 'actioned',
): number {
  return db
    .prepare(
      'UPDATE reports SET resolved_at = ?, resolved_by = ?, outcome = ? WHERE target_id = ? AND resolved_at IS NULL',
    )
    .run(Date.now(), by, outcome, targetId).changes
}

/** True if an admin ever dismissed an urgent report (child safety, underage) this person filed. */
export function hasFalseUrgentReport(db: Db, reporterId: string): boolean {
  return (
    db
      .prepare<[string], { one: number }>(
        `SELECT 1 AS one FROM reports
         WHERE reporter_id = ? AND reason IN ('child_safety', 'underage') AND outcome = 'dismissed'
         LIMIT 1`,
      )
      .get(reporterId) !== undefined
  )
}
