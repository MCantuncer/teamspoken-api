import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LOGIN_FAILURES_BEFORE_LOCK } from '../src/db/users.ts'
import {
  call,
  invite,
  join,
  newEmail,
  PASSWORD,
  sessionCookie,
  setup,
  type TestApp,
} from './helpers.ts'

const login = (app: TestApp, email: string, password: string) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })

const post = (app: TestApp, url: string, payload: object) =>
  app.inject({ method: 'POST', url, payload })

/** The link in the newest email, and its token. */
function lastLink(app: TestApp) {
  const email = app.outbox.at(-1)
  assert.ok(email, 'an email was sent')
  const url = email.text.match(/https?:\/\/\S+/)?.[0]
  assert.ok(url, 'the email has a link')
  assert.ok(email.html.includes(url), 'the HTML has the same link')
  return { email, url, token: decodeURIComponent(url.split('/').at(-1) ?? '') }
}

const WRONG = { error: { code: 'invalid_credentials', message: 'Wrong email or password' } }
const INVALID_LINK = {
  error: { code: 'invalid_link', message: 'This link is invalid, expired or already used' },
}

test('joining needs a valid email and a password of 8 to 128 characters', async (t) => {
  const app = await setup(t)
  for (const [email, password] of [
    ['alice@example.com', undefined],
    ['alice@example.com', 'short12'],
    ['alice@example.com', 'x'.repeat(129)],
    [undefined, PASSWORD],
    ['not an email', PASSWORD],
  ]) {
    const res = await post(app, '/api/auth/join', {
      code: app.ownerCode,
      nickname: 'Alice',
      email,
      password,
    })
    assert.equal(res.statusCode, 400, `${email} ${password}`)
    assert.equal(res.json().error.code, 'validation_error')
  }
  const row = app.db.prepare('SELECT uses FROM invites WHERE code = ?').get(app.ownerCode)
  assert.deepEqual({ ...(row as object) }, { uses: 0 }, 'a refused join uses nothing up')
})

test('one email, one account, whatever its case', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const code = await invite(app, owner.session, app.channelId)
  const res = await post(app, '/api/auth/join', {
    code,
    nickname: 'Other',
    email: ' ALICE@Example.com ',
    password: PASSWORD,
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().error.code, 'email_taken')
})

test('only a salted scrypt hash of the password is stored', async (t) => {
  const app = await setup(t)
  await join(app, app.ownerCode, 'Alice')
  const row = app.db.prepare('SELECT password_hash FROM users').get() as { password_hash: string }
  assert.match(row.password_hash, /^scrypt\$32768\$8\$1\$[\w-]{22}\$[\w-]{43}$/)
  assert.ok(!row.password_hash.includes(PASSWORD))
})

test('email and password log in from a new device; the nickname plays no part', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'Alice@Example.com')
  await call(app, alice.session, 'PATCH', '/api/me', { nickname: 'Alicia' })

  const res = await login(app, '  alice@example.COM ', PASSWORD)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().user.id, alice.user.id)
  const session = sessionCookie(res)
  assert.notEqual(session, alice.session)
  const me = await call(app, session, 'GET', '/api/me')
  assert.deepEqual(me.json(), {
    user: { ...alice.user, nickname: 'Alicia' },
    account: {
      email: 'Alice@Example.com',
      emailVerified: false,
      hasPassword: true,
      siteAdmin: true,
      onHold: false,
    },
    workProfile: null,
    workEmailPending: null,
  })
})

test('a wrong password, an unknown email and a passwordless account get one answer', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  await join(app, await invite(app, alice.session, app.channelId), 'Bob', 'bob@example.com')
  app.db.prepare("UPDATE users SET password_hash = NULL WHERE nickname = 'Alice'").run()

  for (const [email, password] of [
    ['bob@example.com', 'not the password'],
    ['nobody@example.com', PASSWORD],
    ['alice@example.com', PASSWORD],
  ] as const) {
    const res = await login(app, email, password)
    assert.equal(res.statusCode, 400, email)
    assert.deepEqual(res.json(), WRONG)
    assert.equal(res.cookies.length, 0)
  }
})

