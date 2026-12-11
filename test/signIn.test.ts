import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { test } from 'node:test'
import { buildApp } from '../src/app.ts'
import { hashToken } from '../src/auth/session.ts'
import { openDatabase } from '../src/db/database.ts'
import { createSignInLink } from '../src/db/signInLinks.ts'
import { call, invite, join, sessionCookie, setup, testConfig } from './helpers.ts'

const signIn = (app: Awaited<ReturnType<typeof setup>>, token: unknown) =>
  app.inject({ method: 'POST', url: '/api/auth/sign-in', payload: { token } })

const INVALID = {
  error: { code: 'invalid_link', message: 'This sign-in link is invalid, expired or already used' },
}

test('a sign-in link opens a new session for its user, once', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice')
  const token = createSignInLink(app.db, alice.user.id)

  const res = await signIn(app, token)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().user.id, alice.user.id)
  const cookie = res.cookies.find((c) => c.name === 'ts_session')
  assert.ok(cookie)
  assert.equal(cookie.httpOnly, true)
  assert.equal(cookie.secure, true)
  assert.equal(cookie.sameSite, 'Lax')

  const session = sessionCookie(res)
  assert.notEqual(session, alice.session, 'a session of its own')
  const me = await call(app, session, 'GET', '/api/me')
  assert.equal(me.json().user.nickname, 'Alice')
  const channels = await call(app, session, 'GET', '/api/channels')
  assert.equal(channels.json().channels[0].role, 'owner', 'the same account, still the owner')

  const again = await signIn(app, token)
  assert.equal(again.statusCode, 400)
  assert.deepEqual(again.json(), INVALID)
  assert.equal(again.cookies.length, 0)
})

test('only the hash of a sign-in link is stored', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice')
  const token = createSignInLink(app.db, alice.user.id)
  assert.ok(token.length >= 43, 'token is 256-bit')
  const rows = app.db.prepare('SELECT token_hash FROM sign_in_links').all() as {
    token_hash: string
  }[]
  assert.deepEqual(rows, [{ token_hash: hashToken(token) }])
})

test('an unknown, expired or replaced sign-in link is refused the same way', async (t) => {
  const app = await setup(t)
  const alice = await join(app, app.ownerCode, 'Alice')

  const unknown = await signIn(app, 'nope')
  assert.equal(unknown.statusCode, 400)
  assert.deepEqual(unknown.json(), INVALID)

  const expired = await signIn(app, createSignInLink(app.db, alice.user.id, -1))
  assert.equal(expired.statusCode, 400)
  assert.deepEqual(expired.json(), INVALID)

  // A new link replaces the one before it: at most one is live per account.
  const first = createSignInLink(app.db, alice.user.id)
  const second = createSignInLink(app.db, alice.user.id)
  assert.deepEqual((await signIn(app, first)).json(), INVALID)
  assert.equal((await signIn(app, second)).statusCode, 200)
})

test('sign-in validates its body and has no GET', async (t) => {
  const app = await setup(t)
  for (const token of [undefined, '', 42, 'x'.repeat(129)]) {
    const res = await signIn(app, token)
    assert.equal(res.statusCode, 400, `token ${JSON.stringify(token)}`)
  }
  // A link preview or a prefetch only ever GETs: there is nothing there to use the link up.
  const get = await app.inject({ method: 'GET', url: '/api/auth/sign-in/anything' })
  assert.equal(get.statusCode, 404)
})

test('a sign-in link dies with its account and at the next start once expired', async (t) => {
  const dir = mkdtempSync(joinPath(tmpdir(), 'teamspoken-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = joinPath(dir, 'test.db')
  const first = await buildApp({ config: testConfig, db: openDatabase(path), logger: false })
  const code = (first.db.prepare('SELECT code FROM invites').get() as { code: string }).code
  const alice = await join(first, code, 'Alice')
  createSignInLink(first.db, alice.user.id, -1)
  await first.close()

  const second = await buildApp({ config: testConfig, db: openDatabase(path), logger: false })
  t.after(() => second.close())
  const count = () =>
    (second.db.prepare('SELECT count(*) AS n FROM sign_in_links').get() as { n: number }).n
  assert.equal(count(), 0, 'expired links are swept at start')

  createSignInLink(second.db, alice.user.id)
  assert.equal(count(), 1)
  second.db.prepare('DELETE FROM users WHERE id = ?').run(alice.user.id)
  assert.equal(count(), 0, 'links go with the account')
})

test('pnpm sign-in-link prints a link that signs the person in', async (t) => {
  const dir = mkdtempSync(joinPath(tmpdir(), 'teamspoken-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = joinPath(dir, 'test.db')
  const app = await buildApp({ config: testConfig, db: openDatabase(path), logger: false })
  t.after(() => app.close())
  const code = (app.db.prepare('SELECT code FROM invites').get() as { code: string }).code
  const alice = await join(app, code, 'Alice')

  const env = {
    ...process.env,
    DATABASE_PATH: path,
    PUBLIC_URL: 'https://talk.example.com',
    LIVEKIT_URL: testConfig.LIVEKIT_URL,
    LIVEKIT_API_KEY: testConfig.LIVEKIT_API_KEY,
    LIVEKIT_API_SECRET: testConfig.LIVEKIT_API_SECRET,
  }
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, ['src/cli/sign-in-link.ts', ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  // Case does not matter.
  const out = cli('alice')
  assert.match(out, /Sign-in link for Alice \(one use, valid for 15 minutes\)/)
  const url = out.match(/https:\/\/talk\.example\.com\/sign-in\/(\S+)/)
  assert.ok(url, out)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in',
    payload: { token: decodeURIComponent(url[1] ?? '') },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().user.id, alice.user.id)

  for (const args of [[], ['Bob']]) {
    assert.throws(
      () => cli(...args),
      (error: { status: number; stderr: string }) => {
        assert.equal(error.status, 1)
        assert.match(error.stderr, /People here: Alice \(friend\d+@example\.com\)/)
        return true
      },
    )
  }

  // Two people called Alice: the nickname is not enough, the email is.
  const other = await join(
    app,
    await invite(app, alice.session, alice.channel.id),
    'ALICE',
    'alice.two@example.com',
  )
  assert.throws(
    () => cli('Alice'),
    (error: { status: number; stderr: string }) => {
      assert.match(error.stderr, /2 people are called "Alice"\. Run it again with their email/)
      assert.match(error.stderr, /ALICE: alice\.two@example\.com/)
      return true
    },
  )
  assert.match(cli('Alice.Two@example.com'), /Sign-in link for ALICE/)
  assert.ok(other.user.id)
})
