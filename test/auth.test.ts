import assert from 'node:assert/strict'
import { test } from 'node:test'
import { as, join, ownerAndMember, setup } from './helpers.ts'

test('health is public', async (t) => {
  const app = await setup(t)
  const res = await app.inject({ method: 'GET', url: '/api/health' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true })
})

test('invite validation', async (t) => {
  const app = await setup(t)
  const ok = await app.inject({ method: 'GET', url: `/api/invites/${app.ownerCode}` })
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(ok.json(), { valid: true, groupName: 'Test Group' })

  const bad = await app.inject({ method: 'GET', url: '/api/invites/nope' })
  assert.deepEqual(bad.json(), { valid: false, groupName: 'Test Group' })
})

test('first joiner becomes owner, gets a secure session cookie', async (t) => {
  const app = await setup(t)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code: app.ownerCode, nickname: '  Alice  ' },
  })
  assert.equal(res.statusCode, 201)
  const { user } = res.json()
  assert.equal(user.nickname, 'Alice')
  assert.equal(user.role, 'owner')
  assert.match(user.color, /^#[0-9a-f]{6}$/)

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
    payload: { code: app.ownerCode, nickname: 'Bob' },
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
    payload: { code: 'does-not-exist', nickname: 'Alice' },
  })
  assert.equal(res.statusCode, 400)
  assert.deepEqual(Object.keys(res.json().error).sort(), ['code', 'message'])
  assert.equal(res.json().error.code, 'invalid_invite')
})

test('join rejects a duplicate nickname case-insensitively, without using the invite', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const invite = await app.inject({
    method: 'POST',
    url: '/api/invites',
    ...as(member.session),
    payload: { maxUses: 1 },
  })
  const { code } = invite.json()
  const dup = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname: 'mEmBeR' },
  })
  assert.equal(dup.statusCode, 409)
  assert.equal(dup.json().error.code, 'nickname_taken')
  // The failed attempt did not consume the single use.
  const ok = await join(app, code, 'Carol')
  assert.equal(ok.res.statusCode, 201)
  assert.equal(ok.user.role, 'member')
})

test('join validates nickname length', async (t) => {
  const app = await setup(t)
  for (const nickname of ['a', ' b ', 'x'.repeat(33)]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/join',
      payload: { code: app.ownerCode, nickname },
    })
    assert.equal(res.statusCode, 400, nickname)
    assert.equal(res.json().error.code, 'validation_error')
  }
})

test('invite with maxUses is used up after that many joins', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const invite = await app.inject({
    method: 'POST',
    url: '/api/invites',
    ...as(owner.session),
    payload: { maxUses: 2, expiresInHours: 1 },
  })
  assert.equal(invite.statusCode, 201)
  const { code, url } = invite.json()
  assert.equal(url, `http://localhost:5173/invite/${code}`)
  await join(app, code, 'One')
  await join(app, code, 'Two')
  const third = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname: 'Three' },
  })
  assert.equal(third.json().error.code, 'invalid_invite')
})

test('expired and revoked invites are invalid', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const create = () =>
    app.inject({ method: 'POST', url: '/api/invites', ...as(owner.session), payload: {} })
  const expired = (await create()).json().code
  const revoked = (await create()).json().code
  app.db.prepare('UPDATE invites SET expires_at = ? WHERE code = ?').run(Date.now() - 1, expired)
  app.db.prepare('UPDATE invites SET revoked = 1 WHERE code = ?').run(revoked)
  for (const code of [expired, revoked]) {
    const check = await app.inject({ method: 'GET', url: `/api/invites/${code}` })
    assert.equal(check.json().valid, false)
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/join',
      payload: { code, nickname: 'Late' },
    })
    assert.equal(res.json().error.code, 'invalid_invite')
  }
})

test('protected routes require a session', async (t) => {
  const app = await setup(t)
  const routes = [
    ['GET', '/api/me'],
    ['PATCH', '/api/me'],
    ['GET', '/api/users'],
    ['POST', '/api/invites'],
    ['GET', '/api/rooms'],
    ['POST', '/api/rooms'],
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

test('writes must be application/json (CSRF)', async (t) => {
  const app = await setup(t)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    headers: { 'content-type': 'text/plain' },
    payload: JSON.stringify({ code: app.ownerCode, nickname: 'Alice' }),
  })
  assert.equal(res.statusCode, 415)
  assert.equal(res.json().error.code, 'unsupported_media_type')
})

test('me, patch me and users', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)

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

  const taken = await app.inject({
    method: 'PATCH',
    url: '/api/me',
    ...as(owner.session),
    payload: { nickname: 'MEMBER' },
  })
  assert.equal(taken.statusCode, 409)

  const badColor = await app.inject({
    method: 'PATCH',
    url: '/api/me',
    ...as(owner.session),
    payload: { color: 'red' },
  })
  assert.equal(badColor.statusCode, 400)

  const users = await app.inject({ method: 'GET', url: '/api/users', ...as(member.session) })
  assert.deepEqual(
    users.json().users.map((u: { nickname: string; online: boolean }) => [u.nickname, u.online]),
    [
      ['Boss', false],
      ['Member', false],
    ],
  )
})

test('logout ends the session', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { 'content-type': 'application/json' },
    ...as(owner.session),
  })
  assert.equal(res.statusCode, 200)
  const cleared = res.cookies.find((c) => c.name === 'ts_session')
  assert.equal(cleared?.value, '')
  const me = await app.inject({ method: 'GET', url: '/api/me', ...as(owner.session) })
  assert.equal(me.statusCode, 401)
})
