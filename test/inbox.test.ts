import assert from 'node:assert/strict'
import { test } from 'node:test'
import { remindSoon } from '../src/calendar/notify.ts'
import { KEEP_MS, sweepInbox } from '../src/inbox/inbox.ts'
import { call, invite, join, ownerAndMember, setup, type TestApp } from './helpers.ts'

const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

type Item = {
  id: string
  kind: string
  meetingId: string | null
  actorId: string | null
  data: Record<string, unknown>
  readAt: string | null
}

async function calendarOn(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  return { owner, member, third }
}

async function meet(app: TestApp, session: string, invited: string[], startIn: number, more = {}) {
  const now = Date.now()
  const res = await call(app, session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Design review',
    startsAt: iso(now + startIn * MIN),
    endsAt: iso(now + (startIn + 30) * MIN),
    invited,
    ...more,
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().meeting as { id: string; startsAt: string }
}

async function inbox(app: TestApp, session: string) {
  const res = await call(app, session, 'GET', '/api/me/inbox')
  assert.equal(res.statusCode, 200, res.body)
  return res.json() as { items: Item[]; unread: number }
}

test('invited people get an Inbox item; the one who invited does not', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], 120)

  const mine = await inbox(app, member.session)
  assert.equal(mine.unread, 1)
  assert.equal(mine.items[0]?.kind, 'meeting.invited')
  assert.equal(mine.items[0]?.meetingId, meeting.id)
  assert.equal(mine.items[0]?.actorId, owner.user.id)
  assert.equal(mine.items[0]?.data.title, 'Design review')
  assert.equal((await inbox(app, owner.session)).items.length, 0)
  assert.equal((await inbox(app, third.session)).items.length, 0, 'not invited: nothing')

  // Invited later: only the new person hears of it.
  await call(app, owner.session, 'PATCH', `/api/meetings/${meeting.id}`, {
    invited: [member.user.id, third.user.id],
  })
  assert.equal((await inbox(app, third.session)).items[0]?.kind, 'meeting.invited')
  assert.equal((await inbox(app, member.session)).items.length, 1)
})

test('a series invites once', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 120, {
    repeat: { every: 'week', timeZone: 'Europe/Istanbul' },
  })
  const { items } = await inbox(app, member.session)
  assert.equal(items.length, 1)
  assert.equal(items[0]?.data.every, 'week')
})

test('a new time tells the people already invited, with the old time', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], 120)
  const now = Date.now()
  await call(app, owner.session, 'PATCH', `/api/meetings/${meeting.id}`, {
    startsAt: iso(now + 180 * MIN),
    endsAt: iso(now + 200 * MIN),
    invited: [member.user.id, third.user.id],
  })
  const moved = (await inbox(app, member.session)).items[0]
  assert.equal(moved?.kind, 'meeting.moved')
  assert.equal(moved?.data.was, meeting.startsAt)
  const kinds = (await inbox(app, third.session)).items.map((item) => item.kind)
  assert.deepEqual(kinds, ['meeting.invited'], 'just invited: no "moved" too')
})

test('a decline tells the owner, with the reason only they read', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], 120)
  await call(app, member.session, 'PUT', `/api/meetings/${meeting.id}/answer`, {
    answer: 'declined',
    reason: 'Out that day',
  })
  // Declining again is not news.
  await call(app, member.session, 'PUT', `/api/meetings/${meeting.id}/answer`, {
    answer: 'declined',
  })
  const { items } = await inbox(app, owner.session)
  assert.equal(items.length, 1)
  assert.equal(items[0]?.kind, 'meeting.declined')
  assert.equal(items[0]?.actorId, member.user.id)
  assert.equal(items[0]?.data.reason, 'Out that day')
})

test('a cancel tells everyone in the meeting but the one who cancelled', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id, third.user.id], 120)
  const res = await call(app, owner.session, 'DELETE', `/api/meetings/${meeting.id}`)
  assert.equal(res.statusCode, 200)
  for (const person of [member, third]) {
    const items = (await inbox(app, person.session)).items
    assert.equal(items[0]?.kind, 'meeting.cancelled')
    assert.equal(items[0]?.data.title, 'Design review', 'still reads after the meeting is gone')
  }
  assert.equal((await inbox(app, owner.session)).items.length, 0)
})

test('a reminder goes once, 5 minutes before, to those who have not declined', async (t) => {
  const app = await setup(t)
  const { owner, member, third } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id, third.user.id], 20)
  await call(app, third.session, 'PUT', `/api/meetings/${meeting.id}/answer`, {
    answer: 'declined',
  })
  remindSoon(app, Date.now())
  assert.ok(!(await inbox(app, member.session)).items.some((item) => item.kind === 'meeting.soon'))

  const at = Date.parse(meeting.startsAt) - 4 * MIN
  remindSoon(app, at)
  remindSoon(app, at + 30_000)
  for (const person of [owner, member]) {
    const soon = (await inbox(app, person.session)).items.filter((i) => i.kind === 'meeting.soon')
    assert.equal(soon.length, 1)
    assert.ok(soon[0]?.data.roomId, 'carries the room to join')
  }
  const declined = (await inbox(app, third.session)).items
  assert.ok(!declined.some((item) => item.kind === 'meeting.soon'))
})

test('items are marked read one by one or all at once, and channels I left are hidden', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 120)
  await meet(app, owner.session, [member.user.id], 180)
  const { items } = await inbox(app, member.session)
  assert.equal(items.length, 2)

  const one = await call(app, member.session, 'POST', '/api/me/inbox/read', {
    ids: [items[0]?.id, 'not-mine'],
  })
  assert.deepEqual(one.json().ids, [items[0]?.id])
  assert.equal((await inbox(app, member.session)).unread, 1)
  const owners = await call(app, owner.session, 'POST', '/api/me/inbox/read', {
    ids: [items[1]?.id],
  })
  assert.deepEqual(owners.json().ids, [], 'not someone else’s')

  await call(app, member.session, 'POST', '/api/me/inbox/read', { all: true })
  const after = await inbox(app, member.session)
  assert.equal(after.unread, 0)
  assert.ok(after.items.every((item) => item.readAt))

  await call(
    app,
    member.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
  )
  assert.equal((await inbox(app, member.session)).items.length, 0)
})

test('old items are swept after 60 days', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 120)
  sweepInbox(app.db, Date.now() + KEEP_MS - MIN)
  assert.equal((await inbox(app, member.session)).items.length, 1)
  sweepInbox(app.db, Date.now() + KEEP_MS + MIN)
  assert.equal((await inbox(app, member.session)).items.length, 0)
})
