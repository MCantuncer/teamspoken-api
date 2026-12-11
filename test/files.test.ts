import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildApp } from '../src/app.ts'
import { openDatabase } from '../src/db/database.ts'
import { sweepUnsentFiles } from '../src/files/purge.ts'
import { memoryStore } from '../src/files/store.ts'
import {
  as,
  call,
  createChannel,
  invite,
  join,
  loungeId,
  ownerAndMember,
  setup,
  testConfig,
} from './helpers.ts'

const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(64, 1)])
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 2)])
const HTML = Buffer.from('<html><script>alert(1)</script></html>')

function upload(
  app: Awaited<ReturnType<typeof setup>>,
  session: string,
  roomId: string,
  body: Buffer,
  type: string,
  query = '',
) {
  return app.inject({
    method: 'POST',
    url: `/api/rooms/${roomId}/files${query}`,
    ...as(session),
    headers: { 'content-type': type },
    payload: body,
  })
}

test('an image is uploaded, sent with a message, and read back by members only', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session, app.channelId)

  const features = await call(app, member.session, 'GET', '/api/features')
  assert.equal(features.json().files, true)

  const up = await upload(app, member.session, roomId, WEBP, 'image/webp', '?width=640&height=480')
  assert.equal(up.statusCode, 201, up.body)
  const { file } = up.json()
  assert.deepEqual(
    { kind: file.kind, mime: file.mime, size: file.size, width: file.width, height: file.height },
    { kind: 'image', mime: 'image/webp', size: WEBP.length, width: 640, height: 480 },
  )

  // Before it is sent, only the uploader can read it.
  assert.equal((await call(app, owner.session, 'GET', `/api/files/${file.id}`)).statusCode, 404)
  assert.equal((await call(app, member.session, 'GET', `/api/files/${file.id}`)).statusCode, 200)

  const sent = await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, {
    fileId: file.id,
  })
  assert.equal(sent.statusCode, 201, sent.body)
  assert.equal(sent.json().message.body, '')
  assert.equal(sent.json().message.file.id, file.id)

  const history = await call(app, owner.session, 'GET', `/api/rooms/${roomId}/messages`)
  assert.equal(history.json().messages[0].file.id, file.id)

  const read = await call(app, owner.session, 'GET', `/api/files/${file.id}`)
  assert.equal(read.statusCode, 200)
  assert.equal(read.headers['content-type'], 'image/webp')
  assert.equal(read.headers['x-content-type-options'], 'nosniff')
  assert.match(String(read.headers['content-security-policy']), /sandbox/)
  assert.deepEqual(read.rawPayload, WEBP)

  // Not twice, not by someone else.
  const again = await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, {
    fileId: file.id,
  })
  assert.equal(again.statusCode, 400)
  assert.equal(again.json().error.code, 'invalid_file')

  // Someone outside the channel sees nothing.
  const otherChannel = (await createChannel(app, owner.session, 'Elsewhere')).id
  const stranger = await join(app, await invite(app, owner.session, otherChannel), 'Stranger')
  assert.equal((await call(app, stranger.session, 'GET', `/api/files/${file.id}`)).statusCode, 404)
})

