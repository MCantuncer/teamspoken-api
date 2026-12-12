import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WebSocket } from '@fastify/websocket'
import { TokenVerifier } from 'livekit-server-sdk'
import {
  type Account,
  call,
  invite,
  join,
  loungeId,
  setup,
  type TestApp,
  testConfig,
} from './helpers.ts'

/** Owner, admin, manager and two members of the bootstrap channel. */
async function crew(app: TestApp) {
  const owner = await join(app, app.ownerCode, 'Owner')
  const code = await invite(app, owner.session, app.channelId)
  const admin = await join(app, code, 'Admin')
  const manager = await join(app, code, 'Manager')
  const member = await join(app, code, 'Member')
  const other = await join(app, code, 'Other')
  for (const [account, role] of [
    [admin, 'admin'],
    [manager, 'manager'],
  ] as const) {
    const res = await call(app, owner.session, 'PATCH', memberUrl(app, account), { role })
    assert.equal(res.statusCode, 200, res.body)
  }
  return { owner, admin, manager, member, other }
}

const memberUrl = (app: TestApp, account: Account, action = '') =>
  `/api/channels/${app.channelId}/members/${account.user.id}${action ? `/${action}` : ''}`

const memberOf = async (app: TestApp, session: string, account: Account) =>
  (await call(app, session, 'GET', `/api/channels/${app.channelId}/members`))
    .json()
    .members.find((each: { id: string }) => each.id === account.user.id)

async function voiceGrant(app: TestApp, session: string, roomId: string) {
  const res = await call(app, session, 'POST', `/api/rooms/${roomId}/voice-token`)
  assert.equal(res.statusCode, 200, res.body)
  const verifier = new TokenVerifier(testConfig.LIVEKIT_API_KEY, testConfig.LIVEKIT_API_SECRET)
  return (await verifier.verify(res.json().token)).video
}

async function connect(app: TestApp, session: string) {
  const socket: WebSocket = await app.injectWS('/api/ws', {
    headers: { cookie: `ts_session=${session}`, origin: 'http://localhost:5173' },
  })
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

test('managers moderate only people ranked below them', async (t) => {
  const app = await setup(t)
  const { owner, admin, manager, member, other } = await crew(app)
  const mute = (by: Account, target: Account) =>
    call(app, by.session, 'POST', memberUrl(app, target, 'mute'), { muted: true })

  assert.equal((await mute(member, other)).statusCode, 403)
  assert.equal((await mute(manager, admin)).statusCode, 403)
  assert.equal((await mute(manager, owner)).statusCode, 403)
  assert.equal((await mute(admin, owner)).statusCode, 403)
  assert.equal((await mute(manager, manager)).statusCode, 400)
  assert.equal((await mute(admin, manager)).statusCode, 200)
  assert.equal((await mute(manager, member)).statusCode, 200)

  // Kicking follows the same rule.
  const kick = (by: Account, target: Account) =>
    call(app, by.session, 'DELETE', memberUrl(app, target))
  assert.equal((await kick(manager, admin)).statusCode, 403)
  assert.equal((await kick(member, other)).statusCode, 403)
  assert.equal((await kick(manager, other)).statusCode, 200)
})

test('a muted member gets a voice token without the microphone, until unmuted', async (t) => {
  const app = await setup(t)
  const { manager, member } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)

  const res = await call(app, manager.session, 'POST', memberUrl(app, member, 'mute'), {
    muted: true,
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().member.voiceMuted, true)
  assert.equal((await memberOf(app, member.session, member)).voiceMuted, true)
  const muted = await voiceGrant(app, member.session, roomId)
  assert.equal(muted?.canPublish, true)
  // The token names the sources; the microphone is not among them.
  assert.deepEqual(muted?.canPublishSources, ['camera', 'screen_share', 'screen_share_audio'])

  await call(app, manager.session, 'POST', memberUrl(app, member, 'mute'), { muted: false })
  const free = await voiceGrant(app, member.session, roomId)
  assert.equal(free?.canPublishSources, undefined)
})

test('a time-out lets someone read and listen only, and ends on its own', async (t) => {
  const app = await setup(t)
  const { manager, member } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)
  const timeOut = (minutes: number | null) =>
    call(app, manager.session, 'POST', memberUrl(app, member, 'time-out'), { minutes })

  assert.equal((await timeOut(5)).statusCode, 400)
  const res = await timeOut(10)
  assert.equal(res.statusCode, 200, res.body)
  const until = Date.parse(res.json().member.timedOutUntil)
  assert.ok(Math.abs(until - (Date.now() + 10 * 60_000)) < 5000)

  const post = await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, {
    body: 'hi',
  })
  assert.equal(post.statusCode, 403)
  assert.equal(post.json().error.code, 'timed_out')
  const typing = await call(app, member.session, 'POST', `/api/rooms/${roomId}/typing`)
  assert.equal(typing.json().error.code, 'timed_out')
  const grant = await voiceGrant(app, member.session, roomId)
  assert.equal(grant?.canPublish, false)
  assert.equal(grant?.canSubscribe, true)

  // Once the end has passed, everything is back, without anyone lifting it.
  app.db.prepare('UPDATE channel_members SET timed_out_until = ?').run(Date.now() - 1)
  assert.equal((await memberOf(app, member.session, member)).timedOutUntil, null)
  const again = await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, {
    body: 'hi',
  })
  assert.equal(again.statusCode, 201)

  await timeOut(1440)
  const lifted = await timeOut(null)
  assert.equal(lifted.json().member.timedOutUntil, null)
})

