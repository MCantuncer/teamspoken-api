import assert from 'node:assert/strict'
import { test } from 'node:test'
import { as, call, invite, join, newEmail, ownerAndMember, PASSWORD, setup } from './helpers.ts'

test('health is public', async (t) => {
  const app = await setup(t)
  const res = await app.inject({ method: 'GET', url: '/api/health' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true })
})

test('invite validation names the channel', async (t) => {
  const app = await setup(t)
  const ok = await app.inject({ method: 'GET', url: `/api/invites/${app.ownerCode}` })
  assert.equal(ok.statusCode, 200)
  const body = ok.json()
  assert.equal(body.valid, true)
  assert.deepEqual(Object.keys(body.channel).sort(), [
    'color',
    'iconUrl',
    'id',
    'initials',
    'kind',
    'name',
  ])
  assert.equal(body.channel.name, 'My channel')
  assert.equal(body.channel.initials, 'MC')

  const bad = await app.inject({ method: 'GET', url: '/api/invites/nope' })
  assert.deepEqual(bad.json(), { valid: false, channel: null })
})

test('first joiner becomes owner of the bootstrap channel, gets a secure cookie', async (t) => {
  const app = await setup(t)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code: app.ownerCode, nickname: '  Alice  ', email: newEmail(), password: PASSWORD },
  })
  assert.equal(res.statusCode, 201)
  const { user, channel } = res.json()
  assert.equal(user.nickname, 'Alice')
  assert.equal(user.role, undefined, 'roles are per channel')
  assert.match(user.color, /^#[0-9a-f]{6}$/)
  assert.equal(channel.id, app.channelId)
  assert.equal(channel.name, 'My channel')
  assert.equal(channel.role, 'owner')

  const cookie = res.cookies.find((c) => c.name === 'ts_session')
  assert.ok(cookie)
  assert.equal(cookie.httpOnly, true)
  assert.equal(cookie.secure, true)
  assert.equal(cookie.sameSite, 'Lax')
  assert.ok(cookie.value.length >= 43, 'token is 256-bit')

  // Only the hash is stored.
  const stored = app.db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[]
  assert.equal(stored.length, 1)
  assert.notEqual(stored[0]?.token_hash, cookie.value)
})

test('owner invite is single use', async (t) => {
  const app = await setup(t)
  await join(app, app.ownerCode, 'Alice')
  const again = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code: app.ownerCode, nickname: 'Bob', email: newEmail(), password: PASSWORD },
  })
  assert.equal(again.statusCode, 400)
  assert.equal(again.json().error.code, 'invalid_invite')
  const check = await app.inject({ method: 'GET', url: `/api/invites/${app.ownerCode}` })
  assert.equal(check.json().valid, false)
})

test('join rejects an unknown invite', async (t) => {
  const app = await setup(t)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code: 'does-not-exist', nickname: 'Alice', email: newEmail(), password: PASSWORD },
  })
  assert.equal(res.statusCode, 400)
  assert.deepEqual(Object.keys(res.json().error).sort(), ['code', 'message'])
  assert.equal(res.json().error.code, 'invalid_invite')
})

test('two people can share a nickname; a taken email does not use the invite', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const res = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/invites`, {
    maxUses: 1,
  })
  const { code } = res.json()
  const memberEmail = app.db
    .prepare('SELECT email FROM users WHERE id = ?')
    .pluck()
    .get(member.user.id) as string
  const dup = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname: 'Carol', email: memberEmail.toUpperCase(), password: PASSWORD },
  })
  assert.equal(dup.statusCode, 409)
  assert.equal(dup.json().error.code, 'email_taken')
  // The failed attempt did not consume the single use, and "Member" is free to take again.
  const twin = await join(app, code, 'Member')
  assert.equal(twin.res.statusCode, 201)
  assert.equal(twin.channel.role, 'member')
  assert.notEqual(twin.user.id, member.user.id)

  // Renaming to someone else's nickname is fine too.
  const renamed = await call(app, owner.session, 'PATCH', '/api/me', { nickname: 'member' })
  assert.equal(renamed.statusCode, 200)
  assert.equal(renamed.json().user.nickname, 'member')
})

test('join validates nickname length', async (t) => {
  const app = await setup(t)
  for (const nickname of ['a', ' b ', 'x'.repeat(33)]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/join',
      payload: { code: app.ownerCode, nickname, email: newEmail(), password: PASSWORD },
    })
    assert.equal(res.statusCode, 400, nickname)
    assert.equal(res.json().error.code, 'validation_error')
  }
})

test('invite with maxUses is used up after that many joins', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const created = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/invites`, {
    maxUses: 2,
    expiresInHours: 1,
  })
  assert.equal(created.statusCode, 201)
  const { code, url } = created.json()
  assert.equal(url, `http://localhost:5173/invite/${code}`)
  await join(app, code, 'One')
  await join(app, code, 'Two')
  const third = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname: 'Three', email: newEmail(), password: PASSWORD },
  })
  assert.equal(third.json().error.code, 'invalid_invite')
})

