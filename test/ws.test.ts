import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import type { WebSocket } from '@fastify/websocket'
import { as, ownerAndMember, setup } from './helpers.ts'

/** Collects parsed events from a socket and lets a test wait for the next one of a type. */
function events(socket: WebSocket) {
  const seen: { type: string; data: Record<string, unknown> }[] = []
  socket.on('message', (raw) => seen.push(JSON.parse(raw.toString())))
  return {
    async next(type: string) {
      for (let i = 0; i < 50; i++) {
        const index = seen.findIndex((event) => event.type === type)
        if (index !== -1) return seen.splice(index, 1)[0]
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`no ${type} event`)
    },
  }
}

test('websocket broadcasts events and presence', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)

  const ownerSocket = await app.injectWS('/api/ws', {
    headers: { cookie: `ts_session=${owner.session}`, origin: 'http://localhost:5173' },
  })
  const ownerEvents = events(ownerSocket)

  const memberSocket = await app.injectWS('/api/ws', {
    headers: { cookie: `ts_session=${member.session}` },
  })
  assert.deepEqual((await ownerEvents.next('presence.online'))?.data, { userId: member.user.id })

  const users = await app.inject({ method: 'GET', url: '/api/users', ...as(owner.session) })
  assert.ok(users.json().users.every((u: { online: boolean }) => u.online))

  const rooms = await app.inject({ method: 'GET', url: '/api/rooms', ...as(owner.session) })
  const roomId = rooms.json().rooms[0].id
  await app.inject({
    method: 'POST',
    url: `/api/rooms/${roomId}/messages`,
    ...as(member.session),
    payload: { body: 'hi' },
  })
  const created = await ownerEvents.next('message.created')
  assert.equal(created?.data.body, 'hi')

  memberSocket.terminate()
  assert.deepEqual((await ownerEvents.next('presence.offline'))?.data, { userId: member.user.id })

  ownerSocket.terminate()
})

test('websocket needs a session and the app origin', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)

  await assert.rejects(app.injectWS('/api/ws'))
  await assert.rejects(
    app.injectWS('/api/ws', {
      headers: { cookie: `ts_session=${owner.session}`, origin: 'https://evil.example' },
    }),
  )
  const ok = await app.injectWS('/api/ws', { headers: { cookie: `ts_session=${owner.session}` } })
  ok.terminate()
  await once(ok, 'close')
})
