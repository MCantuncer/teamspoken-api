import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, invite, join, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Status = { id: string; name: string; category: string; icon: string }
type Project = { id: string; key: string; name: string; statuses: Status[] }
type Item = {
  id: string
  key: string
  number: number
  type: string
  title: string
  statusId: string
  priority: string
  assigneeId: string | null
  reporterId: string | null
  dueOn: string | null
  statusAt: string
}

async function tasksOn(app: TestApp) {
  const people = await ownerAndMember(app)
  await call(app, people.owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    tasksEnabled: true,
  })
  return people
}

async function project(app: TestApp, session: string, key = 'atl', name = 'Atlas app') {
  const res = await call(app, session, 'POST', `/api/channels/${app.channelId}/projects`, {
    key,
    name,
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().project as Project
}

async function item(app: TestApp, session: string, projectId: string, body: object) {
  const res = await call(app, session, 'POST', `/api/projects/${projectId}/items`, body)
  assert.equal(res.statusCode, 201, res.body)
  return res.json().item as Item
}

test('admins make projects with a key and the default flow; members do not', async (t) => {
  const app = await setup(t)
  const { owner, member } = await tasksOn(app)
  const made = await project(app, owner.session)
  assert.equal(made.key, 'ATL', 'keys are capitals')
  assert.deepEqual(
    made.statuses.map((status) => [status.name, status.category, status.icon]),
    [
      ['To do', 'todo', 'target'],
      ['In progress', 'doing', 'pulse'],
      ['In review', 'doing', 'eye'],
      ['Done', 'done', 'check'],
    ],
  )
  const again = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
    key: 'ATL',
    name: 'Other',
  })
  assert.equal(again.json().error.code, 'key_taken')
  const bad = await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
    key: '1X',
    name: 'Bad',
  })
  assert.equal(bad.statusCode, 400)
  const byMember = await call(
    app,
    member.session,
    'POST',
    `/api/channels/${app.channelId}/projects`,
    {
      key: 'MEM',
      name: 'Mine',
    },
  )
  assert.equal(byMember.statusCode, 403)
  const list = await call(app, member.session, 'GET', `/api/channels/${app.channelId}/projects`)
  assert.equal(list.json().projects.length, 1)
})

test('Tasks off: nothing to read or write', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  const res = await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/projects`)
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().error.code, 'tasks_off')
})

test('anyone in the channel creates items, numbered in order, in the first status', async (t) => {
  const app = await setup(t)
  const { owner, member } = await tasksOn(app)
  const made = await project(app, owner.session)
  const first = await item(app, member.session, made.id, {
    title: 'Safari export crash',
    type: 'bug',
  })
  const second = await item(app, owner.session, made.id, {
    title: 'Welcome screen',
    priority: 'high',
    assigneeId: member.user.id,
    dueOn: '2026-12-18',
  })
  assert.equal(first.key, 'ATL-1')
  assert.equal(first.type, 'bug')
  assert.equal(first.priority, 'medium')
  assert.equal(first.statusId, made.statuses[0]?.id)
  assert.equal(first.reporterId, member.user.id)
  assert.equal(second.key, 'ATL-2')
  assert.equal(second.assigneeId, member.user.id)
  assert.equal(second.dueOn, '2026-12-18')

  const list = await call(app, member.session, 'GET', `/api/projects/${made.id}/items`)
  assert.deepEqual(
    (list.json().items as Item[]).map((each) => each.key),
    ['ATL-2', 'ATL-1'],
  )
  const byKey = await call(app, member.session, 'GET', `/api/channels/${app.channelId}/items/atl-1`)
  assert.equal(byKey.json().item.id, first.id)
  const missing = await call(
    app,
    member.session,
    'GET',
    `/api/channels/${app.channelId}/items/ATL-9`,
  )
  assert.equal(missing.statusCode, 404)
})

test('items move through the flow; status and assignee are checked', async (t) => {
  const app = await setup(t)
  const { owner, member } = await tasksOn(app)
  const made = await project(app, owner.session)
  const outsider = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  const one = await item(app, member.session, made.id, { title: 'Room order by drag' })
  const doing = made.statuses[1]?.id
  const moved = await call(app, outsider.session, 'PATCH', `/api/items/${one.id}`, {
    statusId: doing,
    priority: 'highest',
  })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().item.statusId, doing)
  assert.ok(moved.json().item.statusAt >= one.statusAt)
  const renamed = await call(app, member.session, 'PATCH', `/api/items/${one.id}`, {
    title: 'Rooms by drag',
  })
  assert.equal(
    renamed.json().item.statusAt,
    moved.json().item.statusAt,
    'a rename does not move it',
  )

  const other = await project(app, owner.session, 'WEB', 'Website')
  const wrong = await call(app, member.session, 'PATCH', `/api/items/${one.id}`, {
    statusId: other.statuses[0]?.id,
  })
  assert.equal(wrong.json().error.code, 'bad_status')
  const stranger = await call(app, member.session, 'PATCH', `/api/items/${one.id}`, {
    assigneeId: 'nobody',
  })
  assert.equal(stranger.json().error.code, 'bad_assignee')
  const cleared = await call(app, member.session, 'PATCH', `/api/items/${one.id}`, { dueOn: null })
  assert.equal(cleared.json().item.dueOn, null)
})

test('a new key renames the items; deleting is for the reporter and admins', async (t) => {
  const app = await setup(t)
  const { owner, member } = await tasksOn(app)
  const made = await project(app, owner.session)
  const outsider = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  const one = await item(app, member.session, made.id, { title: 'Toast cut at 30 characters' })
  await call(app, owner.session, 'PATCH', `/api/projects/${made.id}`, { key: 'SPK' })
  const read = await call(app, member.session, 'GET', `/api/channels/${app.channelId}/items/SPK-1`)
  assert.equal(read.json().item.id, one.id)

  const notTheirs = await call(app, outsider.session, 'DELETE', `/api/items/${one.id}`)
  assert.equal(notTheirs.statusCode, 403)
  const theirs = await call(app, member.session, 'DELETE', `/api/items/${one.id}`)
  assert.equal(theirs.statusCode, 200)
  // Numbers are never handed out twice.
  const next = await item(app, member.session, made.id, { title: 'Next' })
  assert.equal(next.key, 'SPK-2')

  const gone = await call(app, owner.session, 'DELETE', `/api/projects/${made.id}`)
  assert.equal(gone.statusCode, 200)
  const after = await call(app, member.session, 'GET', `/api/projects/${made.id}/items`)
  assert.equal(after.statusCode, 404)
})
