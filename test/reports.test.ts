import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FastifyInstance } from 'fastify'
import { call, invite, join, loungeId, newEmail, PASSWORD, setup, type TestApp } from './helpers.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Makes the account look `days` old, past the new-account limits. */
function age(app: FastifyInstance, userId: string, days = 2) {
  app.db
    .prepare('UPDATE users SET created_at = ? WHERE id = ?')
    .run(Date.now() - days * DAY_MS, userId)
}

/** The site admin (owner of the bootstrap channel) plus `count` members, all past the new-account limits. */
async function group(app: TestApp, count: number) {
  const admin = await join(app, app.ownerCode, 'Can')
  const code = await invite(app, admin.session, app.channelId)
  const members = []
  for (let i = 0; i < count; i++) members.push(await join(app, code, `Friend ${i + 1}`))
  for (const each of [admin, ...members]) age(app, each.user.id)
  const lounge = await loungeId(app, admin.session, app.channelId)
  return { admin, members, lounge }
}

const post = (app: FastifyInstance, session: string, roomId: string, body: string) =>
  call(app, session, 'POST', `/api/rooms/${roomId}/messages`, { body })

test('a reported message reaches the admins with its text; only admins see reports', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 2)
  const [bad, reporter] = members as [typeof admin, typeof admin]
  const message = (await post(app, bad.session, lounge, 'something nasty')).json().message

  const own = await call(app, bad.session, 'POST', `/api/messages/${message.id}/report`, {
    reason: 'harassment',
  })
  assert.equal(own.statusCode, 400)

  const bodyless = await call(app, reporter.session, 'POST', `/api/messages/${message.id}/report`, {
    reason: 'nonsense',
  })
  assert.equal(bodyless.statusCode, 400)

  const res = await call(app, reporter.session, 'POST', `/api/messages/${message.id}/report`, {
    reason: 'harassment',
  })
  assert.equal(res.statusCode, 201)
  // A second report from the same person adds nothing.
  await call(app, reporter.session, 'POST', `/api/messages/${message.id}/report`, {
    reason: 'hate',
  })

  // The author deleting the message does not hide it from review.
  await call(app, bad.session, 'DELETE', `/api/messages/${message.id}`)

  assert.equal((await call(app, reporter.session, 'GET', '/api/admin/reports')).statusCode, 404)
  const list = await call(app, admin.session, 'GET', '/api/admin/reports')
  assert.equal(list.statusCode, 200)
  const people = list.json().people
  assert.equal(people.length, 1)
  assert.equal(people[0].user.id, bad.user.id)
  assert.equal(people[0].reports.length, 1)
  assert.equal(people[0].reports[0].messageBody, 'something nasty')
  assert.equal(people[0].reports[0].reason, 'harassment')
  assert.equal(people[0].reports[0].reporter.nickname, 'Friend 2')
})

test('a person can be reported only in a channel both are in', async (t) => {
  const app = await setup(t)
  const { admin, members } = await group(app, 2)
  const [a, b] = members as [typeof admin, typeof admin]
  const url = `/api/channels/${app.channelId}/members/${a.user.id}/report`
  assert.equal((await call(app, b.session, 'POST', url, { reason: 'threat' })).statusCode, 201)

  const outsider = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up',
    payload: { nickname: 'Out', email: newEmail(), password: PASSWORD },
  })
  const session = outsider.cookies.find((c) => c.name === 'ts_session')?.value ?? ''
  assert.equal((await call(app, session, 'POST', url, { reason: 'threat' })).statusCode, 404)
})

test('three established people reporting one account put it on hold until an admin decides', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 4)
  const [bad, r1, r2, r3] = members as [typeof admin, typeof admin, typeof admin, typeof admin]
  const report = (session: string) =>
    call(app, session, 'POST', `/api/channels/${app.channelId}/members/${bad.user.id}/report`, {
      reason: 'harassment',
    })

  await report(r1.session)
  await report(r2.session)
  assert.equal((await post(app, bad.session, lounge, 'still here')).statusCode, 201)

  await report(r3.session)
  const blocked = await post(app, bad.session, lounge, 'and now?')
  assert.equal(blocked.statusCode, 403)
  assert.equal(blocked.json().error.code, 'on_hold')
  assert.equal((await call(app, bad.session, 'GET', '/api/me')).json().account.onHold, true)
  // Reading still works.
  assert.equal(
    (await call(app, bad.session, 'GET', `/api/rooms/${lounge}/messages`)).statusCode,
    200,
  )

  const users = (await call(app, admin.session, 'GET', '/api/admin/users')).json().users
  assert.equal(users.find((u: { id: string }) => u.id === bad.user.id).onHold, true)

  const dismissed = await call(
    app,
    admin.session,
    'POST',
    `/api/admin/users/${bad.user.id}/dismiss-reports`,
  )
  assert.equal(dismissed.statusCode, 200)
  assert.equal((await post(app, bad.session, lounge, 'back')).statusCode, 201)
  assert.equal(
    (await call(app, admin.session, 'GET', '/api/admin/reports')).json().people.length,
    0,
  )
})

