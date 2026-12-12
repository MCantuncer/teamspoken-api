import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import type { WebSocket } from '@fastify/websocket'
import {
  call,
  confirmEmail,
  createChannel,
  invite,
  join,
  loungeId,
  ownerAndMember,
  setup,
  type TestApp,
} from './helpers.ts'

type Event = { type: string; data: Record<string, unknown> }

/** Collects parsed events from a socket and lets a test wait for the next one of a type. */
function events(socket: WebSocket) {
  const seen: Event[] = []
  const all: Event[] = []
  socket.on('message', (raw) => {
    const event = JSON.parse(raw.toString())
    seen.push(event)
    all.push(event)
  })
  return {
    async next(type: string, match: (event: Event) => boolean = () => true) {
      for (let i = 0; i < 50; i++) {
        const index = seen.findIndex((event) => event.type === type && match(event))
        if (index !== -1) return seen.splice(index, 1)[0] as Event
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`no ${type} event`)
    },
    /** Every event received so far, including ones already taken by next(). */
    all,
  }
}

async function connect(app: TestApp, session: string) {
  const socket = await app.injectWS('/api/ws', {
    headers: { cookie: `ts_session=${session}`, origin: 'http://localhost:5173' },
  })
  return { socket, events: events(socket) }
}

const post = (app: TestApp, session: string, roomId: string, body: string) =>
  call(app, session, 'POST', `/api/rooms/${roomId}/messages`, { body })