test('stop share and move reach only the person, and only while they are in a call', async (t) => {
  const app = await setup(t)
  const { owner, manager, member } = await crew(app)
  const lounge = await loungeId(app, member.session, app.channelId)
  const newRoom = (body: object) =>
    call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, body)
  const games = (await newRoom({ name: 'Games' })).json().room.id as string
  const notes = (await newRoom({ name: 'Notes', voiceEnabled: false })).json().room.id as string
  const move = (roomId: string) =>
    call(app, manager.session, 'POST', memberUrl(app, member, 'move'), { roomId })

  const notInCall = await call(app, manager.session, 'POST', memberUrl(app, member, 'stop-share'))
  assert.equal(notInCall.json().error.code, 'not_in_call')
  assert.equal((await move(games)).json().error.code, 'not_in_call')

  app.voice.join(lounge, member.user.id, 'PA_1')
  const socket = await connect(app, member.session)
  const stop = await call(app, manager.session, 'POST', memberUrl(app, member, 'stop-share'))
  assert.equal(stop.statusCode, 200, stop.body)
  assert.deepEqual((await socket.next('share.stopped'))?.data, {
    channelId: app.channelId,
    roomId: lounge,
    by: manager.user.id,
  })

  assert.equal((await move(notes)).json().error.code, 'voice_disabled')
  assert.equal((await move('nowhere')).statusCode, 404)
  const moved = await move(games)
  assert.equal(moved.statusCode, 200, moved.body)
  assert.deepEqual((await socket.next('voice.moved'))?.data, {
    channelId: app.channelId,
    roomId: games,
    by: manager.user.id,
  })
})

test('managers remove messages of people below them; everyone deletes their own', async (t) => {
  const app = await setup(t)
  const { owner, manager, member, other } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)
  const post = async (by: Account) =>
    (await call(app, by.session, 'POST', `/api/rooms/${roomId}/messages`, { body: 'hello' })).json()
      .message.id as string
  const remove = (by: Account, id: string) => call(app, by.session, 'DELETE', `/api/messages/${id}`)

  const byOwner = await post(owner)
  const byMember = await post(member)
  const byOther = await post(other)
  assert.equal((await remove(manager, byOwner)).statusCode, 403)
  assert.equal((await remove(other, byMember)).statusCode, 403)
  assert.equal((await remove(manager, byMember)).statusCode, 200)
  assert.equal((await remove(other, byOther)).statusCode, 200)
  assert.equal((await remove(owner, byOther)).statusCode, 404)
  // Removing again changes nothing; the author cannot wipe the trace.
  assert.equal((await remove(owner, byMember)).statusCode, 200)
  assert.equal((await remove(member, byMember)).statusCode, 403)
  const left = (await call(app, owner.session, 'GET', `/api/rooms/${roomId}/messages`)).json()
    .messages
  assert.deepEqual(
    left.map((message: { id: string; removedAt: string | null }) => [
      message.id,
      !!message.removedAt,
    ]),
    [
      [byMember, true],
      [byOwner, false],
    ],
  )
})

