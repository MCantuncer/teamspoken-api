import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { AccessToken, TokenVerifier } from 'livekit-server-sdk'
import {
  as,
  call,
  loungeId as channelLounge,
  createChannel,
  invite,
  join,
  ownerAndMember,
  rooms,
  setup,
  type TestApp,
  testConfig,
} from './helpers.ts'

const loungeId = (app: TestApp, session: string) => channelLounge(app, session, app.channelId)

/** Signs a webhook body the way LiveKit does: a JWT carrying the body's SHA-256. */
async function signWebhook(body: string, secret = testConfig.LIVEKIT_API_SECRET) {
  const token = new AccessToken(testConfig.LIVEKIT_API_KEY, secret)
  token.sha256 = createHash('sha256').update(body).digest('base64')
  return token.toJwt()
}

function webhook(app: TestApp, payload: object, authorization?: string) {
  const body = JSON.stringify(payload)
  return {
    body,
    send: async (auth?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/livekit/webhook',
        headers: {
          'content-type': 'application/webhook+json',
          ...((auth ?? authorization) ? { authorization: auth ?? authorization } : {}),
        },
        payload: body,
      }),
  }
}

test('voice token is a LiveKit JWT scoped to the room', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const roomId = await loungeId(app, member.session)

  const res = await app.inject({
    method: 'POST',
    url: `/api/rooms/${roomId}/voice-token`,
    ...as(member.session),
    payload: {},
  })
  assert.equal(res.statusCode, 200)
  const { token, url } = res.json()
  assert.equal(url, testConfig.LIVEKIT_URL)

  const verifier = new TokenVerifier(testConfig.LIVEKIT_API_KEY, testConfig.LIVEKIT_API_SECRET)
  const claims = await verifier.verify(token)
  assert.equal(claims.sub, member.user.id)
  assert.equal(claims.name, 'Member')
  assert.equal(claims.video?.room, `room_${roomId}`)
  assert.equal(claims.video?.roomJoin, true)
  assert.equal(claims.video?.roomAdmin, undefined)
  const ttl = Number(claims.exp) - Number(claims.nbf ?? claims.iat)
  assert.ok(Math.abs(ttl - 6 * 3600) <= 5, `ttl ${ttl}`)
})

test('voice token for an unknown room is 404', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const res = await app.inject({
    method: 'POST',
    url: '/api/rooms/nope/voice-token',
    ...as(member.session),
    payload: {},
  })
  assert.equal(res.statusCode, 404)
})

test('webhook rejects a missing or bad signature', async (t) => {
  const app = await setup(t)
  const hook = webhook(app, { event: 'participant_joined' })

  const missing = await hook.send()
  assert.equal(missing.statusCode, 401)
  assert.equal(missing.json().error.code, 'invalid_signature')

  const wrongSecret = await hook.send(await signWebhook(hook.body, 'another-secret-another-secret'))
  assert.equal(wrongSecret.statusCode, 401)

  const wrongBody = await hook.send(await signWebhook('{"event":"room_finished"}'))
  assert.equal(wrongBody.statusCode, 401)
})

async function sendSigned(app: TestApp, payload: object) {
  const hook = webhook(app, payload)
  const res = await hook.send(await signWebhook(hook.body))
  assert.equal(res.statusCode, 200, res.body)
}

const voiceOf = async (app: TestApp, session: string) =>
  ((await rooms(app, session, app.channelId))[0] as unknown as { voice: string[] }).voice

test('webhooks drive voice presence in the channel rooms list', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session)
  const room = { name: `room_${roomId}` }
  const send = (payload: object) => sendSigned(app, payload)

  await send({
    event: 'participant_joined',
    room,
    participant: { sid: 'PA_1', identity: member.user.id },
  })
  await send({
    event: 'participant_joined',
    room,
    participant: { sid: 'PA_2', identity: owner.user.id },
  })
  assert.deepEqual(await voiceOf(app, owner.session), [member.user.id, owner.user.id])

  // A stale "left" from an older connection of the same user is ignored.
  await send({
    event: 'participant_left',
    room,
    participant: { sid: 'PA_old', identity: member.user.id },
  })
  assert.deepEqual(await voiceOf(app, owner.session), [member.user.id, owner.user.id])

  await send({
    event: 'participant_left',
    room,
    participant: { sid: 'PA_1', identity: member.user.id },
  })
  assert.deepEqual(await voiceOf(app, owner.session), [owner.user.id])

  await send({ event: 'room_finished', room })
  assert.deepEqual(await voiceOf(app, owner.session), [])
})

test('voice presence ignores people who are not channel members', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const other = await createChannel(app, owner.session, 'Other')
  const outsider = await join(app, await invite(app, owner.session, other.id), 'Outsider')
  const roomId = await loungeId(app, owner.session)
  await sendSigned(app, {
    event: 'participant_joined',
    room: { name: `room_${roomId}` },
    participant: { sid: 'PA_x', identity: outsider.user.id },
  })
  assert.deepEqual(await voiceOf(app, owner.session), [])
})

test('a kicked member drops out of voice presence and cannot get a token', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session)
  for (const [sid, user] of [
    ['PA_1', member.user],
    ['PA_2', owner.user],
  ] as const) {
    await sendSigned(app, {
      event: 'participant_joined',
      room: { name: `room_${roomId}` },
      participant: { sid, identity: user.id },
    })
  }
  assert.deepEqual(await voiceOf(app, owner.session), [member.user.id, owner.user.id])

  const kick = await call(
    app,
    owner.session,
    'DELETE',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
  )
  assert.equal(kick.statusCode, 200)
  assert.deepEqual(await voiceOf(app, owner.session), [owner.user.id])
  const token = await call(app, member.session, 'POST', `/api/rooms/${roomId}/voice-token`, {})
  assert.equal(token.statusCode, 404)
})

test('chat-only rooms give no voice token, and turning voice off ends the call', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session)
  const token = (session: string) =>
    call(app, session, 'POST', `/api/rooms/${roomId}/voice-token`, {})

  await sendSigned(app, {
    event: 'participant_joined',
    room: { name: `room_${roomId}` },
    participant: { sid: 'PA_1', identity: member.user.id },
  })
  assert.deepEqual(await voiceOf(app, owner.session), [member.user.id])

  const off = await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, {
    voiceEnabled: false,
  })
  assert.equal(off.statusCode, 200)
  assert.equal(off.json().room.voiceEnabled, false)
  assert.deepEqual(off.json().room.voice, [])
  assert.deepEqual(await voiceOf(app, owner.session), [])

  const refused = await token(member.session)
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().error.code, 'voice_disabled')

  await call(app, owner.session, 'PATCH', `/api/rooms/${roomId}`, { voiceEnabled: true })
  assert.equal((await token(member.session)).statusCode, 200)
})
