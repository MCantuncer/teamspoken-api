import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  call,
  confirmEmail,
  join,
  newEmail,
  PASSWORD,
  sessionCookie,
  setup,
  type TestApp,
} from './helpers.ts'

let addresses = 0
/** Each sign-up from its own address unless one is given, so the per-address limit stays out of the way. */
const signUp = (
  app: TestApp,
  body: { nickname: string; email?: string; password?: string },
  remoteAddress = `10.0.0.${++addresses}`,
) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/sign-up',
    remoteAddress,
    payload: { email: newEmail(), password: PASSWORD, ...body },
  })

test('anyone can sign up without an invite and starts in no channel', async (t) => {
  const app = await setup(t)
  const res = await signUp(app, { nickname: '  Dana  ', email: 'dana@example.com' })
  assert.equal(res.statusCode, 201)
  const { user } = res.json()
  assert.equal(user.nickname, 'Dana')
  const session = sessionCookie(res)

  const channels = await call(app, session, 'GET', '/api/channels')
  assert.deepEqual(channels.json().channels, [])
  const me = await call(app, session, 'GET', '/api/me')
  assert.equal(me.json().account.email, 'dana@example.com')
  assert.equal(me.json().account.emailVerified, false)

  // A confirmation link went out, and the password logs in.
  assert.equal(app.outbox.at(-1)?.to, 'dana@example.com')
  assert.equal(app.outbox.at(-1)?.subject, 'Confirm your email for Speik')
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'DANA@example.com', password: PASSWORD },
  })
  assert.equal(login.statusCode, 200)
})

test('signing up does not use the owner invite or take the bootstrap channel', async (t) => {
  const app = await setup(t)
  const stranger = sessionCookie(await signUp(app, { nickname: 'Stranger' }))
  assert.deepEqual((await call(app, stranger, 'GET', '/api/channels')).json().channels, [])
  const owner = await join(app, app.ownerCode, 'Owner')
  assert.equal(owner.channel.role, 'owner')
})

test('a signed-up account joins channels with invites, and creates one once its email is confirmed', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const session = sessionCookie(await signUp(app, { nickname: 'Dana' }))

  const early = await call(app, session, 'POST', '/api/channels', { name: 'Mine' })
  assert.equal(early.statusCode, 403)
  assert.equal(early.json().error.code, 'email_unconfirmed')

  const code = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/invites`, { maxUses: 1 })
  ).json().code
  const accepted = await call(app, session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(accepted.statusCode, 201)

  confirmEmail(app, session)
  const created = await call(app, session, 'POST', '/api/channels', { name: 'Mine' })
  assert.equal(created.statusCode, 201)
})

test('sign-up checks the fields and refuses a taken email; nicknames can be shared', async (t) => {
  const app = await setup(t)
  await signUp(app, { nickname: 'Dana', email: 'dana@example.com' })

  const twin = await signUp(app, { nickname: 'Dana' })
  assert.equal(twin.statusCode, 201)
  assert.equal(twin.json().user.nickname, 'Dana')
  const email = await signUp(app, { nickname: 'Other', email: 'Dana@Example.com' })
  assert.equal(email.statusCode, 409)
  assert.equal(email.json().error.code, 'email_taken')

  for (const body of [
    { nickname: 'D' },
    { nickname: 'Ok', email: 'not-an-email' },
    { nickname: 'Ok', password: 'short' },
  ]) {
    const res = await signUp(app, body)
    assert.equal(res.statusCode, 400, JSON.stringify(body))
  }
  const users = app.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM users').get()
  assert.equal(users?.n, 2)
})

test('sign-up allows 5 an hour from one address', async (t) => {
  const app = await setup(t)
  for (let i = 0; i < 5; i++) {
    assert.equal((await signUp(app, { nickname: `Friend${i}` }, '10.9.9.9')).statusCode, 201)
  }
  const sixth = await signUp(app, { nickname: 'Friend5' }, '10.9.9.9')
  assert.equal(sixth.statusCode, 429)
  assert.equal(sixth.json().error.code, 'rate_limited')
  assert.equal((await signUp(app, { nickname: 'Elsewhere' })).statusCode, 201)
})

test('the server takes at most SIGN_UPS_PER_DAY new accounts a day; 0 closes sign-up', async (t) => {
  const app = await setup(t, { SIGN_UPS_PER_DAY: 2 })
  assert.equal((await signUp(app, { nickname: 'One' })).statusCode, 201)
  assert.equal((await signUp(app, { nickname: 'Two' })).statusCode, 201)
  const full = await signUp(app, { nickname: 'Three' })
  assert.equal(full.statusCode, 429)
  assert.equal(full.json().error.code, 'sign_ups_full')
  // Invites still work past the cap.
  assert.equal((await join(app, app.ownerCode, 'Owner')).res.statusCode, 201)

  // A day later there is room again.
  app.db.prepare('UPDATE users SET created_at = created_at - ?').run(25 * 60 * 60 * 1000)
  assert.equal((await signUp(app, { nickname: 'Three' })).statusCode, 201)

  const closed = await setup(t, { SIGN_UPS_PER_DAY: 0 })
  const res = await signUp(closed, { nickname: 'Anyone' })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().error.code, 'sign_up_closed')
  assert.equal((await join(closed, closed.ownerCode, 'Owner')).res.statusCode, 201)
})
