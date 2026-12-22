import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Status = {
  id: string
  name: string
  category: string
  icon: string
  wipLimit: number | null
  moves: string[]
}
type Project = { id: string; statuses: Status[] }

async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const { project } = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
      key: 'ATL',
      name: 'Atlas',
    })
  ).json() as { project: Project }
  const make = async (title: string) =>
    (await call(app, member.session, 'POST', `/api/projects/${project.id}/items`, { title })).json()
      .item as {
      id: string
      statusId: string
    }
  const save = (session: string, body: object) =>
    call(app, session, 'PUT', `/api/projects/${project.id}/flow`, body)
  const as = (status: Status) => ({
    ref: status.id,
    name: status.name,
    category: status.category,
    icon: status.icon,
    wipLimit: status.wipLimit,
    moves: status.moves,
  })
  return { owner, member, project, make, save, as }
}

test('an admin publishes a flow: new statuses, order, marks, limits and moves', async (t) => {
  const app = await setup(t)
  const { owner, member, project, save, as } = await ready(app)
  const [todo, doing, review, done] = project.statuses as [Status, Status, Status, Status]
  const flow = {
    statuses: [
      as(todo),
      { ...as(doing), moves: [review.id, todo.id] },
      { ...as(review), moves: ['new-review-2', doing.id] },
      {
        ref: 'new-review-2',
        name: 'In review 2',
        category: 'doing',
        icon: 'eye',
        wipLimit: 3,
        moves: ['new-test'],
      },
      {
        ref: 'new-test',
        name: 'In test',
        category: 'doing',
        icon: 'flask',
        wipLimit: null,
        moves: [done.id, doing.id],
      },
      as(done),
    ],
  }
  assert.equal((await save(member.session, flow)).statusCode, 403)
  const res = await save(owner.session, flow)
  assert.equal(res.statusCode, 200, res.body)
  const saved = res.json().project as Project
  assert.deepEqual(
    saved.statuses.map((each) => each.name),
    ['To do', 'In progress', 'In review', 'In review 2', 'In test', 'Done'],
  )
  const test2 = saved.statuses[4] as Status
  assert.equal(test2.icon, 'flask')
  assert.deepEqual(saved.statuses[3]?.moves, [test2.id])
  assert.equal(saved.statuses[3]?.wipLimit, 3)
  assert.deepEqual(saved.statuses[0]?.moves, [])
})

test('a move the flow does not allow is refused', async (t) => {
  const app = await setup(t)
  const { owner, member, project, make, save, as } = await ready(app)
  const [todo, doing, review, done] = project.statuses as [Status, Status, Status, Status]
  await save(owner.session, {
    statuses: [{ ...as(todo), moves: [doing.id] }, as(doing), as(review), as(done)],
  })
  const item = await make('Phone layout')
  const skip = await call(app, member.session, 'PATCH', `/api/items/${item.id}`, {
    statusId: done.id,
  })
  assert.equal(skip.statusCode, 409)
  assert.equal(skip.json().error.code, 'move_not_allowed')
  const step = await call(app, member.session, 'PATCH', `/api/items/${item.id}`, {
    statusId: doing.id,
  })
  assert.equal(step.statusCode, 200)
  // In progress moves anywhere: no moves listed.
  assert.equal(
    (await call(app, member.session, 'PATCH', `/api/items/${item.id}`, { statusId: done.id }))
      .statusCode,
    200,
  )
})

test('taking a status out moves its items where the admin says, with history', async (t) => {
  const app = await setup(t)
  const { owner, member, project, make, save, as } = await ready(app)
  const [todo, doing, review, done] = project.statuses as [Status, Status, Status, Status]
  const item = await make('Copy')
  await call(app, member.session, 'PATCH', `/api/items/${item.id}`, { statusId: review.id })
  const without = { statuses: [as(todo), as(doing), as(done)] }
  const missing = await save(owner.session, without)
  assert.equal(missing.statusCode, 400)
  assert.equal(missing.json().error.code, 'bad_flow')
  const res = await save(owner.session, { ...without, moveItems: { [review.id]: doing.id } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().moved, 1)
  const now = (await call(app, member.session, 'GET', `/api/items/${item.id}/activity`)).json()
    .history as {
    field: string
    before: string
    after: string
  }[]
  assert.ok(
    now.some(
      (each) =>
        each.field === 'status' && each.before === 'In review' && each.after === 'In progress',
    ),
  )
})

test('a flow that cannot work is refused', async (t) => {
  const app = await setup(t)
  const { owner, project, save, as } = await ready(app)
  const [todo, doing, review, done] = project.statuses as [Status, Status, Status, Status]
  const bad = [
    { statuses: [as(doing), as(todo), as(review), as(done)] },
    { statuses: [as(todo), as(doing), as(review)], moveItems: {} },
    { statuses: [as(todo), { ...as(doing), name: 'To do' }, as(review), as(done)] },
    { statuses: [as(todo), { ...as(doing), moves: ['nowhere'] }, as(review), as(done)] },
    { statuses: [as(todo), { ...as(doing), moves: [doing.id] }, as(review), as(done)] },
  ]
  for (const flow of bad)
    assert.equal((await save(owner.session, flow)).statusCode, 400, JSON.stringify(flow))
})
