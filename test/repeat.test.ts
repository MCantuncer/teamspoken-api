import assert from 'node:assert/strict'
import { test } from 'node:test'
import { instantOf, isTimeZone, startsBetween, wallAt } from '../src/calendar/repeat.ts'

const iso = (ms: number) => new Date(ms).toISOString()
const at = (text: string) => Date.parse(text)

test('wall clock times in a time zone', () => {
  assert.equal(
    iso(instantOf({ year: 2026, month: 12, day: 15, hour: 9, minute: 0 }, 'Europe/Istanbul')),
    '2026-12-15T06:00:00.000Z',
  )
  assert.deepEqual(wallAt(at('2026-07-01T07:00:00Z'), 'Europe/Berlin'), {
    year: 2026,
    month: 7,
    day: 1,
    hour: 9,
    minute: 0,
  })
  assert.equal(isTimeZone('Europe/Istanbul'), true)
  assert.equal(isTimeZone('Mars/Olympus'), false)
})

test('weekly at 09:00 stays at 09:00 across a clock change', () => {
  // Berlin goes to summer time on 29 March 2026.
  const starts = startsBetween(
    at('2026-03-16T08:00:00Z'),
    'week',
    'Europe/Berlin',
    0,
    at('2026-04-07T00:00:00Z'),
  )
  assert.deepEqual(starts.map(iso), [
    '2026-03-16T08:00:00.000Z',
    '2026-03-23T08:00:00.000Z',
    '2026-03-30T07:00:00.000Z',
    '2026-04-06T07:00:00.000Z',
  ])
})

test('weekdays skip the weekend; months skip a missing day; after is exclusive', () => {
  const fri = at('2026-12-18T06:00:00Z')
  const weekdays = startsBetween(fri, 'weekday', 'Europe/Istanbul', fri, at('2026-12-23T00:00:00Z'))
  assert.deepEqual(weekdays.map(iso), ['2026-12-21T06:00:00.000Z', '2026-12-22T06:00:00.000Z'])
  const months = startsBetween(
    at('2027-01-31T10:00:00Z'),
    'month',
    'UTC',
    0,
    at('2027-05-01T00:00:00Z'),
  )
  assert.deepEqual(months.map(iso), ['2027-01-31T10:00:00.000Z', '2027-03-31T10:00:00.000Z'])
  assert.equal(startsBetween(fri, '2weeks', 'UTC', 0, at('2027-01-16T00:00:00Z')).length, 3)
})
