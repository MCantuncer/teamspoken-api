import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  call,
  createChannel,
  invite,
  join,
  loungeId,
  ownerAndMember,
  setup,
  type TestApp,
} from './helpers.ts'

type Item = {
  id: string
  key: string
  sourceMessageId: string | null
  sourceRoomId: string | null
  meetingId: string | null
  dueOn: string | null
}

/** Owner and member, Tasks and Calendar on, a project, and a message in the lounge. */
async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    tasksEnabled: true,
    calendarEnabled: true,
  })
  const project = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
      key: 'ATL',
      name: 'Atlas',
    })
  ).json().project
  const roomId = await loungeId(app, owner.session, app.channelId)
  const message = (
    await call(app, member.session, 'POST', `/api/rooms/${roomId}/messages`, {
      body: 'The invite link still works after invites are turned off.',
    })
  ).json().message
  return { owner, member, project, roomId, message }
}

const create = (app: TestApp, session: string, projectId: string, body: object) =>
  call(app, session, 'POST', `/api/projects/${projectId}/items`, body)

test('a task made from a message links back, and the room lists it for its messages', async (t) => {
  const app = await setup(t)
  const { owner, member, project, roomId, message } = await ready(app)

  const res = await create(app, owner.session, project.id, {
    title: 'Close invite link when invites are off',
    sourceMessageId: message.id,
  })
  assert.equal(res.statusCode, 201, res.body)
  const item = res.json().item as Item
  assert.equal(item.sourceMessageId, message.id)
  assert.equal(item.sourceRoomId, roomId)
  assert.equal(item.meetingId, null)

  const listed = await call(app, member.session, 'GET', `/api/rooms/${roomId}/tasks`)
  assert.deepEqual(
    listed.json().items.map((each: Item) => each.key),
    ['ATL-1'],
  )
})

test('only messages of the same channel can become its tasks', async (t) => {
  const app = await setup(t)
  const { owner, project } = await ready(app)
  const other = await createChannel(app, owner.session, 'Other')
  const otherRoom = await loungeId(app, owner.session, other.id)
  const elsewhere = (
    await call(app, owner.session, 'POST', `/api/rooms/${otherRoom}/messages`, { body: 'Hi' })
  ).json().message
  const res = await create(app, owner.session, project.id, {
    title: 'Nope',
    sourceMessageId: elsewhere.id,
  })
  assert.equal(res.json().error.code, 'bad_message')
})

test('items go on a meeting of the channel and show on it', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await ready(app)
  const meeting = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/meetings`, {
      title: 'Sprint review',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 86_400_000 + 1_800_000).toISOString(),
    })
  ).json().meeting
  const made = (
    await create(app, member.session, project.id, { title: 'Progress bar', meetingId: meeting.id })
  ).json().item as Item
  assert.equal(made.meetingId, meeting.id)
  const other = (await create(app, member.session, project.id, { title: 'Later' })).json()
    .item as Item
  const moved = await call(app, member.session, 'PATCH', `/api/items/${other.id}`, {
    meetingId: meeting.id,
  })
  assert.equal(moved.json().item.meetingId, meeting.id)
  const bad = await call(app, member.session, 'PATCH', `/api/items/${other.id}`, {
    meetingId: 'nope',
  })
  assert.equal(bad.json().error.code, 'bad_meeting')

  const tasks = await call(app, owner.session, 'GET', `/api/meetings/${meeting.id}/tasks`)
  assert.equal(tasks.json().items.length, 2)
})

test('due items: mine across channels, and a channel’s for its Calendar', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await ready(app)
  await create(app, owner.session, project.id, {
    title: 'Due Thursday',
    assigneeId: member.user.id,
    dueOn: '2026-12-17',
  })
  await create(app, owner.session, project.id, {
    title: 'Owner’s',
    assigneeId: owner.user.id,
    dueOn: '2026-12-18',
  })
  await create(app, owner.session, project.id, {
    title: 'Next year',
    assigneeId: member.user.id,
    dueOn: '2027-03-01',
  })

  const mine = await call(
    app,
    member.session,
    'GET',
    '/api/me/items/due?from=2026-12-14&to=2026-12-20',
  )
  assert.deepEqual(
    mine.json().items.map((each: Item) => each.dueOn),
    ['2026-12-17'],
  )
  const channel = await call(
    app,
    member.session,
    'GET',
    `/api/channels/${app.channelId}/items/due?from=2026-12-14&to=2026-12-20`,
  )
  assert.equal(channel.json().items.length, 2)
  const tooLong = await call(
    app,
    member.session,
    'GET',
    '/api/me/items/due?from=2026-01-01&to=2026-12-31',
  )
  assert.equal(tooLong.statusCode, 400)

  // A stranger learns nothing about the channel's items.
  const stranger = await join(
    app,
    await invite(app, owner.session, (await createChannel(app, owner.session, 'X')).id),
    'Stranger',
  )
  const hidden = await call(
    app,
    stranger.session,
    'GET',
    `/api/channels/${app.channelId}/items/due?from=2026-12-14&to=2026-12-20`,
  )
  assert.equal(hidden.statusCode, 404)
})
