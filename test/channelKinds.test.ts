import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, confirmEmail, ownerAndMember, setup } from './helpers.ts'

type Channel = {
  id: string
  kind: string
  invitePolicy: string
  calendarEnabled: boolean
  tasksEnabled: boolean
  funEnabled: boolean
  role: string
}

test('a new channel starts with its kind’s settings', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  confirmEmail(app, member.session)
  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })
  const make = async (body: object) => {
    const res = await call(app, member.session, 'POST', '/api/channels', { name: 'Crew', ...body })
    assert.equal(res.statusCode, 201, res.body)
    return res.json().channel as Channel
  }
  const work = await make({ kind: 'work' })
  assert.deepEqual(
    [work.kind, work.invitePolicy, work.calendarEnabled, work.tasksEnabled, work.funEnabled],
    ['work', 'admins', true, true, false],
  )
  const friends = await make({ kind: 'friends' })
  assert.deepEqual(
    [
      friends.kind,
      friends.invitePolicy,
      friends.calendarEnabled,
      friends.tasksEnabled,
      friends.funEnabled,
    ],
    ['friends', 'everyone', true, false, true],
  )
  // Without a kind (an older app): Friends, with the settings channels had before.
  const plain = await make({})
  assert.deepEqual(
    [plain.kind, plain.invitePolicy, plain.calendarEnabled, plain.tasksEnabled, plain.funEnabled],
    ['friends', 'admins', false, false, true],
  )
  const bad = await call(app, member.session, 'POST', '/api/channels', { name: 'X', kind: 'club' })
  assert.equal(bad.statusCode, 400)
})

test('only the owner changes the kind; admins switch the rest', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
    {
      role: 'admin',
    },
  )
  const denied = await call(app, member.session, 'PATCH', `/api/channels/${app.channelId}`, {
    kind: 'work',
  })
  assert.equal(denied.statusCode, 403)
  const fun = await call(app, member.session, 'PATCH', `/api/channels/${app.channelId}`, {
    funEnabled: false,
  })
  assert.equal(fun.json().channel.funEnabled, false)
  const res = await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    kind: 'work',
  })
  assert.equal(res.statusCode, 200, res.body)
  const channel = res.json().channel as Channel
  assert.equal(channel.kind, 'work')
  assert.equal(channel.tasksEnabled, false, 'other settings stay as they were')
})
