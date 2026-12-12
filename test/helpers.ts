import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { buildApp } from '../src/app.ts'
import { hashToken } from '../src/auth/session.ts'
import type { Config } from '../src/config.ts'
import { openDatabase } from '../src/db/database.ts'
import type { Email } from '../src/email/mailer.ts'

export const testConfig: Config = {
  PORT: 0,
  HOST: '127.0.0.1',
  DATABASE_PATH: ':memory:',
  PUBLIC_URL: 'http://localhost:5173',
  LIVEKIT_URL: 'ws://localhost:7880',
  LIVEKIT_API_KEY: 'devkey',
  LIVEKIT_API_SECRET: 'secret-secret-secret-secret-secret',
  COOKIE_SECURE: true,
  TRUST_PROXY: false,
  FILES_S3_REGION: 'auto',
  FILES_STORE: 'memory',
  FILES_MAX_TOTAL_MB: 9000,
  FILES_USER_MAX_MB: 500,
  FILES_DAILY_UPLOADS: 100,
  FILES_DAILY_MB: 100,
  SIGN_UPS_PER_DAY: 50,
  NEW_ACCOUNT_HOURS: 24,
  REPORTS_TO_HOLD: 3,
  LOG_LEVEL: 'silent',
}

/** A fresh app plus the bootstrap channel and its one-time owner invite. */
export type TestApp = FastifyInstance & { ownerCode: string; channelId: string; outbox: Email[] }

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** A fresh app on an in-memory database, plus the bootstrap owner invite code. */
export async function setup(
  t: { after: (fn: () => Promise<void>) => void },
  config: Partial<typeof testConfig> = {},
): Promise<TestApp> {
  const db = openDatabase(':memory:')
  const outbox: Email[] = []
  const mailer = { send: async (email: Email) => void outbox.push(email) }
  const app = await buildApp({ config: { ...testConfig, ...config }, db, logger: false, mailer })
  t.after(() => app.close())
  const row = db
    .prepare<[], { code: string; channel_id: string }>(
      'SELECT code, channel_id FROM invites WHERE created_by IS NULL',
    )
    .get()
  if (!row) throw new Error('no owner invite')
  return Object.assign(app, { ownerCode: row.code, channelId: row.channel_id, outbox })
}

export function sessionCookie(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === 'ts_session')
  if (!cookie) throw new Error(`no session cookie (status ${res.statusCode}: ${res.body})`)
  return cookie.value
}

export const as = (session: string) => ({ cookies: { ts_session: session } })

/**
 * A request as a signed-in user. Writes always send JSON (the CSRF rule), with
 * an empty body when there is no payload.
 */
export function call(
  app: FastifyInstance,
  session: string | null,
  method: Method,
  url: string,
  payload?: object,
) {
  return app.inject({
    method,
    url,
    ...(session ? as(session) : {}),
    ...(method === 'GET'
      ? {}
      : payload === undefined
        ? { headers: { 'content-type': 'application/json' } }
        : { payload }),
  })
}

/** Signs up with an invite and returns the session cookie value, user and joined channel. */
/** Every test account's password. */
export const PASSWORD = 'correct horse battery'

let emails = 0
/** A fresh address for each test account. */
export const newEmail = () => `friend${++emails}@example.com`

export async function join(
  app: FastifyInstance,
  code: string,
  nickname: string,
  email = newEmail(),
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname, email, password: PASSWORD },
  })
  const body = res.json()
  return { res, session: sessionCookie(res), user: body.user, channel: body.channel }
}

export type Account = Awaited<ReturnType<typeof join>>

/** Creates an invite for the channel as `session` (an owner or admin) and returns its code. */
export async function invite(app: FastifyInstance, session: string, channelId: string) {
  const res = await call(app, session, 'POST', `/api/channels/${channelId}/invites`, {
    maxUses: 10,
  })
  if (res.statusCode !== 201) throw new Error(`invite failed: ${res.statusCode} ${res.body}`)
  return res.json().code as string
}

/** Owner and one member of the bootstrap channel, both signed in. */
export async function ownerAndMember(app: TestApp) {
  const owner = await join(app, app.ownerCode, 'Owner')
  const member = await join(app, await invite(app, owner.session, app.channelId), 'Member')
  return { owner, member }
}

/** Confirms the email of `session`'s account, as its link would. */
export function confirmEmail(app: FastifyInstance, session: string) {
  app.db
    .prepare(
      `UPDATE users SET email_verified_at = ?
       WHERE id = (SELECT user_id FROM sessions WHERE token_hash = ?)`,
    )
    .run(Date.now(), hashToken(session))
}

/** Creates a channel as `session` (confirming its email first) and returns it. */
export async function createChannel(app: FastifyInstance, session: string, name: string) {
  confirmEmail(app, session)
  const res = await call(app, session, 'POST', '/api/channels', { name })
  if (res.statusCode !== 201) throw new Error(`create channel failed: ${res.body}`)
  return res.json().channel as { id: string; name: string; role: string }
}

/** Rooms of a channel, as `session` sees them. */
export async function rooms(app: FastifyInstance, session: string, channelId: string) {
  const res = await call(app, session, 'GET', `/api/channels/${channelId}/rooms`)
  if (res.statusCode !== 200) throw new Error(`rooms failed: ${res.statusCode} ${res.body}`)
  return res.json().rooms as { id: string; name: string; chatEnabled: boolean }[]
}

/** The id of the channel's first room (the seeded Lounge). */
export async function loungeId(app: FastifyInstance, session: string, channelId: string) {
  const [first] = await rooms(app, session, channelId)
  if (!first) throw new Error('no rooms')
  return first.id
}
