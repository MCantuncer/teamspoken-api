import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, invite, join, ownerAndMember, setup, type TestApp } from './helpers.ts'

type M = { id: string; title: string; startsAt: string; repeat: { every: string } | null }

async function weekly(t: Parameters<typeof setup>[0]) {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  const res = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Weekly sync',
    startsAt: '2027-01-04T06:00:00.000Z',
    endsAt: '2027-01-04T06:30:00.000Z',
    invited: [member.user.id],
    repeat: { every: 'week', until: '2027-01-25T23:00:00.000Z', timeZone: 'Europe/Istanbul' },
  })
  assert.equal(res.statusCode, 201, res.body)
  return { app, owner, member }
}

const list = async (app: TestApp, session: string): Promise<M[]> =>
  (
    await call(
      app,
      session,
      'GET',
      `/api/channels/${app.channelId}/meetings?from=2027-01-01T00:00:00Z&to=2027-02-10T00:00:00Z`,
    )
  ).json().meetings

test('a weekly meeting is made for each week up to its end', async (t) => {
  const { app, owner } = await weekly(t)
  const meetings = await list(app, owner.session)
  assert.deepEqual(
    meetings.map((m) => m.startsAt),
    ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'].map((day) => `${day}T06:00:00.000Z`),
  )
  assert.ok(meetings.every((m) => m.repeat?.every === 'week' && m.title === 'Weekly sync'))
})

test('this one, or this and following', async (t) => {
  const { app, owner } = await weekly(t)
  const [first, second, third] = await list(app, owner.session)
  assert.ok(first && second && third)
  const patch = (id: string, body: object) =>
    call(app, owner.session, 'PATCH', `/api/meetings/${id}`, body)

  assert.equal((await patch(first.id, { title: 'Kick-off' })).statusCode, 200)
  assert.deepEqual(
    (await list(app, owner.session)).map((m) => m.title),
    ['Kick-off', 'Weekly sync', 'Weekly sync', 'Weekly sync'],
  )

  await patch(third.id, { title: 'Sync', scope: 'following' })
  assert.deepEqual(
    (await list(app, owner.session)).map((m) => m.title),
    ['Kick-off', 'Weekly sync', 'Sync', 'Sync'],
  )

  // Moved an hour later from the second on: the later ones are made again at the new time.
  const res = await patch(second.id, {
    startsAt: '2027-01-11T07:00:00.000Z',
    endsAt: '2027-01-11T07:30:00.000Z',
    scope: 'following',
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(
    (await list(app, owner.session)).map((m) => m.startsAt.slice(5, 16)),
    ['01-04T06:00', '01-11T07:00', '01-18T07:00', '01-25T07:00'],
  )
})

test('cancel this and following; stop repeating', async (t) => {
  const { app, owner } = await weekly(t)
  const [, second, third] = await list(app, owner.session)
  assert.ok(second && third)
  const gone = await call(app, owner.session, 'DELETE', `/api/meetings/${third.id}?scope=following`)
  assert.equal(gone.json().cancelled, 2)
  assert.equal((await list(app, owner.session)).length, 2)

  await call(app, owner.session, 'PATCH', `/api/meetings/${second.id}`, { repeat: null })
  const left = await list(app, owner.session)
  assert.equal(left.length, 2)
  assert.equal(left[1]?.repeat, null)
})

test('a meeting starts repeating; bad time zones are refused', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  const url = `/api/channels/${app.channelId}/meetings`
  const one = {
    title: 'Lunch',
    startsAt: '2027-01-05T10:00:00.000Z',
    endsAt: '2027-01-05T11:00:00.000Z',
  }
  const bad = await call(app, owner.session, 'POST', url, {
    ...one,
    repeat: { every: 'day', timeZone: 'Mars/Olympus' },
  })
  assert.equal(bad.json().error.code, 'bad_time_zone')
  const { meeting } = (await call(app, owner.session, 'POST', url, one)).json()
  await call(app, owner.session, 'PATCH', `/api/meetings/${meeting.id}`, {
    repeat: { every: 'weekday', until: '2027-01-11T23:00:00.000Z', timeZone: 'UTC' },
  })
  // Tue 5 to Mon 11, weekdays: 5, 6, 7, 8, 11.
  assert.equal((await list(app, owner.session)).length, 5)
})
