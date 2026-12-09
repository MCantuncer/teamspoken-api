import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { buildApp } from '../src/app.ts'
import type { Config } from '../src/config.ts'
import { openDatabase } from '../src/db/database.ts'

export const testConfig: Config = {
  PORT: 0,
  HOST: '127.0.0.1',
  DATABASE_PATH: ':memory:',
  PUBLIC_URL: 'http://localhost:5173',
  LIVEKIT_URL: 'ws://localhost:7880',
  LIVEKIT_API_KEY: 'devkey',
  LIVEKIT_API_SECRET: 'secret-secret-secret-secret-secret',
  GROUP_NAME: 'Test Group',
  COOKIE_SECURE: true,
  TRUST_PROXY: false,
  LOG_LEVEL: 'silent',
}

export type TestApp = FastifyInstance & { ownerCode: string }

/** A fresh app on an in-memory database, plus the bootstrap owner invite code. */
export async function setup(t: { after: (fn: () => Promise<void>) => void }): Promise<TestApp> {
  const db = openDatabase(':memory:')
  const app = await buildApp({ config: testConfig, db, logger: false })
  t.after(() => app.close())
  const row = db
    .prepare<[], { code: string }>('SELECT code FROM invites WHERE created_by IS NULL')
    .get()
  if (!row) throw new Error('no owner invite')
  return Object.assign(app, { ownerCode: row.code })
}

export function sessionCookie(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === 'ts_session')
  if (!cookie) throw new Error(`no session cookie (status ${res.statusCode}: ${res.body})`)
  return cookie.value
}

/** Joins with an invite and returns the session cookie value. */
export async function join(app: FastifyInstance, code: string, nickname: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname },
  })
  return { res, session: sessionCookie(res), user: res.json().user }
}

/** Owner and one member, both signed in. */
export async function ownerAndMember(app: TestApp) {
  const owner = await join(app, app.ownerCode, 'Owner')
  const invite = await app.inject({
    method: 'POST',
    url: '/api/invites',
    cookies: { ts_session: owner.session },
    payload: {},
  })
  const member = await join(app, invite.json().code, 'Member')
  return { owner, member }
}

export const as = (session: string) => ({ cookies: { ts_session: session } })
