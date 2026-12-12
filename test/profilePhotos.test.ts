import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  as,
  call,
  createChannel,
  invite,
  join,
  ownerAndMember,
  setup,
  type TestApp,
} from './helpers.ts'

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 3),
])
const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(64, 1)])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 1)])

const putPhoto = (app: TestApp, session: string, body: Buffer, type: string) =>
  app.inject({
    method: 'PUT',
    url: '/api/me/avatar',
    ...as(session),
    headers: { 'content-type': type },
    payload: body,
  })

const photoKeys = (app: TestApp) =>
  (app.files as unknown as { keys(): string[] }).keys().filter((key) => key.startsWith('avatars/'))

const settle = () => new Promise((done) => setTimeout(done, 10))

test('a new account has no photo and the first portrait light', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  assert.equal(member.user.avatarUrl, null)
  assert.equal(member.user.avatarSeed, 0)
})

test('people upload a photo; channel mates see it, strangers do not; removing it goes back to the tile', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)

  assert.equal((await putPhoto(app, member.session, GIF, 'image/gif')).statusCode, 415)
  assert.equal((await putPhoto(app, member.session, PNG, 'image/webp')).statusCode, 415)
  const big = Buffer.concat([PNG, Buffer.alloc(600 * 1024)])
  assert.equal((await putPhoto(app, member.session, big, 'image/png')).statusCode, 413)

  const first = await putPhoto(app, member.session, PNG, 'image/png')
  assert.equal(first.statusCode, 200, first.body)
  const firstUrl: string = first.json().user.avatarUrl
  assert.match(firstUrl, new RegExp(`^/api/users/${member.user.id}/avatar\\?v=`))

  // The owner shares a channel with the member and sees the photo in the member list.
  const { members } = (
    await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/members`)
  ).json()
  assert.equal(members.find((m: { id: string }) => m.id === member.user.id).avatarUrl, firstUrl)
  const read = await call(app, owner.session, 'GET', firstUrl)
  assert.equal(read.statusCode, 200)
  assert.equal(read.headers['content-type'], 'image/png')
  assert.equal(read.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(read.rawPayload, PNG)

  // Someone in another channel only (not with the member) gets nothing.
  const other = await createChannel(app, owner.session, 'Elsewhere')
  const stranger = await join(app, await invite(app, owner.session, other.id), 'Stranger')
  assert.equal((await call(app, stranger.session, 'GET', firstUrl)).statusCode, 404)
  assert.equal((await call(app, null, 'GET', firstUrl)).statusCode, 401)

  // A new photo gets a new address, and the old bytes leave storage.
  const second = await putPhoto(app, member.session, WEBP, 'image/webp')
  assert.notEqual(second.json().user.avatarUrl, firstUrl)
  await settle()
  assert.equal(photoKeys(app).length, 1)
  assert.match(photoKeys(app)[0] ?? '', /\.webp$/)

  const removed = await call(app, member.session, 'DELETE', '/api/me/avatar')
  assert.equal(removed.json().user.avatarUrl, null)
  await settle()
  assert.equal(photoKeys(app).length, 0)
  assert.equal((await call(app, owner.session, 'GET', firstUrl)).statusCode, 404)
})

test('shuffle stores another portrait light; values are checked', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  assert.equal(
    (await call(app, member.session, 'PATCH', '/api/me', { avatarSeed: -1 })).statusCode,
    400,
  )
  assert.equal(
    (await call(app, member.session, 'PATCH', '/api/me', { avatarSeed: 1.5 })).statusCode,
    400,
  )
  const res = await call(app, member.session, 'PATCH', '/api/me', { avatarSeed: 4242 })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().user.avatarSeed, 4242)
  assert.equal((await call(app, member.session, 'GET', '/api/me')).json().user.avatarSeed, 4242)
})

test('an account on hold cannot upload, and its photo is hidden except from site admins', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  const url: string = (await putPhoto(app, member.session, PNG, 'image/png')).json().user.avatarUrl

  const hold = await call(app, owner.session, 'POST', `/api/admin/users/${member.user.id}/hold`, {
    onHold: true,
  })
  assert.equal(hold.statusCode, 200, hold.body)
  assert.equal(hold.json().user.avatarUrl, url, 'admins still see it')

  const blocked = await putPhoto(app, member.session, WEBP, 'image/webp')
  assert.equal(blocked.statusCode, 403)
  assert.equal(blocked.json().error.code, 'on_hold')

  const { members } = (
    await call(app, third.session, 'GET', `/api/channels/${app.channelId}/members`)
  ).json()
  assert.equal(members.find((m: { id: string }) => m.id === member.user.id).avatarUrl, null)
  assert.equal((await call(app, third.session, 'GET', url)).statusCode, 404)
  assert.equal((await call(app, owner.session, 'GET', url)).statusCode, 200)

  // An admin takes the photo down; it is gone for good, and the person may upload again later.
  const down = await call(app, owner.session, 'DELETE', `/api/admin/users/${member.user.id}/avatar`)
  assert.equal(down.statusCode, 200, down.body)
  assert.equal(down.json().user.avatarUrl, null)
  await settle()
  assert.equal(photoKeys(app).length, 0)
  assert.equal(
    (await call(app, member.session, 'DELETE', `/api/admin/users/${owner.user.id}/avatar`))
      .statusCode,
    404,
  )
})

test('removing an account takes its photo out of storage', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  await putPhoto(app, member.session, PNG, 'image/png')
  assert.equal(photoKeys(app).length, 1)
  await call(app, owner.session, 'DELETE', `/api/admin/users/${member.user.id}`)
  await settle()
  assert.equal(photoKeys(app).length, 0)
})