test('ten wrong passwords in a row lock the account for 15 minutes', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const state = () => ({
    ...(app.db.prepare('SELECT failed_logins, locked_until FROM users').get() as {
      failed_logins: number
      locked_until: number | null
    }),
  })
  // The per-address limit is 10 too, so start at nine failures and make the tenth.
  app.db
    .prepare('UPDATE users SET failed_logins = ? WHERE id = ?')
    .run(LOGIN_FAILURES_BEFORE_LOCK - 1, alice.user.id)
  assert.deepEqual((await login(app, 'alice@example.com', 'wrong password')).json(), WRONG)
  assert.ok((state().locked_until ?? 0) > Date.now() + 14 * 60 * 1000)

  const locked = await login(app, 'alice@example.com', PASSWORD)
  assert.equal(locked.statusCode, 429)
  assert.equal(locked.json().error.code, 'account_locked')
  assert.equal(locked.cookies.length, 0, 'even the right password waits')

  app.db.prepare('UPDATE users SET locked_until = ?').run(Date.now() - 1)
  assert.equal((await login(app, 'alice@example.com', PASSWORD)).statusCode, 200)
  assert.deepEqual(state(), { failed_logins: 0, locked_until: null })
})

test('a right password clears the count of wrong ones', async (t) => {
  const app = await setup(t)
  await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  await login(app, 'alice@example.com', 'wrong password')
  await login(app, 'alice@example.com', 'wrong password')
  assert.equal((await login(app, 'alice@example.com', PASSWORD)).statusCode, 200)
  const row = app.db.prepare('SELECT failed_logins FROM users').get() as { failed_logins: number }
  assert.equal(row.failed_logins, 0)
})

test('login is rate limited per address', async (t) => {
  const app = await setup(t)
  for (let i = 0; i < 10; i++) await login(app, `nobody${i}@example.com`, PASSWORD)
  const res = await login(app, 'nobody@example.com', PASSWORD)
  assert.equal(res.statusCode, 429)
  assert.equal(res.json().error.code, 'rate_limited')
})

test('joining mails a link that confirms the email, once, without a session', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const { email, url, token } = lastLink(app)
  assert.equal(email.to, 'alice@example.com')
  assert.equal(email.subject, 'Confirm your email for Speik')
  assert.ok(url.startsWith('http://localhost:5173/verify-email/'))
  assert.match(email.text, /^Hi Alice,/)

  const res = await post(app, '/api/auth/verify-email', { token })
  assert.equal(res.statusCode, 200)
  const me = await call(app, alice.session, 'GET', '/api/me')
  assert.equal(me.json().account.emailVerified, true)
  assert.deepEqual((await post(app, '/api/auth/verify-email', { token })).json(), INVALID_LINK)
})

test('a confirmation link for an address the account has left confirms nothing', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const old = lastLink(app).token
  const change = await call(app, alice.session, 'PUT', '/api/me/email', {
    email: 'alice@new.example',
    currentPassword: PASSWORD,
  })
  assert.equal(change.statusCode, 200)
  assert.deepEqual(change.json().account, {
    email: 'alice@new.example',
    emailVerified: false,
    hasPassword: true,
    siteAdmin: true,
    onHold: false,
  })
  assert.deepEqual((await post(app, '/api/auth/verify-email', { token: old })).json(), INVALID_LINK)
  const fresh = lastLink(app)
  assert.equal(fresh.email.to, 'alice@new.example')
  assert.equal((await post(app, '/api/auth/verify-email', { token: fresh.token })).statusCode, 200)
})

test('changing the email needs the password and a free address', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  await join(app, await invite(app, alice.session, app.channelId), 'Bob', 'bob@example.com')
  for (const currentPassword of [undefined, 'not the password']) {
    const res = await call(app, alice.session, 'PUT', '/api/me/email', {
      email: 'alice@new.example',
      currentPassword,
    })
    assert.equal(res.json().error.code, 'wrong_password')
  }
  const taken = await call(app, alice.session, 'PUT', '/api/me/email', {
    email: 'BOB@example.com',
    currentPassword: PASSWORD,
  })
  assert.equal(taken.statusCode, 409)
  assert.equal(taken.json().error.code, 'email_taken')
})

test('"Send again" mails the confirmation at most once a minute', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice')
  const sent = app.outbox.length
  const again = await call(app, alice.session, 'POST', '/api/me/email/verify')
  assert.deepEqual(again.json(), { sent: false })
  assert.equal(app.outbox.length, sent)
  app.db.prepare('UPDATE email_verifications SET created_at = created_at - 61000').run()
  assert.deepEqual((await call(app, alice.session, 'POST', '/api/me/email/verify')).json(), {
    sent: true,
  })
  assert.equal(app.outbox.length, sent + 1)
})

