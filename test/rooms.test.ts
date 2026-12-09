import assert from 'node:assert/strict'
import { test } from 'node:test'
import { as, join, ownerAndMember, setup } from './helpers.ts'

test('a default Lounge room is seeded', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const res = await app.inject({ method: 'GET', url: '/api/rooms', ...as(owner.session) })
  assert.equal(res.statusCode, 200)
  const { rooms } = res.json()
  assert.equal(rooms.length, 1)
  assert.equal(rooms[0].name, 'Lounge')
  assert.deepEqual(rooms[0].voice, [])
})

test('owner can create, rename and delete rooms', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)

  const created = await app.inject({
    method: 'POST',
    url: '/api/rooms',
    ...as(owner.session),
    payload: { name: ' Gaming ' },
  })
  assert.equal(created.statusCode, 201)
  const { room } = created.json()
  assert.equal(room.name, 'Gaming')
  assert.equal(room.position, 1)
  assert.deepEqual(room.voice, [])

  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/rooms/${room.id}`,
    ...as(owner.session),
    payload: { name: 'Games' },
  })
  assert.equal(renamed.statusCode, 200)
  assert.equal(renamed.json().room.name, 'Games')

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/rooms/${room.id}`,
    headers: { 'content-type': 'application/json' },
    ...as(owner.session),
  })
  assert.equal(deleted.statusCode, 200)

  const list = await app.inject({ method: 'GET', url: '/api/rooms', ...as(owner.session) })
  assert.deepEqual(
    list.json().rooms.map((r: { name: string }) => r.name),
    ['Lounge'],
  )

  const missing = await app.inject({
    method: 'PATCH',
    url: `/api/rooms/${room.id}`,
    ...as(owner.session),
    payload: { name: 'Ghost' },
  })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().error.code, 'not_found')
})

test('members cannot manage rooms', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const rooms = await app.inject({ method: 'GET', url: '/api/rooms', ...as(member.session) })
  const lounge = rooms.json().rooms[0]

  const attempts = [
    { method: 'POST', url: '/api/rooms', payload: { name: 'Mine' } },
    { method: 'PATCH', url: `/api/rooms/${lounge.id}`, payload: { name: 'Mine' } },
    { method: 'DELETE', url: `/api/rooms/${lounge.id}`, payload: {} },
  ] as const
  for (const attempt of attempts) {
    const res = await app.inject({ ...attempt, ...as(member.session) })
    assert.equal(res.statusCode, 403, `${attempt.method} ${attempt.url}`)
    assert.equal(res.json().error.code, 'forbidden')
  }
  const after = await app.inject({ method: 'GET', url: '/api/rooms', ...as(owner.session) })
  assert.deepEqual(after.json().rooms, [lounge])
})

test('room name is validated', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  for (const name of ['', '   ', 'x'.repeat(51)]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/rooms',
      ...as(owner.session),
      payload: { name },
    })
    assert.equal(res.statusCode, 400)
  }
})
