import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, createChannel, invite, join, ownerAndMember, setup } from './helpers.ts'

const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

test('Your day lists my meetings across channels with Calendar on, and nobody else’s', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  const other = await createChannel(app, member.session, 'Side project')
  await call(app, member.session, 'PATCH', `/api/channels/${other.id}`, { calendarEnabled: true })
  const now = Date.now()
  const make = async (
    session: string,
    channelId: string,
    title: string,
    invited: string[],
    at: number,
  ) => {
    const res = await call(app, session, 'POST', `/api/channels/${channelId}/meetings`, {
      title,
      startsAt: iso(at),
      endsAt: iso(at + HOUR),
      invited,
    })
    assert.equal(res.statusCode, 201, res.body)
  }
  await make(owner.session, app.channelId, 'Invited', [member.user.id], now + 2 * HOUR)
  await make(owner.session, app.channelId, 'Not mine', [third.user.id], now + 3 * HOUR)
  await make(member.session, other.id, 'Mine elsewhere', [], now + 4 * HOUR)
  await make(member.session, app.channelId, 'Too late', [], now + 30 * HOUR)

  const from = iso(now)
  const to = iso(now + 24 * HOUR)
  const res = await call(app, member.session, 'GET', `/api/me/meetings?from=${from}&to=${to}`)
  assert.equal(res.statusCode, 200, res.body)
  const titles = (res.json().meetings as { title: string }[]).map((m) => m.title)
  assert.deepEqual(titles, ['Invited', 'Mine elsewhere'])

  // Calendar off in a channel hides its meetings.
  await call(app, member.session, 'PATCH', `/api/channels/${other.id}`, { calendarEnabled: false })
  const after = await call(app, member.session, 'GET', `/api/me/meetings?from=${from}&to=${to}`)
  assert.deepEqual(
    (after.json().meetings as { title: string }[]).map((m) => m.title),
    ['Invited'],
  )

  // Leaving the channel hides them too.
  await call(
    app,
    member.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
  )
  const gone = await call(app, member.session, 'GET', `/api/me/meetings?from=${from}&to=${to}`)
  assert.deepEqual(gone.json().meetings, [])

  const wide = await call(
    app,
    member.session,
    'GET',
    `/api/me/meetings?from=${from}&to=${iso(now + 50 * 24 * HOUR)}`,
  )
  assert.equal(wide.statusCode, 400)
})
