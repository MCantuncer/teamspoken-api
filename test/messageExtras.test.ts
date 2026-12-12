import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, invite, join, loungeId, ownerAndMember, setup, type TestApp } from './helpers.ts'

const lounge = (app: TestApp, session: string) => loungeId(app, session, app.channelId)
const post = async (app: TestApp, session: string, roomId: string, payload: object) =>
  call(app, session, 'POST', `/api/rooms/${roomId}/messages`, payload)
const react = (
  app: TestApp,
  session: string,
  id: string,
  emoji: string,
  method: 'PUT' | 'DELETE' = 'PUT',
) => call(app, session, method, `/api/messages/${id}/reactions/${encodeURIComponent(emoji)}`)

test('a reply carries a quote of the message it answers', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const first = (await post(app, owner.session, roomId, { body: 'Who is up for a match?' })).json()
    .message
  const res = await post(app, member.session, roomId, { body: 'Me', replyToId: first.id })
  assert.equal(res.statusCode, 201)
  assert.deepEqual(res.json().message.replyTo, {
    id: first.id,
    authorId: owner.user.id,
    body: 'Who is up for a match?',
    fileKind: null,
    removed: false,
  })

  const listed = (await call(app, member.session, 'GET', `/api/rooms/${roomId}/messages`)).json()
  assert.equal(listed.messages[0].replyTo.id, first.id)
  assert.equal(listed.messages[1].replyTo, null)
})

test('a reply must answer a message in the same room', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const other = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
      name: 'Other',
    })
  ).json().room
  const elsewhere = (await post(app, owner.session, other.id, { body: 'over here' })).json().message
  for (const replyToId of [elsewhere.id, 'nope']) {
    const res = await post(app, owner.session, roomId, { body: 'hi', replyToId })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'invalid_reply')
  }
})

test('deleting a message takes the quote off its replies', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const first = (await post(app, owner.session, roomId, { body: 'first' })).json().message
  const reply = (
    await post(app, member.session, roomId, { body: 'second', replyToId: first.id })
  ).json().message
  assert.equal(
    (await call(app, owner.session, 'DELETE', `/api/messages/${first.id}`)).statusCode,
    200,
  )
  const listed = (await call(app, member.session, 'GET', `/api/rooms/${roomId}/messages`)).json()
  assert.equal(listed.messages.length, 1)
  assert.equal(listed.messages[0].id, reply.id)
  assert.equal(listed.messages[0].replyTo, null)
})

test('mentions list the channel members a body names, once each', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const stranger = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
  const body = `<@${member.user.id}> and <@${member.user.id}> and <@${stranger}> and <@nope>`
  const message = (await post(app, owner.session, roomId, { body })).json().message
  assert.deepEqual(message.mentions, [member.user.id])
  assert.equal(message.body, body)
})

test('edit your own message', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const message = (await post(app, member.session, roomId, { body: 'helo' })).json().message

  const same = await call(app, member.session, 'PATCH', `/api/messages/${message.id}`, {
    body: ' helo ',
  })
  assert.equal(same.json().message.editedAt, null)

  const res = await call(app, member.session, 'PATCH', `/api/messages/${message.id}`, {
    body: `hello <@${owner.user.id}>`,
  })
  assert.equal(res.statusCode, 200)
  const edited = res.json().message
  assert.equal(edited.body, `hello <@${owner.user.id}>`)
  assert.deepEqual(edited.mentions, [owner.user.id])
  assert.ok(edited.editedAt)

  const empty = await call(app, member.session, 'PATCH', `/api/messages/${message.id}`, {
    body: '  ',
  })
  assert.equal(empty.statusCode, 400)
  const long = await call(app, member.session, 'PATCH', `/api/messages/${message.id}`, {
    body: 'x'.repeat(4001),
  })
  assert.equal(long.statusCode, 400)

  // Not even the owner edits someone else's words.
  const other = await call(app, owner.session, 'PATCH', `/api/messages/${message.id}`, {
    body: 'no',
  })
  assert.equal(other.statusCode, 403)
  const missing = await call(app, owner.session, 'PATCH', '/api/messages/nope', { body: 'no' })
  assert.equal(missing.statusCode, 404)
})

test('react to a message and take it back', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const message = (await post(app, owner.session, roomId, { body: 'gg' })).json().message

  assert.equal((await react(app, member.session, message.id, '👍')).statusCode, 200)
  assert.equal((await react(app, member.session, message.id, '👍')).statusCode, 200)
  await react(app, owner.session, message.id, '🎉')
  const both = (await react(app, owner.session, message.id, '👍')).json().message
  assert.deepEqual(both.reactions, [
    { emoji: '👍', userIds: [member.user.id, owner.user.id] },
    { emoji: '🎉', userIds: [owner.user.id] },
  ])

  const after = (await react(app, member.session, message.id, '👍', 'DELETE')).json().message
  assert.deepEqual(after.reactions, [
    { emoji: '🎉', userIds: [owner.user.id] },
    { emoji: '👍', userIds: [owner.user.id] },
  ])

  const listed = (await call(app, member.session, 'GET', `/api/rooms/${roomId}/messages`)).json()
  assert.equal(listed.messages[0].reactions.length, 2)
})

test('a reaction is one emoji', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const message = (await post(app, owner.session, roomId, { body: 'gg' })).json().message
  for (const emoji of ['👍🏽', '🇹🇷', '👨‍👩‍👧', '❤️', '1️⃣']) {
    assert.equal((await react(app, owner.session, message.id, emoji)).statusCode, 200, emoji)
  }
  for (const text of ['ok', '👍👍', 'a👍', ' ']) {
    assert.equal((await react(app, owner.session, message.id, text)).statusCode, 400, text)
  }
})

test('a message carries at most 20 different emoji', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const message = (await post(app, owner.session, roomId, { body: 'gg' })).json().message
  const { addReaction } = await import('../src/db/messages.ts')
  const twenty = [...'😀😁😂🤣😃😄😅😆😉😊😋😎😍😘🥰😗😙😚🙂🤗']
  for (const emoji of twenty) addReaction(app.db, message.id, owner.user.id, emoji)
  const more = await react(app, member.session, message.id, '🎉')
  assert.equal(more.statusCode, 400)
  assert.equal(more.json().error.code, 'too_many_reactions')
  assert.equal((await react(app, member.session, message.id, '😀')).statusCode, 200)
})

test('only channel members edit and react', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const roomId = await lounge(app, owner.session)
  const message = (await post(app, owner.session, roomId, { body: 'gg' })).json().message
  const outsider = await join(app, await invite(app, owner.session, app.channelId), 'Out')
  await call(
    app,
    owner.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${outsider.user.id}`,
  )
  assert.equal((await react(app, outsider.session, message.id, '👍')).statusCode, 404)
})
