import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Item = {
  id: string
  key: string
  statusId: string
  priority: string
  assigneeId: string | null
}

/** Owner and member, Tasks on, a project with three items and a second project with one. */
async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const newProject = async (key: string) =>
    (
      await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
        key,
        name: key,
      })
    ).json().project
  const project = await newProject('ATL')
  const other = await newProject('SUM')
  const make = async (projectId: string, title: string) =>
    (await call(app, member.session, 'POST', `/api/projects/${projectId}/items`, { title })).json()
      .item as Item
  const items: [Item, Item, Item] = [
    await make(project.id, 'One'),
    await make(project.id, 'Two'),
    await make(project.id, 'Three'),
  ]
  const stranger = await make(other.id, 'Elsewhere')
  return { owner, member, project, items, stranger }
}

test('bulk edit changes every item, records history and follows the new assignee', async (t) => {
  const app = await setup(t)
  const { owner, member, project, items } = await ready(app)
  const doing = project.statuses[1].id
  const res = await call(app, owner.session, 'POST', `/api/projects/${project.id}/items/bulk`, {
    ids: [items[0].id, items[1].id, items[0].id],
    patch: { statusId: doing, priority: 'high', assigneeId: member.user.id },
  })
  assert.equal(res.statusCode, 200, res.body)
  const changed = res.json().items as Item[]
  assert.equal(changed.length, 2)
  for (const item of changed) {
    assert.equal(item.statusId, doing)
    assert.equal(item.priority, 'high')
    assert.equal(item.assigneeId, member.user.id)
  }
  const activity = (
    await call(app, owner.session, 'GET', `/api/items/${items[0].id}/activity`)
  ).json()
  const fields = activity.history.map((line: { field: string }) => line.field).sort()
  assert.deepEqual(fields, ['assignee', 'created', 'priority', 'status'])
  const untouched = (
    await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/items/${items[2].key}`)
  ).json().item as Item
  assert.equal(untouched.priority, 'medium')
})

test('bulk edit is all or nothing and checks what it is given', async (t) => {
  const app = await setup(t)
  const { owner, project, items, stranger } = await ready(app)
  const bulk = (body: object) =>
    call(app, owner.session, 'POST', `/api/projects/${project.id}/items/bulk`, body)

  const mixed = await bulk({ ids: [items[0].id, stranger.id], patch: { priority: 'low' } })
  assert.equal(mixed.statusCode, 400)
  assert.equal(mixed.json().error.code, 'bad_items')
  const after = (
    await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/items/${items[0].key}`)
  ).json().item as Item
  assert.equal(after.priority, 'medium')

  assert.equal((await bulk({ ids: [items[0].id], patch: {} })).statusCode, 400)
  assert.equal((await bulk({ ids: [], patch: { priority: 'low' } })).statusCode, 400)
  assert.equal((await bulk({ ids: [items[0].id], patch: { statusId: 'nope' } })).statusCode, 400)
  assert.equal((await bulk({ ids: [items[0].id], patch: { title: 'No' } })).statusCode, 400)
})