test('websocket delivers channel events and presence', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)

  const ownerConn = await connect(app, owner.session)
  const memberConn = await connect(app, member.session)
  assert.deepEqual((await ownerConn.events.next('presence.online')).data, {
    userId: member.user.id,
  })

  const members = await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/members`)
  assert.ok(members.json().members.every((m: { online: boolean }) => m.online))

  const roomId = await loungeId(app, owner.session, app.channelId)
  await post(app, member.session, roomId, 'hi')
  assert.equal((await ownerConn.events.next('message.created')).data.body, 'hi')

  await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, { chatEnabled: false })
  const updated = await memberConn.events.next('room.updated')
  assert.equal(updated.data.chatEnabled, false)
  assert.equal(updated.data.channelId, app.channelId)

  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { name: 'Renamed' })
  assert.equal((await memberConn.events.next('channel.updated')).data.name, 'Renamed')

  const role = await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
    { role: 'admin' },
  )
  assert.equal(role.statusCode, 200)
  const memberUpdated = await memberConn.events.next('member.updated')
  assert.equal(memberUpdated.data.channelId, app.channelId)
  assert.equal((memberUpdated.data.member as { role: string }).role, 'admin')

  memberConn.socket.terminate()
  assert.deepEqual((await ownerConn.events.next('presence.offline')).data, {
    userId: member.user.id,
  })
  ownerConn.socket.terminate()
})

test('events stay inside their channel', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const other = await createChannel(app, owner.session, 'Other')
  const outsider = await join(app, await invite(app, owner.session, other.id), 'Outsider')

  const ownerConn = await connect(app, owner.session)
  const memberConn = await connect(app, member.session)
  const outsiderConn = await connect(app, outsider.session)

  // Presence only reaches people who share a channel: the owner shares one with both.
  await ownerConn.events.next('presence.online', (e) => e.data.userId === member.user.id)
  await ownerConn.events.next('presence.online', (e) => e.data.userId === outsider.user.id)

  const mainRoom = await loungeId(app, owner.session, app.channelId)
  const otherRoom = await loungeId(app, owner.session, other.id)
  await post(app, owner.session, mainRoom, 'main only')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { name: 'Main' })
  // Something the outsider does get, sent last: everything before it has been delivered.
  await post(app, owner.session, otherRoom, 'other only')

  await outsiderConn.events.next('message.created', (e) => e.data.body === 'other only')
  await memberConn.events.next('message.created', (e) => e.data.body === 'main only')
  await memberConn.events.next('channel.updated')
  // Make sure the member is not told about the other channel either.
  await post(app, owner.session, mainRoom, 'marker')
  await memberConn.events.next('message.created', (e) => e.data.body === 'marker')

  const outsiderTypes = outsiderConn.events.all.map((e) => `${e.type}:${e.data.body ?? ''}`)
  assert.ok(!outsiderTypes.includes('message.created:main only'), outsiderTypes.join())
  assert.ok(!outsiderConn.events.all.some((e) => e.type === 'channel.updated'))
  assert.ok(
    !outsiderConn.events.all.some(
      (e) => e.type === 'presence.online' && e.data.userId === member.user.id,
    ),
  )
  assert.ok(!memberConn.events.all.some((e) => e.data.body === 'other only'))
  assert.ok(
    !memberConn.events.all.some(
      (e) => e.type === 'presence.online' && e.data.userId === outsider.user.id,
    ),
  )

  for (const conn of [memberConn, outsiderConn, ownerConn]) conn.socket.terminate()
})

test('joining, kicking and deleting are announced to the right people', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const other = await createChannel(app, owner.session, 'Other')
  const ownerConn = await connect(app, owner.session)
  const memberConn = await connect(app, member.session)

  // Accepting an invite: the channel (joiner included) hears member.joined.
  const code = await invite(app, owner.session, other.id)
  await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  const joined = await ownerConn.events.next('member.joined')
  assert.equal(joined.data.channelId, other.id)
  assert.equal((joined.data.member as { id: string; online: boolean }).id, member.user.id)
  assert.equal((joined.data.member as { online: boolean }).online, true)
  await memberConn.events.next('member.joined')

  // Kick from the main channel: the kicked member hears it once, then nothing more from there.
  await call(
    app,
    owner.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
  )
  const left = await memberConn.events.next('member.left')
  assert.deepEqual(left.data, {
    channelId: app.channelId,
    userId: member.user.id,
    kicked: true,
    banned: false,
  })
  await ownerConn.events.next('member.left')

  const mainRoom = await loungeId(app, owner.session, app.channelId)
  const otherRoom = await loungeId(app, owner.session, other.id)
  await post(app, owner.session, mainRoom, 'after the kick')
  await post(app, owner.session, otherRoom, 'still friends')
  await memberConn.events.next('message.created', (e) => e.data.body === 'still friends')
  assert.ok(!memberConn.events.all.some((e) => e.data.body === 'after the kick'))

  // Creating a channel tells only the creator; deleting tells its members.
  confirmEmail(app, member.session)
  const created = await call(app, member.session, 'POST', '/api/channels', { name: 'Solo' })
  const solo = await memberConn.events.next('channel.created')
  assert.equal(solo.data.id, created.json().channel.id)
  assert.equal(solo.data.role, 'owner')

  await call(app, owner.session, 'DELETE', `/api/channels/${other.id}`)
  assert.deepEqual((await memberConn.events.next('channel.deleted')).data, { id: other.id })
  await ownerConn.events.next('channel.deleted')
  assert.ok(!ownerConn.events.all.some((e) => e.type === 'channel.created'))

  // Dock order changes reach the user's other tabs.
  await call(app, member.session, 'PUT', '/api/me/channels/order', {
    channelIds: [created.json().channel.id],
  })
  assert.deepEqual((await memberConn.events.next('dock.updated')).data, {
    channelIds: [created.json().channel.id],
  })

  ownerConn.socket.terminate()
  memberConn.socket.terminate()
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

test('typing reaches the others in the channel, not the writer', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session, app.channelId)
  const ownerConn = await connect(app, owner.session)
  const memberConn = await connect(app, member.session)

  const res = await call(app, member.session, 'POST', `/api/rooms/${roomId}/typing`, {})
  assert.equal(res.statusCode, 204)
  const typing = await ownerConn.events.next('typing.started')
  assert.deepEqual(typing.data, { roomId, userId: member.user.id })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(!memberConn.events.all.some((event) => event.type === 'typing.started'))

  // Where only admins write, a member's typing is refused.
  await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, { chatEnabled: false })
  const refused = await call(app, member.session, 'POST', `/api/rooms/${roomId}/typing`, {})
  assert.equal(refused.statusCode, 403)

  // Outsiders cannot use it.
  const stranger = await join(
    app,
    await invite(app, owner.session, (await createChannel(app, owner.session, 'Elsewhere')).id),
    'Stranger',
  )
  const outside = await call(app, stranger.session, 'POST', `/api/rooms/${roomId}/typing`, {})
  assert.equal(outside.statusCode, 404)
  ownerConn.socket.terminate()
  memberConn.socket.terminate()
})
