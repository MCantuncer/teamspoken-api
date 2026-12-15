import type { Db } from '../db/database.ts'
import { newId } from '../db/ids.ts'
import { createMeeting, getMeeting, type Meeting } from './meetings.ts'
import { type Every, startsBetween } from './repeat.ts'

/** How far ahead a series' meetings are made: about three months, topped up as days pass. */
export const MADE_AHEAD_MS = 90 * 24 * 60 * 60 * 1000
/** Topped up once it falls a day behind, so the clock's check is a cheap no-op most of the time. */
const TOP_UP_SLACK_MS = 24 * 60 * 60 * 1000

export type Series = {
  id: string
  /** The first series of its chain: parts split off by "this and following" share it. */
  rootId: string
  channelId: string
  every: Every
  anchorAt: number
  durationMs: number
  timeZone: string
  untilAt: number | null
  madeUntil: number
}

type SeriesRow = {
  id: string
  root_id: string
  channel_id: string
  every: Every
  anchor_at: number
  duration_ms: number
  time_zone: string
  until_at: number | null
  made_until: number
}

const toSeries = (row: SeriesRow): Series => ({
  id: row.id,
  rootId: row.root_id,
  channelId: row.channel_id,
  every: row.every,
  anchorAt: row.anchor_at,
  durationMs: row.duration_ms,
  timeZone: row.time_zone,
  untilAt: row.until_at,
  madeUntil: row.made_until,
})

export function getSeries(db: Db, id: string): Series | undefined {
  const row = db.prepare<[string], SeriesRow>('SELECT * FROM meeting_series WHERE id = ?').get(id)
  return row && toSeries(row)
}

/**
 * A new series whose first meeting starts at `anchorAt` (made by the caller). `rootId`: the chain
 * it continues, when split off another series.
 */
export function createSeries(
  db: Db,
  input: Omit<Series, 'id' | 'madeUntil' | 'rootId'> & { rootId?: string },
): Series {
  const id = newId()
  const rootId = input.rootId ?? id
  db.prepare(
    `INSERT INTO meeting_series (id, root_id, channel_id, every, anchor_at, duration_ms, time_zone, until_at, made_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    rootId,
    input.channelId,
    input.every,
    input.anchorAt,
    input.durationMs,
    input.timeZone,
    input.untilAt,
    input.anchorAt,
  )
  return { ...input, id, rootId, madeUntil: input.anchorAt }
}

/** No meeting of the chain starts after `at` any more, in any of its parts. */
export function endChain(db: Db, rootId: string, at: number) {
  db.prepare(
    `UPDATE meeting_series SET until_at = MIN(COALESCE(until_at, ?), ?), made_until = MIN(made_until, ?)
     WHERE root_id = ?`,
  ).run(at, at, at, rootId)
}

/** The chain's last part (by anchor): its rule and end are the chain's as people last set them. */
export function lastPart(db: Db, rootId: string): Series | undefined {
  const row = db
    .prepare<[string], SeriesRow>(
      'SELECT * FROM meeting_series WHERE root_id = ? ORDER BY anchor_at DESC, id DESC LIMIT 1',
    )
    .get(rootId)
  return row && toSeries(row)
}

/** The chain's meetings from `from` on (inclusive), earliest first, across all its parts. */
export function chainMeetingIds(db: Db, rootId: string, from: number): string[] {
  return db
    .prepare<[string, number], string>(
      `SELECT m.id FROM meetings m JOIN meeting_series s ON s.id = m.series_id
       WHERE s.root_id = ? AND m.starts_at >= ? ORDER BY m.starts_at, m.id`,
    )
    .pluck()
    .all(rootId, from)
}

export function setMeetingSeries(db: Db, meetingId: string, seriesId: string | null) {
  db.prepare('UPDATE meetings SET series_id = ? WHERE id = ?').run(seriesId, meetingId)
}

/**
 * Makes the series' meetings up to three months ahead (or its end), each a copy of its latest
 * meeting's title, owner and people. A series whose meetings were all cancelled makes no more.
 */
export function makeSeriesMeetings(db: Db, seriesId: string, now = Date.now()): Meeting[] {
  const series = getSeries(db, seriesId)
  if (!series) return []
  const upTo = Math.min(now + MADE_AHEAD_MS, series.untilAt ?? Number.POSITIVE_INFINITY)
  if (upTo <= series.madeUntil) return []
  const latestId = db
    .prepare<[string], string>(
      'SELECT id FROM meetings WHERE series_id = ? ORDER BY starts_at DESC, id DESC LIMIT 1',
    )
    .pluck()
    .get(seriesId)
  const template = latestId ? getMeeting(db, latestId) : undefined
  if (!template) return []
  const starts = startsBetween(
    series.anchorAt,
    series.every,
    series.timeZone,
    series.madeUntil,
    upTo,
  )
  return db.transaction(() => {
    const made = starts.map((start) =>
      createMeeting(db, {
        channelId: series.channelId,
        ownerId: template.ownerId,
        title: template.title,
        startsAt: start,
        endsAt: start + series.durationMs,
        invited: template.invited,
        seriesId,
      }),
    )
    db.prepare('UPDATE meeting_series SET made_until = ? WHERE id = ?').run(upTo, seriesId)
    return made
  })()
}

/** The clock's part: every series that has fallen a day behind gets its next meetings. */
export function topUpSeries(db: Db, now = Date.now()): Meeting[] {
  const due = db
    .prepare<[number], string>(
      `SELECT id FROM meeting_series
       WHERE made_until < ? AND (until_at IS NULL OR made_until < until_at)`,
    )
    .pluck()
    .all(now + MADE_AHEAD_MS - TOP_UP_SLACK_MS)
  return due.flatMap((id) => makeSeriesMeetings(db, id, now))
}
