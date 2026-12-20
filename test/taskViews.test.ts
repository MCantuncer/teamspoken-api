import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

/** Owner and member, Tasks on, one project. */
async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const project = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
      key: 'ATL',
      name: 'Atlas',
    })
  ).json().project as { id: string }
  return { owner, member, project }
}

test('saved views are each person’s own', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await ready(app)
  const views = `/api/projects/${project.id}/views`

  const made = await call(app, member.session, 'POST', views, {
    name: 'Urgent bugs',
    filter: { priorities: ['high', 'highest'], types: ['bug'], text: ' safari ' },
  })
  assert.equal(made.statusCode, 201, made.body)
  const view = made.json().view
  assert.deepEqual(view.filter, { priorities: ['high', 'highest'], types: ['bug'], text: 'safari' })

  assert.equal((await call(app, member.session, 'GET', views)).json().views.length, 1)
  assert.equal((await call(app, owner.session, 'GET', views)).json().views.length, 0)
  // Someone else's view is not theirs to delete.
  assert.equal((await call(app, owner.session, 'DELETE', `/api/views/${view.id}`)).statusCode, 404)
  assert.equal((await call(app, member.session, 'DELETE', `/api/views/${view.id}`)).statusCode, 204)
  assert.equal((await call(app, member.session, 'GET', views)).json().views.length, 0)
})

test('a saved view needs a name and a real filter', async (t) => {
  const app = await setup(t)
  const { member, project } = await ready(app)
  const save = (body: object) =>
    call(app, member.session, 'POST', `/api/projects/${project.id}/views`, body)
  assert.equal((await save({ name: 'Empty', filter: {} })).statusCode, 400)
  assert.equal((await save({ name: 'Empty', filter: { people: [] } })).statusCode, 400)
  assert.equal((await save({ name: '', filter: { due: 'week' } })).statusCode, 400)
  assert.equal((await save({ name: 'Odd', filter: { due: 'someday' } })).statusCode, 400)
  assert.equal((await save({ name: 'Odd', filter: { epic: 'x' } })).statusCode, 400)
  assert.equal((await save({ name: 'Mine', filter: { people: [member.user.id] } })).statusCode, 201)
})

test('columns: built in, then the project default, then my own, and back', async (t) => {
  const app = await setup(t)
  const { owner, member, project } = await ready(app)
  const columns = `/api/projects/${project.id}/columns`
  const read = async () => (await call(app, member.session, 'GET', columns)).json()

  assert.deepEqual(await read(), {
    columns: ['flow', 'priority', 'points', 'assignee'],
    own: false,
    projectDefault: ['flow', 'priority', 'points', 'assignee'],
  })
  // Only admins set the project's default.
  const tried = await call(app, member.session, 'PUT', `${columns}/default`, { columns: ['flow'] })
  assert.equal(tried.statusCode, 403)
  const set = await call(app, owner.session, 'PUT', `${columns}/default`, {
    columns: ['flow', 'assignee', 'due'],
  })
  assert.equal(set.statusCode, 200, set.body)
  assert.deepEqual((await read()).columns, ['flow', 'assignee', 'due'])

  const mine = await call(app, member.session, 'PUT', columns, {
    columns: ['priority', 'flow', 'priority', 'updated'],
  })
  assert.equal(mine.statusCode, 200, mine.body)
  assert.deepEqual(mine.json(), {
    columns: ['priority', 'flow', 'updated'],
    own: true,
    projectDefault: ['flow', 'assignee', 'due'],
  })
  assert.equal(
    (await call(app, member.session, 'PUT', columns, { columns: ['title'] })).statusCode,
    400,
  )

  const reset = await call(app, member.session, 'DELETE', columns)
  assert.deepEqual(reset.json().columns, ['flow', 'assignee', 'due'])
  assert.equal(reset.json().own, false)
})
