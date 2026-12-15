import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  call,
  createChannel,
  invite,
  join,
  ownerAndMember,
  setup,
  type TestApp,
} from './helpers.ts'

const at = (hour: number, minute = 0) =>
  new Date(Date.UTC(2026, 11, 17, hour, minute)).toISOString()
const week = { from: '2026-12-14T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' }

async function calendarOn(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  return { owner, member, third }
}

const listWeek = (app: TestApp, session: string, channelId = app.channelId) =>
  call(app, session, 'GET', `/api/channels/${channelId}/meetings?from=${week.from}&to=${week.to}`)

test('meetings wait for Calendar to be switched on', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const res = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Standup',
    startsAt: at(9),
    endsAt: at(9, 15),
  })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().error.code, 'calendar_off')
  assert.equal((await listWeek(app, owner.session)).statusCode, 403)
})

test('any member makes a meeting; everyone in the channel sees it in the week', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const res = await call(app, member.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: '  Design review ',
    startsAt: at(15),
    endsAt: at(15, 30),
    invited: [owner.user.id, member.user.id, owner.user.id],
  })
  assert.equal(res.statusCode, 201, res.body)
  const { meeting } = res.json()
  assert.equal(meeting.title, 'Design review')
  assert.equal(meeting.ownerId, member.user.id)
  assert.deepEqual(meeting.invited, [owner.user.id], 'the owner is not their own guest; no doubles')
  assert.equal(meeting.startsAt, at(15))

  const seen = (await listWeek(app, third.session)).json().meetings
  assert.deepEqual(
    seen.map((m: { id: string }) => m.id),
    [meeting.id],
  )
  // Outside the asked window, nothing.
  const later = await call(
    app,
    third.session,
    'GET',
    `/api/channels/${app.channelId}/meetings?from=2026-12-21T00:00:00Z&to=2026-12-28T00:00:00Z`,
  )
  assert.deepEqual(later.json().meetings, [])
})

test('times and people are checked', async (t) => {
  const app = await setup(t)
  const { owner } = await calendarOn(app)
  const url = `/api/channels/${app.channelId}/meetings`
  const make = (body: object) => call(app, owner.session, 'POST', url, body)
  assert.equal(
    (await make({ title: 'x', startsAt: at(10), endsAt: at(10) })).json().error.code,
    'bad_time',
  )
  assert.equal(
    (await make({ title: 'x', startsAt: at(10), endsAt: '2026-12-19T10:00:00Z' })).json().error
      .code,
    'too_long',
  )
  assert.equal((await make({ title: ' ', startsAt: at(10), endsAt: at(11) })).statusCode, 400)
  assert.equal((await make({ title: 'x', startsAt: 'tomorrow', endsAt: at(11) })).statusCode, 400)

  const elsewhere = await createChannel(app, owner.session, 'Elsewhere')
  const stranger = await join(app, await invite(app, owner.session, elsewhere.id), 'Stranger')
  const res = await make({
    title: 'x',
    startsAt: at(10),
    endsAt: at(11),
    invited: [stranger.user.id],
  })
  assert.equal(res.json().error.code, 'not_a_member')

  assert.equal(
    (
      await call(app, owner.session, 'GET', `${url}?from=${week.from}&to=2027-03-01T00:00:00Z`)
    ).json().error.code,
    'bad_range',
  )
})

test('only the owner and channel admins change or cancel a meeting', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const made = await call(app, member.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Retro',
    startsAt: at(16),
    endsAt: at(16, 45),
  })
  const url = `/api/meetings/${made.json().meeting.id}`

  assert.equal(
    (await call(app, third.session, 'PATCH', url, { title: 'Mine now' })).statusCode,
    403,
  )
  assert.equal((await call(app, third.session, 'DELETE', url)).statusCode, 403)

  const moved = await call(app, member.session, 'PATCH', url, {
    startsAt: at(17),
    endsAt: at(17, 30),
    invited: [third.user.id],
  })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().meeting.startsAt, at(17))
  assert.deepEqual(moved.json().meeting.invited, [third.user.id])

  // Moving the start past the end is refused.
  assert.equal(
    (await call(app, member.session, 'PATCH', url, { startsAt: at(18) })).json().error.code,
    'bad_time',
  )

  // The channel's owner may tidy up anyone's meeting.
  assert.equal(
    (await call(app, owner.session, 'PATCH', url, { title: 'Retro (moved)' })).statusCode,
    200,
  )
  assert.equal((await call(app, owner.session, 'DELETE', url)).statusCode, 200)
  assert.deepEqual((await listWeek(app, member.session)).json().meetings, [])
  assert.equal((await call(app, owner.session, 'DELETE', url)).statusCode, 404)
})

test('outsiders cannot see a meeting; people who leave drop off its list', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  const made = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Planning',
    startsAt: at(11),
    endsAt: at(12),
    invited: [member.user.id],
  })
  const id = made.json().meeting.id

  const elsewhere = await createChannel(app, owner.session, 'Elsewhere')
  const stranger = await join(app, await invite(app, owner.session, elsewhere.id), 'Stranger')
  assert.equal(
    (await call(app, stranger.session, 'PATCH', `/api/meetings/${id}`, { title: 'x' })).statusCode,
    404,
  )
  assert.equal((await listWeek(app, stranger.session)).statusCode, 404)

  await call(
    app,
    member.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
  )
  const [meeting] = (await listWeek(app, owner.session)).json().meetings
  assert.deepEqual(meeting.invited, [])
})

test('invited people answer; only the owner reads why someone declined', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const made = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Release planning',
    startsAt: at(15),
    endsAt: at(16),
    invited: [member.user.id, third.user.id],
  })
  const id = made.json().meeting.id
  const answer = (session: string, body: object) =>
    call(app, session, 'PUT', `/api/meetings/${id}/answer`, body)

  // The owner is not invited to their own meeting, so does not answer it.
  assert.equal((await answer(owner.session, { answer: 'going' })).statusCode, 403)
  assert.equal((await answer(member.session, { answer: 'sure' })).statusCode, 400)

  const going = await answer(member.session, { answer: 'going', reason: 'ignored' })
  assert.equal(going.statusCode, 200, going.body)
  assert.deepEqual(going.json().meeting.answers, { [member.user.id]: 'going' })

  const declined = await answer(third.session, {
    answer: 'declined',
    reason: '  Customer call at 15:00 ',
  })
  assert.equal(declined.json().meeting.answers[third.user.id], 'declined')
  assert.equal(
    JSON.stringify(declined.json()).includes('Customer'),
    false,
    'the reason stays private',
  )

  const reasons = `/api/meetings/${id}/reasons`
  assert.equal((await call(app, member.session, 'GET', reasons)).statusCode, 403)
  assert.deepEqual((await call(app, owner.session, 'GET', reasons)).json().reasons, [
    { userId: third.user.id, reason: 'Customer call at 15:00' },
  ])

  // Changing one's mind to Maybe drops the reason.
  await answer(third.session, { answer: 'maybe' })
  assert.deepEqual((await call(app, owner.session, 'GET', reasons)).json().reasons, [])

  // A new title keeps the answers; a new time clears them.
  const renamed = await call(app, owner.session, 'PATCH', `/api/meetings/${id}`, {
    title: 'Release sync',
  })
  assert.equal(Object.keys(renamed.json().meeting.answers).length, 2)
  const moved = await call(app, owner.session, 'PATCH', `/api/meetings/${id}`, {
    startsAt: at(17),
    endsAt: at(18),
  })
  assert.deepEqual(moved.json().meeting.answers, {})
})