test('"Forgot password" mails a reset link and answers the same for unknown emails', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const other = sessionCookie(await login(app, 'alice@example.com', PASSWORD))
  const before = app.outbox.length

  const unknown = await post(app, '/api/auth/forgot-password', { email: 'nobody@example.com' })
  assert.deepEqual(unknown.json(), { ok: true })
  assert.equal(app.outbox.length, before)

  const known = await post(app, '/api/auth/forgot-password', { email: 'ALICE@example.com' })
  assert.deepEqual(known.json(), { ok: true })
  const { email, url, token } = lastLink(app)
  assert.equal(email.to, 'alice@example.com')
  assert.equal(email.subject, 'Reset your Speik password')
  assert.ok(url.startsWith('http://localhost:5173/reset-password/'))

  await post(app, '/api/auth/forgot-password', { email: 'alice@example.com' })
  assert.equal(app.outbox.length, before + 1, 'one email a minute at most')

  const short = await post(app, '/api/auth/reset-password', { token, password: 'short' })
  assert.equal(short.json().error.code, 'validation_error')

  const res = await post(app, '/api/auth/reset-password', { token, password: 'a new password' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().user.id, alice.user.id)
  const session = sessionCookie(res)
  assert.equal(
    (await call(app, alice.session, 'GET', '/api/me')).statusCode,
    401,
    'old sessions end',
  )
  assert.equal((await call(app, other, 'GET', '/api/me')).statusCode, 401)
  const me = await call(app, session, 'GET', '/api/me')
  assert.equal(me.json().account.emailVerified, true, 'the link came through the email')

  assert.deepEqual(await (await login(app, 'alice@example.com', PASSWORD)).json(), WRONG)
  assert.equal((await login(app, 'alice@example.com', 'a new password')).statusCode, 200)
  const again = await post(app, '/api/auth/reset-password', { token, password: 'another one' })
  assert.deepEqual(again.json(), INVALID_LINK)
})

test('a reset link stops working after 30 minutes', async (t) => {
  const app = await setup(t)
  await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  await post(app, '/api/auth/forgot-password', { email: 'alice@example.com' })
  const { token } = lastLink(app)
  app.db.prepare('UPDATE password_resets SET expires_at = ?').run(Date.now() - 1)
  const res = await post(app, '/api/auth/reset-password', { token, password: 'a new password' })
  assert.deepEqual(res.json(), INVALID_LINK)
})

test('an account made before emails adds an email and a password without a current one', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice')
  app.db.prepare('UPDATE users SET email = NULL, email_key = NULL, password_hash = NULL').run()
  assert.deepEqual((await call(app, alice.session, 'GET', '/api/me')).json().account, {
    email: null,
    emailVerified: false,
    hasPassword: false,
    siteAdmin: true,
    onHold: false,
  })
  const noEmail = await call(app, alice.session, 'POST', '/api/me/email/verify')
  assert.equal(noEmail.json().error.code, 'no_email')

  const email = newEmail()
  assert.equal((await call(app, alice.session, 'PUT', '/api/me/email', { email })).statusCode, 200)
  assert.equal(lastLink(app).email.to, email)
  const set = await call(app, alice.session, 'PUT', '/api/me/password', {
    newPassword: 'a new password',
  })
  assert.deepEqual(set.json(), { ok: true })
  assert.equal((await login(app, email, 'a new password')).statusCode, 200)
})

test('changing a password needs the current one and signs out every other device', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice', 'alice@example.com')
  const other = sessionCookie(await login(app, 'alice@example.com', PASSWORD))

  for (const currentPassword of [undefined, 'not the password']) {
    const res = await call(app, alice.session, 'PUT', '/api/me/password', {
      currentPassword,
      newPassword: 'a new password',
    })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'wrong_password')
  }
  assert.equal((await call(app, other, 'GET', '/api/me')).statusCode, 200, 'nothing changed yet')

  const res = await call(app, alice.session, 'PUT', '/api/me/password', {
    currentPassword: PASSWORD,
    newPassword: 'a new password',
  })
  assert.equal(res.statusCode, 200)
  assert.equal((await call(app, alice.session, 'GET', '/api/me')).statusCode, 200, 'this one stays')
  assert.equal((await call(app, other, 'GET', '/api/me')).statusCode, 401, 'the other is out')
  assert.deepEqual((await login(app, 'alice@example.com', PASSWORD)).json(), WRONG)
  assert.equal((await login(app, 'alice@example.com', 'a new password')).statusCode, 200)
})
