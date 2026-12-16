import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Sprint = { id: string; name: string; number: number; state: string; goal: string }
type Item = { id: string; sprintId: string | null; points: number | null; rank: number }

async function start(app: TestApp) {
  const people = await ownerAndMember(app)
  await call(app, people.owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    tasksEnabled: true,
  })
  const res = await call(
    app,
    people.owner.session,
    'POST',
    `/api/channels/${app.channelId}/projects`,
    {
      key: 'CUP',
      name: 'Tournament',
    },
  )
  const project = res.json().project as { id: string; statuses: { id: string }[] }
  return { ...people, project }
}

const newItem = async (app: TestApp, session: string, projectId: string, body: object) =>
  (await call(app, session, 'POST', `/api/projects/${projectId}/items`, body)).json().item as Item

test('admins plan sprints; anyone moves items in; one sprint runs at a time', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await start(app)
  const denied = await call(app, member.session, 'POST', `/api/projects/${project.id}/sprints`)
  assert.equal(denied.statusCode, 403)
  const one = (await call(app, owner.session, 'POST', `/api/projects/${project.id}/sprints`)).json()
    .sprint as Sprint
  const two = (await call(app, owner.session, 'POST', `/api/projects/${project.id}/sprints`)).json()
    .sprint as Sprint
  assert.deepEqual([one.name, two.name, one.state], ['Sprint 1', 'Sprint 2', 'planned'])

  const a = await newItem(app, member.session, project.id, { title: 'Book the server', points: 3 })
  const b = await newItem(app, member.session, project.id, { title: 'Prize list' })
  assert.equal(a.sprintId, null)
  assert.ok(b.rank > a.rank, 'new items go to the bottom')
  const moved = await call(app, member.session, 'PATCH', `/api/items/${a.id}`, {
    sprintId: one.id,
    rank: b.rank + 1,
    points: 5,
  })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.deepEqual(
    [moved.json().item.sprintId, moved.json().item.points, moved.json().item.rank],
    [one.id, 5, b.rank + 1],
  )

  const body = { goal: 'Ready for Saturday', startsOn: '2026-12-21', endsOn: '2026-12-31' }
  const bad = await call(app, owner.session, 'POST', `/api/sprints/${one.id}/start`, {
    ...body,
    endsOn: '2026-12-01',
  })
  assert.equal(bad.statusCode, 400)
  const started = await call(app, owner.session, 'POST', `/api/sprints/${one.id}/start`, body)
  assert.equal(started.statusCode, 200, started.body)
  assert.equal(started.json().sprint.state, 'active')
  const second = await call(app, owner.session, 'POST', `/api/sprints/${two.id}/start`, body)
  assert.equal(second.statusCode, 409)
  assert.equal(second.json().error.code, 'sprint_active')

  const list = (
    await call(app, member.session, 'GET', `/api/projects/${project.id}/sprints`)
  ).json()
  assert.deepEqual(
    list.sprints.map((sprint: Sprint) => sprint.name),
    ['Sprint 1', 'Sprint 2'],
    'active first',
  )
  assert.deepEqual(list.usual, {})
})

test('finishing moves unfinished items on; done ones stay; usual points follow', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await start(app)
  const sprint = (
    await call(app, owner.session, 'POST', `/api/projects/${project.id}/sprints`)
  ).json().sprint as Sprint
  const next = (
    await call(app, owner.session, 'POST', `/api/projects/${project.id}/sprints`)
  ).json().sprint as Sprint
  const done = project.statuses.at(-1)?.id
  const finished = await newItem(app, member.session, project.id, {
    title: 'Map pool',
    points: 4,
    sprintId: sprint.id,
    assigneeId: member.user.id,
  })
  await call(app, member.session, 'PATCH', `/api/items/${finished.id}`, { statusId: done })
  const open = await newItem(app, member.session, project.id, {
    title: 'Overlay',
    sprintId: sprint.id,
  })
  await call(app, owner.session, 'POST', `/api/sprints/${sprint.id}/start`, {
    startsOn: '2026-12-21',
    endsOn: '2026-12-31',
  })
  const res = await call(app, owner.session, 'POST', `/api/sprints/${sprint.id}/finish`, {
    moveTo: next.id,
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().moved, 1)
  const items = (await call(app, member.session, 'GET', `/api/projects/${project.id}/items`)).json()
    .items as Item[]
  const byId = new Map(items.map((item) => [item.id, item]))
  assert.equal(byId.get(finished.id)?.sprintId, sprint.id)
  assert.equal(byId.get(open.id)?.sprintId, next.id)

  const list = (
    await call(app, member.session, 'GET', `/api/projects/${project.id}/sprints`)
  ).json()
  assert.deepEqual(list.usual, { [member.user.id]: 4 })
  const into = await call(app, member.session, 'PATCH', `/api/items/${open.id}`, {
    sprintId: sprint.id,
  })
  assert.equal(into.statusCode, 400, 'no items into a done sprint')

  // Deleting a planned sprint puts its items back in the backlog.
  await call(app, owner.session, 'DELETE', `/api/sprints/${next.id}`)
  const after = (
    await call(app, member.session, 'GET', `/api/channels/${app.channelId}/items/CUP-2`)
  ).json().item as Item
  assert.equal(after.sprintId, null)
})

test('admins set a status limit', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await start(app)
  const status = project.statuses[1]?.id
  const denied = await call(app, member.session, 'PATCH', `/api/statuses/${status}`, {
    wipLimit: 3,
  })
  assert.equal(denied.statusCode, 403)
  const res = await call(app, owner.session, 'PATCH', `/api/statuses/${status}`, { wipLimit: 3 })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().project.statuses[1].wipLimit, 3)
  const cleared = await call(app, owner.session, 'PATCH', `/api/statuses/${status}`, {
    wipLimit: null,
  })
  assert.equal(cleared.json().project.statuses[1].wipLimit, null)
})
