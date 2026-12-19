import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  as,
  call,
  confirmEmail,
  createChannel,
  invite,
  join,
  ownerAndMember,
  setup,
  type TestApp,
} from './helpers.ts'

type Comment = {
  id: string
  parentId: string | null
  body: string
  mentions: string[]
  files: { id: string }[]
  removed: boolean
  editedAt: string | null
}
type Ask = {
  id: string
  userId: string
  askerId: string
  answerId: string | null
  answeredAt: string | null
}
type Activity = {
  comments: Comment[]
  asks: Ask[]
  history: { field: string; before: string | null; after: string | null; actorId: string }[]
  followers: string[]
}
type InboxItem = {
  kind: string
  itemId: string | null
  actorId: string
  data: Record<string, string>
}

const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(64, 1)])
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 2)])

/** Owner, member and a third person, Tasks on, a project and one item the owner reported. */
async function withItem(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const project = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
      key: 'ATL',
      name: 'Atlas',
    })
  ).json().project
  const item = (
    await call(app, owner.session, 'POST', `/api/projects/${project.id}/items`, {
      title: 'Safari export crash',
    })
  ).json().item
  return { owner, member, third, project, item }
}

const activity = async (app: TestApp, session: string, itemId: string) =>
  (await call(app, session, 'GET', `/api/items/${itemId}/activity`)).json() as Activity

const inbox = async (app: TestApp, session: string) =>
  (await call(app, session, 'GET', '/api/me/inbox')).json().items as InboxItem[]

const comment = (app: TestApp, session: string, itemId: string, body: object) =>
  call(app, session, 'POST', `/api/items/${itemId}/comments`, body)

test('comments with one level of replies; the reporter follows and hears of them', async (t) => {
  const app = await setup(t)
  const { owner, member, item } = await withItem(app)

  const first = await comment(app, member.session, item.id, { body: 'Happens on Safari 18.' })
  assert.equal(first.statusCode, 201, first.body)
  const parent = first.json().comment as Comment
  const reply = (
    await comment(app, owner.session, item.id, { body: 'On it.', parentId: parent.id })
  ).json().comment as Comment
  assert.equal(reply.parentId, parent.id)
  // A reply to a reply joins the same thread.
  const deeper = (
    await comment(app, member.session, item.id, { body: 'Thanks', parentId: reply.id })
  ).json().comment as Comment
  assert.equal(deeper.parentId, parent.id)

  const seen = await activity(app, owner.session, item.id)
  assert.equal(seen.comments.length, 3)
  assert.deepEqual(seen.followers.sort(), [owner.user.id, member.user.id].sort())

  const kinds = (await inbox(app, owner.session)).map((each) => each.kind)
  assert.deepEqual(kinds, ['task.commented', 'task.commented'])
  const told = (await inbox(app, owner.session))[0]
  assert.equal(told?.itemId, item.id)
  assert.equal(told?.data.key, 'ATL-1')
  assert.equal(told?.data.excerpt, 'Thanks')

  const empty = await comment(app, member.session, item.id, { body: '  ' })
  assert.equal(empty.statusCode, 400)
})

test('asking for input names someone, waits, and closes when they answer', async (t) => {
  const app = await setup(t)
  const { owner, member, third, item } = await withItem(app)

  const nobody = await comment(app, owner.session, item.id, { body: 'Anyone?', ask: true })
  assert.equal(nobody.json().error.code, 'no_one_to_ask')

  const asked = await comment(app, owner.session, item.id, {
    body: `<@${member.user.id}> can you try it on an iPad? cc <@${third.user.id}>`,
    ask: true,
  })
  assert.equal(asked.statusCode, 201, asked.body)
  let seen = await activity(app, owner.session, item.id)
  assert.deepEqual(
    seen.asks.map((ask) => ask.userId).sort(),
    [member.user.id, third.user.id].sort(),
  )
  assert.ok(seen.asks.every((ask) => ask.answeredAt === null))
  // Named people follow, and hear that they were asked.
  assert.ok(seen.followers.includes(third.user.id))
  assert.equal((await inbox(app, member.session))[0]?.kind, 'task.asked')

  const answer = (
    await comment(app, member.session, item.id, { body: 'Works on my iPad Air.' })
  ).json().comment as Comment
  seen = await activity(app, owner.session, item.id)
  const mine = seen.asks.find((ask) => ask.userId === member.user.id)
  assert.equal(mine?.answerId, answer.id)
  assert.ok(mine?.answeredAt)
  const theirs = seen.asks.find((ask) => ask.userId === third.user.id)
  assert.equal(theirs?.answeredAt, null)
  assert.equal((await inbox(app, owner.session))[0]?.kind, 'task.answered')

  // An ask settled elsewhere is closed by who asked or was asked, not by others.
  const byMember = await call(app, member.session, 'POST', `/api/asks/${theirs?.id}/close`)
  assert.equal(byMember.statusCode, 403)
  const byThird = await call(app, third.session, 'POST', `/api/asks/${theirs?.id}/close`)
  assert.equal(byThird.statusCode, 200)
  assert.ok(byThird.json().ask.answeredAt)
})

