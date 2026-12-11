import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  call,
  confirmEmail,
  invite,
  join,
  loungeId,
  ownerAndMember,
  rooms,
  setup,
} from './helpers.ts'

test('the bootstrap channel has a Lounge room', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const res = await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/rooms`)
  assert.equal(res.statusCode, 200)
  const list = res.json().rooms
  assert.equal(list.length, 1)
  assert.equal(list[0].name, 'Lounge')
  assert.equal(list[0].channelId, app.channelId)
  assert.equal(list[0].chatEnabled, true)
  assert.equal(list[0].voiceEnabled, true)
  assert.deepEqual(list[0].voice, [])
})

test('owner and admins create, rename and delete rooms', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
    {
      role: 'admin',
    },
  )
  const admin = member

  const created = await call(app, admin.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
    name: ' Gaming ',
  })
  assert.equal(created.statusCode, 201)
  const { room } = created.json()
  assert.equal(room.name, 'Gaming')
  assert.equal(room.position, 1)
  assert.equal(room.chatEnabled, true)
  assert.deepEqual(room.voice, [])

  const renamed = await call(app, owner.session, 'PATCH', `/api/rooms/${room.id}`, {
    name: 'Games',
  })
  assert.equal(renamed.statusCode, 200)
  assert.equal(renamed.json().room.name, 'Games')

  const deleted = await call(app, admin.session, 'DELETE', `/api/rooms/${room.id}`)
  assert.equal(deleted.statusCode, 200)
  assert.deepEqual(
    (await rooms(app, owner.session, app.channelId)).map((r) => r.name),
    ['Lounge'],
  )

  const missing = await call(app, owner.session, 'PATCH', `/api/rooms/${room.id}`, {
    name: 'Ghost',
  })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().error.code, 'not_found')
})

test('members cannot manage rooms', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const [lounge] = await rooms(app, member.session, app.channelId)
  assert.ok(lounge)

  const attempts = [
    ['POST', `/api/channels/${app.channelId}/rooms`, { name: 'Mine' }],
    ['PATCH', `/api/rooms/${lounge.id}`, { name: 'Mine' }],
    ['PATCH', `/api/rooms/${lounge.id}`, { chatEnabled: false }],
    ['DELETE', `/api/rooms/${lounge.id}`, {}],
  ] as const
  for (const [method, url, payload] of attempts) {
    const res = await call(app, member.session, method, url, payload)
    assert.equal(res.statusCode, 403, `${method} ${url}`)
    assert.equal(res.json().error.code, 'forbidden')
  }
  assert.deepEqual(await rooms(app, owner.session, app.channelId), [lounge])
})

test('room input is validated', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const roomId = await loungeId(app, owner.session, app.channelId)
  for (const name of ['', '   ', 'x'.repeat(51)]) {
    const res = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
      name,
    })
    assert.equal(res.statusCode, 400)
  }
  for (const payload of [{}, { chatEnabled: 'no' }, { position: -1 }, { position: 1.5 }]) {
    const res = await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, payload)
    assert.equal(res.statusCode, 400, JSON.stringify(payload))
  }
})

test('rooms can be reordered within their channel', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const create = async (name: string) =>
    (
      await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, { name })
    ).json().room
  await create('Two')
  const three = await create('Three')

  const moved = await call(app, owner.session, 'PATCH', `/api/rooms/${three.id}`, { position: 0 })
  assert.equal(moved.statusCode, 200)
  assert.equal(moved.json().room.position, 0)
  const order = async () =>
    (await rooms(app, owner.session, app.channelId)).map(
      (r) => `${r.name}:${(r as unknown as { position: number }).position}`,
    )
  assert.deepEqual(await order(), ['Three:0', 'Lounge:1', 'Two:2'])

  // Positions past the end are clamped.
  await call(app, owner.session, 'PATCH', `/api/rooms/${three.id}`, { position: 99 })
  assert.deepEqual(await order(), ['Lounge:0', 'Two:1', 'Three:2'])
})

test('chat lock: when chat is off only admins and the owner can post', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const admin = await join(app, await invite(app, owner.session, app.channelId), 'Admin')
  await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${admin.user.id}`,
    {
      role: 'admin',
    },
  )
  const roomId = await loungeId(app, owner.session, app.channelId)
  const post = (session: string, body: string) =>
    call(app, session, 'POST', `/api/rooms/${roomId}/messages`, { body })

  const off = await call(app, admin.session, 'PATCH', `/api/rooms/${roomId}`, {
    chatEnabled: false,
  })
  assert.equal(off.statusCode, 200)
  assert.equal(off.json().room.chatEnabled, false)

  const blocked = await post(member.session, 'hello?')
  assert.equal(blocked.statusCode, 403)
  assert.equal(blocked.json().error.code, 'chat_disabled')
  assert.equal((await post(admin.session, 'announcement')).statusCode, 201)
  assert.equal((await post(owner.session, 'from the owner')).statusCode, 201)

  // History stays readable.
  const history = await call(app, member.session, 'GET', `/api/rooms/${roomId}/messages`)
  assert.equal(history.json().messages.length, 2)

  await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, { chatEnabled: true })
  assert.equal((await post(member.session, 'finally')).statusCode, 201)
})

test('rooms of different channels are separate', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  confirmEmail(app, owner.session)
  const other = await call(app, owner.session, 'POST', '/api/channels', { name: 'Other' })
  const otherId = other.json().channel.id
  await call(app, owner.session, 'POST', `/api/channels/${otherId}/rooms`, { name: 'Side' })
  assert.deepEqual(
    (await rooms(app, owner.session, app.channelId)).map((r) => r.name),
    ['Lounge'],
  )
  assert.deepEqual(
    (await rooms(app, owner.session, otherId)).map((r) => r.name),
    ['Lounge', 'Side'],
  )
})

test('a room can be made chat only, and only admins change it', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const created = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
    name: 'announcements',
    voiceEnabled: false,
  })
  assert.equal(created.statusCode, 201)
  const { room } = created.json()
  assert.equal(room.voiceEnabled, false)
  assert.equal(room.chatEnabled, true)

  // Chat works as in any room.
  const posted = await call(app, member.session, 'POST', `/api/rooms/${room.id}/messages`, {
    body: 'hello',
  })
  assert.equal(posted.statusCode, 201)

  const denied = await call(app, member.session, 'PATCH', `/api/rooms/${room.id}`, {
    voiceEnabled: true,
  })
  assert.equal(denied.statusCode, 403)

  const on = await call(app, owner.session, 'PATCH', `/api/rooms/${room.id}`, {
    voiceEnabled: true,
  })
  assert.equal(on.json().room.voiceEnabled, true)

  const bad = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
    name: 'x',
    voiceEnabled: 'no',
  })
  assert.equal(bad.statusCode, 400)
})