test('invite options are validated', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  for (const payload of [{ maxUses: 0 }, { maxUses: 101 }, { expiresInHours: 721 }]) {
    const res = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/invites`, {
      ...payload,
    })
    assert.equal(res.statusCode, 400, JSON.stringify(payload))
  }
})

test('expired and revoked invites are invalid', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const expired = await invite(app, owner.session, app.channelId)
  const revoked = await invite(app, owner.session, app.channelId)
  app.db.prepare('UPDATE invites SET expires_at = ? WHERE code = ?').run(Date.now() - 1, expired)
  const revoke = await call(
    app,
    owner.session,
    'DELETE',
    `/api/channels/${app.channelId}/invites/${revoked}`,
  )
  assert.equal(revoke.statusCode, 200)
  for (const code of [expired, revoked]) {
    const check = await app.inject({ method: 'GET', url: `/api/invites/${code}` })
    assert.equal(check.json().valid, false)
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/join',
      payload: { code, nickname: 'Late', email: newEmail(), password: PASSWORD },
    })
    assert.equal(res.json().error.code, 'invalid_invite')
  }
})

test('protected routes require a session', async (t) => {
  const app = await setup(t)
  const routes = [
    ['GET', '/api/me'],
    ['PATCH', '/api/me'],
    ['PUT', '/api/me/channels/order'],
    ['GET', '/api/channels'],
    ['POST', '/api/channels'],
    ['PATCH', '/api/channels/x'],
    ['DELETE', '/api/channels/x'],
    ['GET', '/api/channels/x/members'],
    ['PATCH', '/api/channels/x/members/y'],
    ['DELETE', '/api/channels/x/members/y'],
    ['GET', '/api/channels/x/invites'],
    ['POST', '/api/channels/x/invites'],
    ['DELETE', '/api/channels/x/invites/y'],
    ['POST', '/api/invites/x/accept'],
    ['GET', '/api/channels/x/rooms'],
    ['POST', '/api/channels/x/rooms'],
    ['PATCH', '/api/rooms/x'],
    ['DELETE', '/api/rooms/x'],
    ['GET', '/api/rooms/x/messages'],
    ['POST', '/api/rooms/x/messages'],
    ['POST', '/api/rooms/x/voice-token'],
    ['POST', '/api/auth/logout'],
  ] as const
  for (const [method, url] of routes) {
    const res = await app.inject({ method, url, payload: {} })
    assert.equal(res.statusCode, 401, `${method} ${url}`)
    assert.equal(res.json().error.code, 'unauthorized')
    const bogus = await app.inject({ method, url, payload: {}, ...as('bogus') })
    assert.equal(bogus.statusCode, 401, `${method} ${url} with bogus cookie`)
  }
})

test('the old flat routes are gone', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  for (const [method, url] of [
    ['GET', '/api/rooms'],
    ['POST', '/api/rooms'],
    ['POST', '/api/invites'],
    ['GET', '/api/users'],
  ] as const) {
    const res = await call(app, owner.session, method, url, method === 'GET' ? undefined : {})
    assert.equal(res.statusCode, 404, `${method} ${url}`)
    assert.equal(res.json().error.code, 'not_found')
  }
})

test('writes must be application/json (CSRF)', async (t) => {
  const app = await setup(t)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    headers: { 'content-type': 'text/plain' },
    payload: JSON.stringify({
      code: app.ownerCode,
      nickname: 'Alice',
      email: newEmail(),
      password: PASSWORD,
    }),
  })
  assert.equal(res.statusCode, 415)
  assert.equal(res.json().error.code, 'unsupported_media_type')

  const owner = await join(app, app.ownerCode, 'Alice')
  const order = await app.inject({
    method: 'PUT',
    url: '/api/me/channels/order',
    headers: { 'content-type': 'text/plain' },
    payload: JSON.stringify({ channelIds: [app.channelId] }),
    ...as(owner.session),
  })
  assert.equal(order.statusCode, 415)
})

test('me and patch me', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)

  const me = await app.inject({ method: 'GET', url: '/api/me', ...as(owner.session) })
  assert.equal(me.statusCode, 200)
  assert.deepEqual(me.json().user, owner.user)

  const patched = await app.inject({
    method: 'PATCH',
    url: '/api/me',
    ...as(owner.session),
    payload: { nickname: 'Boss', color: '#ABCDEF' },
  })
  assert.equal(patched.statusCode, 200)
  assert.equal(patched.json().user.nickname, 'Boss')
  assert.equal(patched.json().user.color, '#abcdef')

  // Someone else's nickname is fine: nicknames are not unique.
  const shared = await app.inject({
    method: 'PATCH',
    url: '/api/me',
    ...as(owner.session),
    payload: { nickname: 'MEMBER' },
  })
  assert.equal(shared.statusCode, 200)

  const badColor = await app.inject({
    method: 'PATCH',
    url: '/api/me',
    ...as(owner.session),
    payload: { color: 'red' },
  })
  assert.equal(badColor.statusCode, 400)

  const empty = await call(app, owner.session, 'PATCH', '/api/me', {})
  assert.equal(empty.statusCode, 400)
})

test('logout ends the session', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const res = await call(app, owner.session, 'POST', '/api/auth/logout')
  assert.equal(res.statusCode, 200)
  const cleared = res.cookies.find((c) => c.name === 'ts_session')
  assert.equal(cleared?.value, '')
  const me = await app.inject({ method: 'GET', url: '/api/me', ...as(owner.session) })
  assert.equal(me.statusCode, 401)
})