test('editing and removing comments; a removed parent keeps its place for replies', async (t) => {
  const app = await setup(t)
  const { owner, member, item } = await withItem(app)
  const parent = (await comment(app, member.session, item.id, { body: 'Frist' })).json()
    .comment as Comment
  const byOther = await call(app, owner.session, 'PATCH', `/api/comments/${parent.id}`, {
    body: 'First',
  })
  assert.equal(byOther.statusCode, 403)
  const edited = await call(app, member.session, 'PATCH', `/api/comments/${parent.id}`, {
    body: 'First',
  })
  assert.equal(edited.json().comment.body, 'First')
  assert.ok(edited.json().comment.editedAt)

  await comment(app, owner.session, item.id, { body: 'A reply', parentId: parent.id })
  const lone = (await comment(app, member.session, item.id, { body: 'Lone' })).json()
    .comment as Comment

  // The admin may remove anyone's comment.
  assert.equal(
    (await call(app, owner.session, 'DELETE', `/api/comments/${parent.id}`)).statusCode,
    200,
  )
  assert.equal(
    (await call(app, member.session, 'DELETE', `/api/comments/${lone.id}`)).statusCode,
    200,
  )
  const seen = await activity(app, owner.session, item.id)
  assert.equal(seen.comments.length, 2)
  const kept = seen.comments.find((each) => each.id === parent.id)
  assert.equal(kept?.removed, true)
  assert.equal(kept?.body, '')
})

test('follow and unfollow; moves and assignments reach the Inbox; history keeps changes', async (t) => {
  const app = await setup(t)
  const { owner, member, third, project, item } = await withItem(app)

  const followed = await call(app, third.session, 'PUT', `/api/items/${item.id}/follow`)
  assert.ok(followed.json().followers.includes(third.user.id))

  const inProgress = project.statuses[1].id
  await call(app, owner.session, 'PATCH', `/api/items/${item.id}`, {
    statusId: inProgress,
    assigneeId: member.user.id,
    priority: 'high',
  })
  const thirds = await inbox(app, third.session)
  assert.equal(thirds[0]?.kind, 'task.moved')
  assert.equal(thirds[0]?.data.from, 'To do')
  assert.equal(thirds[0]?.data.to, 'In progress')
  const members = (await inbox(app, member.session)).map((each) => each.kind).sort()
  assert.deepEqual(members, ['task.assigned', 'task.moved'], 'the assignee follows too')

  const seen = await activity(app, owner.session, item.id)
  assert.deepEqual(
    seen.history.map((entry) => [entry.field, entry.before, entry.after]),
    [
      ['created', null, null],
      ['status', 'To do', 'In progress'],
      ['assignee', null, member.user.id],
      ['priority', 'medium', 'high'],
    ],
  )

  const unfollowed = await call(app, third.session, 'DELETE', `/api/items/${item.id}/follow`)
  assert.ok(!unfollowed.json().followers.includes(third.user.id))
  await call(app, owner.session, 'PATCH', `/api/items/${item.id}`, {
    statusId: project.statuses[2].id,
  })
  assert.equal((await inbox(app, third.session)).length, 1, 'no more news once unfollowed')
})

test('images on comments: uploaded to the item, taken by a comment, read by members only', async (t) => {
  const app = await setup(t)
  const { owner, member, item } = await withItem(app)
  const upload = (session: string, body: Buffer, type: string) =>
    app.inject({
      method: 'POST',
      url: `/api/items/${item.id}/files?width=320&height=200`,
      ...as(session),
      headers: { 'content-type': type },
      payload: body,
    })
  const voice = await upload(member.session, WEBM, 'audio/webm')
  assert.equal(voice.statusCode, 415, 'only images on tasks')
  const res = await upload(member.session, WEBP, 'image/webp')
  assert.equal(res.statusCode, 201, res.body)
  const file = res.json().file
  assert.equal(file.width, 320)

  // Until a comment takes it, only its uploader can read it, and only they can attach it.
  assert.equal(
    (await call(app, owner.session, 'GET', `/api/task-files/${file.id}`)).statusCode,
    404,
  )
  const stolen = await comment(app, owner.session, item.id, { fileIds: [file.id] })
  assert.equal(stolen.json().error.code, 'bad_file')

  const withImage = await comment(app, member.session, item.id, { fileIds: [file.id] })
  assert.equal(withImage.statusCode, 201, withImage.body)
  assert.equal(withImage.json().comment.files[0].id, file.id)
  const read = await call(app, owner.session, 'GET', `/api/task-files/${file.id}`)
  assert.equal(read.statusCode, 200)
  assert.equal(read.headers['content-type'], 'image/webp')

  // Someone from another channel learns nothing.
  confirmEmail(app, owner.session)
  const other = await createChannel(app, owner.session, 'Other')
  const stranger = await join(app, await invite(app, owner.session, other.id), 'Stranger')
  assert.equal(
    (await call(app, stranger.session, 'GET', `/api/task-files/${file.id}`)).statusCode,
    404,
  )
})
