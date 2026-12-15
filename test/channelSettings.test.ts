import assert from 'node:assert/strict'
import { test } from 'node:test'
import { as, call, invite, join, loungeId, ownerAndMember, setup, type TestApp } from './helpers.ts'

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 3),
])
const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(64, 1)])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 1)])

const putIcon = (app: TestApp, session: string, body: Buffer, type: string) =>
  app.inject({
    method: 'PUT',
    url: `/api/channels/${app.channelId}/icon`,
    ...as(session),
    headers: { 'content-type': type },
    payload: body,
  })

test('a new channel has no icon, admins-only invites and slow mode off', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const { channels } = (await call(app, owner.session, 'GET', '/api/channels')).json()
  assert.equal(channels[0].iconUrl, null)
  assert.equal(channels[0].invitePolicy, 'admins')
  assert.equal(channels[0].slowModeSeconds, 0)
})

test('admins set the icon; members see it, outsiders and invite holders by the invite only', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)

  assert.equal((await putIcon(app, member.session, PNG, 'image/png')).statusCode, 403)
  assert.equal((await putIcon(app, owner.session, GIF, 'image/gif')).statusCode, 415)
  assert.equal((await putIcon(app, owner.session, PNG, 'image/webp')).statusCode, 415)
  const big = Buffer.concat([PNG, Buffer.alloc(600 * 1024)])
  assert.equal((await putIcon(app, owner.session, big, 'image/png')).statusCode, 413)

  const first = await putIcon(app, owner.session, PNG, 'image/png')
  assert.equal(first.statusCode, 200, first.body)
  const firstUrl: string = first.json().channel.iconUrl
  assert.match(firstUrl, new RegExp(`^/api/channels/${app.channelId}/icon\\?v=`))
  assert.equal(first.json().channel.role, 'owner')

  const read = await call(app, member.session, 'GET', firstUrl)
  assert.equal(read.statusCode, 200)
  assert.equal(read.headers['content-type'], 'image/png')
  assert.equal(read.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(read.rawPayload, PNG)

  // A new icon gets a new address, and the old bytes leave storage.
  const second = await putIcon(app, owner.session, WEBP, 'image/webp')
  assert.notEqual(second.json().channel.iconUrl, firstUrl)
  await new Promise((done) => setTimeout(done, 10))
  const icons = (app.files as unknown as { keys(): string[] })
    .keys()
    .filter((key) => key.startsWith('channel-icons/'))
  assert.equal(icons.length, 1)
  assert.match(icons[0] ?? '', /\.webp$/)

  // Someone with an invite (not signed in) sees the icon through the invite.
  const code = await invite(app, owner.session, app.channelId)
  const check = (await call(app, null, 'GET', `/api/invites/${code}`)).json()
  assert.match(check.channel.iconUrl, new RegExp(`^/api/invites/${code}/icon\\?v=`))
  const viaInvite = await call(app, null, 'GET', check.channel.iconUrl)
  assert.equal(viaInvite.statusCode, 200)
  assert.deepEqual(viaInvite.rawPayload, WEBP)
  // Not signed in, no invite: nothing.
  assert.equal(
    (await call(app, null, 'GET', `/api/channels/${app.channelId}/icon`)).statusCode,
    401,
  )

  const removed = await call(app, owner.session, 'DELETE', `/api/channels/${app.channelId}/icon`)
  assert.equal(removed.json().channel.iconUrl, null)
  assert.equal((await call(app, member.session, 'GET', firstUrl)).statusCode, 404)
})

test('only admins change invite rules and slow mode; values are checked', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const url = `/api/channels/${app.channelId}`
  assert.equal(
    (await call(app, member.session, 'PATCH', url, { slowModeSeconds: 30 })).statusCode,
    403,
  )
  assert.equal(
    (await call(app, owner.session, 'PATCH', url, { slowModeSeconds: -1 })).statusCode,
    400,
  )
  assert.equal(
    (await call(app, owner.session, 'PATCH', url, { invitePolicy: 'all' })).statusCode,
    400,
  )
  const res = await call(app, owner.session, 'PATCH', url, {
    invitePolicy: 'everyone',
    slowModeSeconds: 30,
    color: '#38bdf8',
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().channel.invitePolicy, 'everyone')
  assert.equal(res.json().channel.slowModeSeconds, 30)
  assert.equal(res.json().channel.color, '#38bdf8')
})

test('members invite only when the channel lets everyone invite', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const create = () =>
    call(app, member.session, 'POST', `/api/channels/${app.channelId}/invites`, {
      maxUses: 5,
      expiresInHours: 24,
    })
  assert.equal((await create()).statusCode, 403)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    invitePolicy: 'everyone',
  })
  const made = await create()
  assert.equal(made.statusCode, 201, made.body)
  const friend = await join(app, made.json().code, 'Friend')
  assert.ok(friend.user.id)
  // Listing and revoking links stays with admins.
  assert.equal(
    (await call(app, member.session, 'GET', `/api/channels/${app.channelId}/invites`)).statusCode,
    403,
  )
})

test('slow mode makes members wait between messages in a room; managers and up do not', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session, app.channelId)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    slowModeSeconds: 60,
  })
  const say = (session: string, body: string) =>
    call(app, session, 'POST', `/api/rooms/${roomId}/messages`, { body })

  assert.equal((await say(member.session, 'one')).statusCode, 201)
  const again = await say(member.session, 'two')
  assert.equal(again.statusCode, 429)
  assert.equal(again.json().error.code, 'slow_mode')
  assert.ok(again.json().error.retryAfter > 55 && again.json().error.retryAfter <= 60)

  assert.equal((await say(owner.session, 'a')).statusCode, 201)
  assert.equal((await say(owner.session, 'b')).statusCode, 201)

  // Turning it off lets the member write at once.
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { slowModeSeconds: 0 })
  assert.equal((await say(member.session, 'two')).statusCode, 201)
})

test('deleting a channel takes its icon out of storage', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  await putIcon(app, owner.session, PNG, 'image/png')
  const store = app.files as unknown as { keys(): string[] }
  assert.equal(store.keys().filter((key) => key.startsWith('channel-icons/')).length, 1)
  await call(app, owner.session, 'DELETE', `/api/channels/${app.channelId}`)
  await new Promise((done) => setTimeout(done, 10))
  assert.equal(store.keys().filter((key) => key.startsWith('channel-icons/')).length, 0)
})

test('Calendar and Tasks start off; only admins switch them, and members see the change', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const url = `/api/channels/${app.channelId}`
  const mine = async (session: string) =>
    (await call(app, session, 'GET', '/api/channels')).json().channels[0]

  const before = await mine(member.session)
  assert.equal(before.calendarEnabled, false)
  assert.equal(before.tasksEnabled, false)

  assert.equal(
    (await call(app, member.session, 'PATCH', url, { calendarEnabled: true })).statusCode,
    403,
  )
  assert.equal(
    (await call(app, owner.session, 'PATCH', url, { calendarEnabled: 'yes' })).statusCode,
    400,
  )

  const res = await call(app, owner.session, 'PATCH', url, { calendarEnabled: true })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().channel.calendarEnabled, true)
  assert.equal(res.json().channel.tasksEnabled, false)

  await call(app, owner.session, 'PATCH', url, { tasksEnabled: true })
  const after = await mine(member.session)
  assert.equal(after.calendarEnabled, true)
  assert.equal(after.tasksEnabled, true)

  await call(app, owner.session, 'PATCH', url, { calendarEnabled: false })
  assert.equal((await mine(member.session)).calendarEnabled, false)
})