test('one child safety report from an established account is enough for a hold', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 2)
  const [bad, reporter] = members as [typeof admin, typeof admin]
  await call(
    app,
    reporter.session,
    'POST',
    `/api/channels/${app.channelId}/members/${bad.user.id}/report`,
    {
      reason: 'child_safety',
    },
  )
  assert.equal((await post(app, bad.session, lounge, 'x')).statusCode, 403)

  // The admin finds nothing: the reporter's next child safety report waits for others.
  await call(app, admin.session, 'POST', `/api/admin/users/${bad.user.id}/dismiss-reports`)
  assert.equal((await post(app, bad.session, lounge, 'y')).statusCode, 201)
  await call(
    app,
    reporter.session,
    'POST',
    `/api/channels/${app.channelId}/members/${bad.user.id}/report`,
    {
      reason: 'child_safety',
    },
  )
  assert.equal((await post(app, bad.session, lounge, 'z')).statusCode, 201)
})

test('one underage report from an established account holds too', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 2)
  const [young, reporter] = members as [typeof admin, typeof admin]
  const res = await call(
    app,
    reporter.session,
    'POST',
    `/api/channels/${app.channelId}/members/${young.user.id}/report`,
    {
      reason: 'underage',
    },
  )
  assert.equal(res.statusCode, 201)
  assert.equal((await post(app, young.session, lounge, 'hi')).statusCode, 403)
})

test('reports from brand-new accounts do not put anyone on hold, nor do any put an admin on hold', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 1)
  const [target] = members as [typeof admin]
  const code = await invite(app, admin.session, app.channelId)
  const fresh = []
  for (let i = 0; i < 3; i++) fresh.push(await join(app, code, `New ${i}`))
  const report = (session: string, userId: string) =>
    call(app, session, 'POST', `/api/channels/${app.channelId}/members/${userId}/report`, {
      reason: 'child_safety',
    })
  for (const each of fresh) await report(each.session, target.user.id)
  assert.equal((await post(app, target.session, lounge, 'fine')).statusCode, 201)

  // Established reporters, but the target is a site admin.
  for (const each of fresh) age(app, each.user.id)
  for (const each of fresh) await report(each.session, admin.user.id)
  assert.equal((await post(app, admin.session, lounge, 'fine too')).statusCode, 201)
  assert.equal((await call(app, admin.session, 'GET', '/api/me')).json().account.onHold, false)
})

test('an admin holds by hand, and a ban keeps the email out', async (t) => {
  const app = await setup(t)
  const { admin, members, lounge } = await group(app, 1)
  const [bad] = members as [typeof admin]
  const hold = await call(app, admin.session, 'POST', `/api/admin/users/${bad.user.id}/hold`, {
    onHold: true,
  })
  assert.equal(hold.statusCode, 200)
  assert.equal(hold.json().user.onHold, true)
  assert.equal((await post(app, bad.session, lounge, 'x')).statusCode, 403)

  const email = (await call(app, admin.session, 'GET', '/api/admin/users'))
    .json()
    .users.find((u: { id: string }) => u.id === bad.user.id).email
  assert.equal(
    (await call(app, admin.session, 'POST', `/api/admin/users/${bad.user.id}/ban`)).statusCode,
    200,
  )
  assert.equal((await call(app, bad.session, 'GET', '/api/me')).statusCode, 401)

  const again = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up',
    payload: { nickname: 'Again', email: email.toUpperCase(), password: PASSWORD },
  })
  assert.equal(again.statusCode, 403)
  assert.equal(again.json().error.code, 'email_not_allowed')

  // Nor can an existing account switch to it.
  const changed = await call(app, admin.session, 'PUT', '/api/me/email', {
    email,
    currentPassword: PASSWORD,
  })
  assert.equal(changed.statusCode, 403)
})

test('new accounts send at most 10 messages a minute', async (t) => {
  const app = await setup(t)
  const admin = await join(app, app.ownerCode, 'Can')
  const fresh = await join(app, await invite(app, admin.session, app.channelId), 'New')
  const lounge = await loungeId(app, admin.session, app.channelId)
  for (let i = 0; i < 10; i++) {
    assert.equal((await post(app, fresh.session, lounge, `hi ${i}`)).statusCode, 201)
  }
  const slow = await post(app, fresh.session, lounge, 'one more')
  assert.equal(slow.statusCode, 429)
  assert.equal(slow.json().error.code, 'new_account_slow_down')

  age(app, fresh.user.id)
  assert.equal((await post(app, fresh.session, lounge, 'one more')).statusCode, 201)
})

test('NEW_ACCOUNT_HOURS=0 turns the new-account limits off', async (t) => {
  const app = await setup(t, { NEW_ACCOUNT_HOURS: 0 })
  const admin = await join(app, app.ownerCode, 'Can')
  const lounge = await loungeId(app, admin.session, app.channelId)
  for (let i = 0; i < 11; i++) {
    assert.equal((await post(app, admin.session, lounge, `hi ${i}`)).statusCode, 201)
  }
})
