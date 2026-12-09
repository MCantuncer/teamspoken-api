import assert from 'node:assert/strict'
import { test } from 'node:test'
import { as, loungeId, ownerAndMember, setup, type TestApp } from './helpers.ts'

const lounge = (app: TestApp, session: string) => loungeId(app, session, app.channelId)

test('post a message', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const roomId = await lounge(app, member.session)

  const res = await app.inject({
    method: 'POST',
    url: `/api/rooms/${roomId}/messages`,
    ...as(member.session),
    payload: { body: '  hello there  ' },
  })
  assert.equal(res.statusCode, 201)
  const { message } = res.json()
  assert.equal(message.body, 'hello there')
  assert.equal(message.roomId, roomId)
  assert.equal(message.authorId, member.user.id)
  assert.equal(message.editedAt, null)
  assert.match(message.id, /^[0-9A-HJKMNP-TV-Z]{26}$/)
})

test('message body must be 1 to 4000 chars', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const roomId = await lounge(app, member.session)
  for (const body of ['', '   ', 'x'.repeat(4001)]) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/rooms/${roomId}/messages`,
      ...as(member.session),
      payload: { body },
    })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'validation_error')
  }
  const max = await app.inject({
    method: 'POST',
    url: `/api/rooms/${roomId}/messages`,
    ...as(member.session),
    payload: { body: 'x'.repeat(4000) },
  })
  assert.equal(max.statusCode, 201)
})

test('messages in an unknown room are 404', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const res = await app.inject({
    method: 'POST',
    url: '/api/rooms/nope/messages',
    ...as(member.session),
    payload: { body: 'hi' },
  })
  assert.equal(res.statusCode, 404)
})

test('messages page newest first with a before cursor', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)

  // Seed directly: the message endpoint is rate limited.
  const { createMessage } = await import('../src/db/messages.ts')
  for (let i = 1; i <= 7; i++) {
    createMessage(app.db, { roomId, authorId: owner.user.id, body: `m${i}` })
  }

  const page = (query: string) =>
    app.inject({
      method: 'GET',
      url: `/api/rooms/${roomId}/messages${query}`,
      ...as(member.session),
    })

  const first = (await page('?limit=3')).json()
  assert.deepEqual(
    first.messages.map((m: { body: string }) => m.body),
    ['m7', 'm6', 'm5'],
  )
  assert.equal(first.hasMore, true)

  const cursor = first.messages.at(-1).id
  const second = (await page(`?limit=3&before=${cursor}`)).json()
  assert.deepEqual(
    second.messages.map((m: { body: string }) => m.body),
    ['m4', 'm3', 'm2'],
  )

  const last = (await page(`?limit=3&before=${second.messages.at(-1).id}`)).json()
  assert.deepEqual(
    last.messages.map((m: { body: string }) => m.body),
    ['m1'],
  )
  assert.equal(last.hasMore, false)

  const all = (await page('')).json()
  assert.equal(all.messages.length, 7)

  const bad = await page('?limit=500')
  assert.equal(bad.statusCode, 400)
})

test('each room has its own history', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const lounge1 = await lounge(app, owner.session)
  const created = await app.inject({
    method: 'POST',
    url: `/api/channels/${app.channelId}/rooms`,
    ...as(owner.session),
    payload: { name: 'Side' },
  })
  const side = created.json().room.id
  await app.inject({
    method: 'POST',
    url: `/api/rooms/${lounge1}/messages`,
    ...as(member.session),
    payload: { body: 'in the lounge' },
  })
  const history = async (roomId: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/rooms/${roomId}/messages`,
        ...as(owner.session),
      })
    )
      .json()
      .messages.map((m: { body: string }) => m.body)
  assert.deepEqual(await history(lounge1), ['in the lounge'])
  assert.deepEqual(await history(side), [])
})
