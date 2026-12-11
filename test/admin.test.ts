import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, createChannel, invite, join, setup } from './helpers.ts'

test('the first account is the site admin; only admins see the Admin page', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Can')
  const friend = await join(app, await invite(app, owner.session, app.channelId), 'Friend')

  assert.equal((await call(app, owner.session, 'GET', '/api/me')).json().account.siteAdmin, true)
  assert.equal((await call(app, friend.session, 'GET', '/api/me')).json().account.siteAdmin, false)
  assert.equal((await call(app, friend.session, 'GET', '/api/admin/users')).statusCode, 404)
  assert.equal((await call(app, null, 'GET', '/api/admin/users')).statusCode, 401)

  const res = await call(app, owner.session, 'GET', '/api/admin/users')
  assert.equal(res.statusCode, 200)
  const users = res.json().users
  assert.deepEqual(
    users.map((user: { nickname: string; siteAdmin: boolean; channels: number }) => [
      user.nickname,
      user.siteAdmin,
      user.channels,
    ]),
    [
      ['Can', true, 1],
      ['Friend', false, 1],
    ],
  )
  assert.equal(typeof users[1].email, 'string')
  assert.equal(users[1].emailVerified, false)
})

test('admins make admins; the last admin stays', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Can')
  const friend = await join(app, await invite(app, owner.session, app.channelId), 'Friend')
  const setAdmin = (session: string, userId: string, siteAdmin: boolean) =>
    call(app, session, 'PATCH', `/api/admin/users/${userId}`, { siteAdmin })

  const last = await setAdmin(owner.session, owner.user.id, false)
  assert.equal(last.statusCode, 409)
  assert.equal(last.json().error.code, 'last_admin')

  const made = await setAdmin(owner.session, friend.user.id, true)
  assert.equal(made.statusCode, 200)
  assert.equal(made.json().user.siteAdmin, true)
  assert.equal((await call(app, friend.session, 'GET', '/api/admin/users')).statusCode, 200)

  // With two, either may step down.
  assert.equal((await setAdmin(friend.session, owner.user.id, false)).statusCode, 200)
  assert.equal((await setAdmin(friend.session, friend.user.id, false)).statusCode, 409)
})

test('an admin makes a sign-in link for someone locked out', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Can')
  const friend = await join(app, await invite(app, owner.session, app.channelId), 'Friend')
  const res = await call(
    app,
    owner.session,
    'POST',
    `/api/admin/users/${friend.user.id}/sign-in-link`,
  )
  assert.equal(res.statusCode, 200)
  const token = res.json().url.split('/sign-in/')[1]
  const signIn = await call(app, null, 'POST', '/api/auth/sign-in', { token })
  assert.equal(signIn.json().user.id, friend.user.id)
})

test('removing an account hands its channels over, or deletes empty ones', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Can')
  const code = await invite(app, owner.session, app.channelId)
  const leaver = await join(app, code, 'Leaver')
  const heir = await join(app, code, 'Heir')
  const shared = await createChannel(app, leaver.session, 'Shared')
  const sharedCode = await invite(app, leaver.session, shared.id)
  await call(app, owner.session, 'POST', `/api/invites/${sharedCode}/accept`)
  await call(app, heir.session, 'POST', `/api/invites/${sharedCode}/accept`)
  await call(app, leaver.session, 'PATCH', `/api/channels/${shared.id}/members/${heir.user.id}`, {
    role: 'manager',
  })
  const alone = await createChannel(app, leaver.session, 'Alone')

  assert.equal(
    (await call(app, owner.session, 'DELETE', `/api/admin/users/${owner.user.id}`)).statusCode,
    400,
  )
  const res = await call(app, owner.session, 'DELETE', `/api/admin/users/${leaver.user.id}`)
  assert.equal(res.statusCode, 200, res.body)

  assert.equal((await call(app, leaver.session, 'GET', '/api/me')).statusCode, 401)
  const members = (
    await call(app, owner.session, 'GET', `/api/channels/${shared.id}/members`)
  ).json().members as { nickname: string; role: string }[]
  // The manager outranks the member who has been there longer.
  assert.deepEqual(members.map((member) => [member.nickname, member.role]).sort(), [
    ['Can', 'member'],
    ['Heir', 'owner'],
  ])
  const gone = app.db.prepare('SELECT count(*) FROM channels WHERE id = ?').pluck().get(alone.id)
  assert.equal(gone, 0)
})