test('voice messages carry their length; wrong or disguised files are refused', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session, app.channelId)

  const voice = await upload(app, member.session, roomId, WEBM, 'audio/webm', '?durationMs=4200')
  assert.equal(voice.statusCode, 201, voice.body)
  assert.equal(voice.json().file.kind, 'audio')
  assert.equal(voice.json().file.durationMs, 4200)

  const html = await upload(app, member.session, roomId, HTML, 'text/html')
  assert.equal(html.statusCode, 415)
  const disguised = await upload(app, member.session, roomId, HTML, 'image/png')
  assert.equal(disguised.statusCode, 415)
  const tooBig = await upload(
    app,
    member.session,
    roomId,
    Buffer.concat([WEBM, Buffer.alloc(3 * 1024 * 1024)]),
    'audio/webm',
  )
  assert.equal(tooBig.statusCode, 413)

  // A file from another room cannot be sent here.
  const other = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/rooms`, {
    name: 'Other',
  })
  const otherId = other.json().room.id
  const elsewhere = await call(app, member.session, 'POST', `/api/rooms/${otherId}/messages`, {
    fileId: voice.json().file.id,
  })
  assert.equal(elsewhere.statusCode, 400)

  // An empty message with no file is still refused.
  assert.equal(
    (await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, { body: ' ' }))
      .statusCode,
    400,
  )
})

test('files go with their room, and unsent ones are swept; no storage means no uploads', async (t) => {
  const db = openDatabase(':memory:')
  const store = memoryStore()
  const app = await buildApp({ config: testConfig, db, logger: false, files: store })
  t.after(() => app.close())
  const ownerCode =
    db.prepare<[], { code: string }>('SELECT code FROM invites WHERE created_by IS NULL').get()
      ?.code ?? ''
  const owner = await join(app, ownerCode, 'Owner')
  const channelId = owner.channel.id as string
  const room = (
    await call(app, owner.session, 'POST', `/api/channels/${channelId}/rooms`, { name: 'Pics' })
  ).json().room
  const sentFile = (await upload(app as never, owner.session, room.id, WEBP, 'image/webp')).json()
    .file
  await call(app, owner.session, 'POST', `/api/rooms/${room.id}/messages`, { fileId: sentFile.id })
  await upload(app as never, owner.session, room.id, WEBP, 'image/webp')
  assert.equal(store.keys().length, 2)

  // An hour later, the unsent one goes.
  db.prepare('UPDATE files SET created_at = created_at - 3600001').run()
  await sweepUnsentFiles(app)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(store.keys(), [`rooms/${room.id}/${sentFile.id}`])

  await call(app, owner.session, 'DELETE', `/api/rooms/${room.id}`)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(store.keys(), [])

  const offDb = openDatabase(':memory:')
  const off = await buildApp({ config: testConfig, db: offDb, logger: false, files: null })
  t.after(() => off.close())
  const offCode =
    offDb.prepare<[], { code: string }>('SELECT code FROM invites WHERE created_by IS NULL').get()
      ?.code ?? ''
  const offOwner = await join(off, offCode, 'Owner')
  assert.equal((await call(off, offOwner.session, 'GET', '/api/features')).json().files, false)
  const offRoom = await loungeId(off as never, offOwner.session, offOwner.channel.id)
  const refused = await upload(off as never, offOwner.session, offRoom, WEBP, 'image/webp')
  assert.equal(refused.statusCode, 503)
  assert.equal(refused.json().error.code, 'files_off')
})

test('a deleted message takes its file with it; a timed-out member cannot upload', async (t) => {
  const db = openDatabase(':memory:')
  const store = memoryStore()
  const app = await buildApp({ config: testConfig, db, logger: false, files: store })
  t.after(() => app.close())
  const ownerCode =
    db.prepare<[], { code: string }>('SELECT code FROM invites WHERE created_by IS NULL').get()
      ?.code ?? ''
  const owner = await join(app, ownerCode, 'Owner')
  const channelId = owner.channel.id as string
  const member = await join(app, await invite(app, owner.session, channelId), 'Member')
  const roomId = await loungeId(app as never, owner.session, channelId)

  const file = (await upload(app as never, member.session, roomId, WEBP, 'image/webp')).json().file
  const message = (
    await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, { fileId: file.id })
  ).json().message
  assert.equal(store.keys().length, 1)
  const removed = await call(app, owner.session, 'DELETE', `/api/messages/${message.id}`)
  assert.equal(removed.statusCode, 200)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(store.keys(), [])
  assert.equal((await call(app, owner.session, 'GET', `/api/files/${file.id}`)).statusCode, 404)

  await call(
    app,
    owner.session,
    'POST',
    `/api/channels/${channelId}/members/${member.user.id}/time-out`,
    {
      minutes: 10,
    },
  )
  const refused = await upload(app as never, member.session, roomId, WEBP, 'image/webp')
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().error.code, 'timed_out')

  // Removing the account takes its uploads from storage too.
  await call(
    app,
    owner.session,
    'POST',
    `/api/channels/${channelId}/members/${member.user.id}/time-out`,
    {
      minutes: null,
    },
  )
  await upload(app as never, member.session, roomId, WEBP, 'image/webp')
  assert.equal(store.keys().length, 1)
  await call(app, owner.session, 'DELETE', `/api/admin/users/${member.user.id}`)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(store.keys(), [])
})

test('daily and per-person limits refuse an upload before it reaches storage', async (t) => {
  const app = await setup(t, { FILES_DAILY_UPLOADS: 3, FILES_USER_MAX_MB: 1 })
  const { owner, member } = await ownerAndMember(app)
  const roomId = await loungeId(app, owner.session, app.channelId)
  const stored = () => (app.files as ReturnType<typeof memoryStore>).keys().length

  for (let i = 0; i < 3; i++) {
    const up = await upload(app, member.session, roomId, WEBP, 'image/webp')
    assert.equal(up.statusCode, 201, up.body)
  }
  const fourth = await upload(app, member.session, roomId, WEBP, 'image/webp')
  assert.equal(fourth.statusCode, 429)
  assert.equal(fourth.json().error.code, 'daily_limit')
  assert.equal(stored(), 3)

  // Someone else has their own day, and their own share of the space.
  const big = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(600 * 1024, 1)])
  assert.equal((await upload(app, owner.session, roomId, big, 'image/webp')).statusCode, 201)
  const over = await upload(app, owner.session, roomId, big, 'image/webp')
  assert.equal(over.statusCode, 507)
  assert.equal(over.json().error.code, 'user_storage_full')
  assert.equal(stored(), 4)
})