test('a removed message keeps its place, loses its text, and a copy goes to site admins', async (t) => {
  const app = await setup(t)
  const { owner, manager, member, other } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)
  const post = async (by: Account, body: object) =>
    (await call(app, by.session, 'POST', `/api/rooms/${roomId}/messages`, body)).json().message
  const nasty = await post(member, { body: `spam for <@${other.user.id}>` })
  const answer = await post(other, { body: 'stop', replyToId: nasty.id })
  await call(
    app,
    other.session,
    'PUT',
    `/api/messages/${nasty.id}/reactions/${encodeURIComponent('👎')}`,
  )

  const socket = await connect(app, other.session)
  assert.equal(
    (await call(app, manager.session, 'DELETE', `/api/messages/${nasty.id}`)).statusCode,
    200,
  )
  const event = await socket.next('message.updated')
  assert.equal(event?.data.id, nasty.id)

  const listed = (await call(app, other.session, 'GET', `/api/rooms/${roomId}/messages`)).json()
    .messages
  const removed = listed.find((message: { id: string }) => message.id === nasty.id)
  assert.equal(removed.body, '')
  assert.deepEqual(removed.mentions, [])
  assert.deepEqual(removed.reactions, [])
  assert.ok(removed.removedAt)
  const reply = listed.find((message: { id: string }) => message.id === answer.id)
  assert.deepEqual(reply.replyTo, {
    id: nasty.id,
    authorId: member.user.id,
    body: '',
    fileKind: null,
    removed: true,
  })

  // Nobody edits, answers, reacts to or reports it any more.
  assert.equal(
    (await call(app, member.session, 'PATCH', `/api/messages/${nasty.id}`, { body: 'x' }))
      .statusCode,
    403,
  )
  assert.equal(
    (
      await call(app, other.session, 'POST', `/api/rooms/${roomId}/messages`, {
        body: 'x',
        replyToId: nasty.id,
      })
    ).statusCode,
    400,
  )
  assert.equal(
    (
      await call(
        app,
        other.session,
        'PUT',
        `/api/messages/${nasty.id}/reactions/${encodeURIComponent('👍')}`,
      )
    ).statusCode,
    403,
  )
  assert.equal(
    (await call(app, other.session, 'POST', `/api/messages/${nasty.id}/report`, { reason: 'spam' }))
      .statusCode,
    409,
  )

  // Only site admins read the copy.
  assert.equal(
    (await call(app, manager.session, 'GET', '/api/admin/removed-messages')).statusCode,
    404,
  )
  const copies = (await call(app, owner.session, 'GET', '/api/admin/removed-messages')).json()
    .messages
  assert.equal(copies.length, 1)
  assert.equal(copies[0].messageId, nasty.id)
  assert.equal(copies[0].body, `spam for <@${other.user.id}>`)
  assert.equal(copies[0].author.id, member.user.id)
  assert.equal(copies[0].removedBy.nickname, 'Manager')
  assert.equal(copies[0].roomName, 'Lounge')
  assert.equal(copies[0].channel.id, app.channelId)
})

test('admins ban: the person is removed and no invite lets them back until unbanned', async (t) => {
  const app = await setup(t)
  const { owner, admin, manager, member } = await crew(app)
  const ban = (by: Account, target: Account) =>
    call(app, by.session, 'POST', memberUrl(app, target, 'ban'))

  assert.equal((await ban(manager, member)).statusCode, 403)
  assert.equal((await ban(admin, owner)).statusCode, 403)
  const socket = await connect(app, member.session)
  assert.equal((await ban(admin, member)).statusCode, 200)
  const left = await socket.next('member.left')
  assert.deepEqual(left?.data, {
    channelId: app.channelId,
    userId: member.user.id,
    kicked: true,
    banned: true,
  })
  assert.equal(await memberOf(app, owner.session, member), undefined)

  assert.equal(
    (await call(app, manager.session, 'GET', `/api/channels/${app.channelId}/bans`)).statusCode,
    403,
  )
  const bans = (await call(app, admin.session, 'GET', `/api/channels/${app.channelId}/bans`)).json()
    .bans
  assert.equal(bans.length, 1)
  assert.equal(bans[0].user.id, member.user.id)
  assert.equal(bans[0].bannedBy.nickname, 'Admin')

  const code = await invite(app, owner.session, app.channelId)
  const refused = await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().error.code, 'banned')

  const unban = await call(
    app,
    admin.session,
    'DELETE',
    `/api/channels/${app.channelId}/bans/${member.user.id}`,
  )
  assert.equal(unban.statusCode, 200)
  assert.equal(
    (
      await call(
        app,
        admin.session,
        'DELETE',
        `/api/channels/${app.channelId}/bans/${member.user.id}`,
      )
    ).statusCode,
    404,
  )
  // The refused try did not spend the invite.
  assert.equal(
    (await call(app, member.session, 'POST', `/api/invites/${code}/accept`)).statusCode,
    201,
  )
})
