import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Item = { id: string; key: string; type: string; parentId: string | null }

async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const newProject = async (key: string) =>
    (
      await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
        key,
        name: key,
      })
    ).json().project as { id: string }
  const project = await newProject('ATL')
  const other = await newProject('SUM')
  const make = (body: object, projectId = project.id) =>
    call(app, member.session, 'POST', `/api/projects/${projectId}/items`, body)
  return { owner, member, project, other, make }
}

test('an epic holds stories, tasks and bugs; a sub-task sits under one of those', async (t) => {
  const app = await setup(t)
  const { make, member } = await ready(app)
  const epic = (await make({ type: 'epic', title: 'Onboarding' })).json().item as Item
  const story = await make({ type: 'story', title: 'Welcome screen', parentId: epic.id })
  assert.equal(story.statusCode, 201, story.body)
  const storyItem = story.json().item as Item
  assert.equal(storyItem.parentId, epic.id)
  const sub = await make({
    type: 'subtask',
    title: 'Copy for the first line',
    parentId: storyItem.id,
  })
  assert.equal(sub.statusCode, 201, sub.body)

  const refused = [
    { type: 'subtask', title: 'Loose' },
    { type: 'subtask', title: 'Under an epic', parentId: epic.id },
    { type: 'epic', title: 'Nested', parentId: epic.id },
    { type: 'task', title: 'Under a story', parentId: storyItem.id },
    { type: 'task', title: 'Nowhere', parentId: 'nope' },
  ]
  for (const body of refused) {
    const res = await make(body)
    assert.equal(res.statusCode, 400, body.title)
    assert.equal(res.json().error.code, 'bad_parent')
  }

  // Moving between epics is recorded; a type change that would orphan sub-tasks is refused.
  const second = (await make({ type: 'epic', title: 'Release 2.4' })).json().item as Item
  const moved = await call(app, member.session, 'PATCH', `/api/items/${storyItem.id}`, {
    parentId: second.id,
  })
  assert.equal(moved.statusCode, 200, moved.body)
  const history = (
    await call(app, member.session, 'GET', `/api/items/${storyItem.id}/activity`)
  ).json().history
  const line = history.find((each: { field: string }) => each.field === 'parent')
  assert.deepEqual([line.before, line.after], [epic.key, second.key])
  const toEpic = await call(app, member.session, 'PATCH', `/api/items/${storyItem.id}`, {
    type: 'epic',
    parentId: null,
  })
  assert.equal(toEpic.statusCode, 409)
  assert.equal(toEpic.json().error.code, 'has_children')
})

test('a parent in another project is refused', async (t) => {
  const app = await setup(t)
  const { make, other } = await ready(app)
  const epic = (await make({ type: 'epic', title: 'Elsewhere' }, other.id)).json().item as Item
  const res = await make({ type: 'story', title: 'Here', parentId: epic.id })
  assert.equal(res.statusCode, 400)
})

test('deleting an item takes its sub-tasks; deleting an epic frees its items', async (t) => {
  const app = await setup(t)
  const { make, owner, project } = await ready(app)
  const epic = (await make({ type: 'epic', title: 'Onboarding' })).json().item as Item
  const story = (await make({ type: 'story', title: 'Welcome', parentId: epic.id })).json()
    .item as Item
  await make({ type: 'subtask', title: 'Copy', parentId: story.id })
  const other = (await make({ type: 'task', title: 'Sound', parentId: epic.id })).json()
    .item as Item

  assert.equal((await call(app, owner.session, 'DELETE', `/api/items/${story.id}`)).statusCode, 200)
  assert.equal((await call(app, owner.session, 'DELETE', `/api/items/${epic.id}`)).statusCode, 200)
  const items = (await call(app, owner.session, 'GET', `/api/projects/${project.id}/items`)).json()
    .items as Item[]
  assert.deepEqual(
    items.map((each) => [each.id, each.parentId]),
    [[other.id, null]],
  )
})

test('bulk edit puts items on an epic, all or nothing', async (t) => {
  const app = await setup(t)
  const { make, member, project } = await ready(app)
  const epic = (await make({ type: 'epic', title: 'Onboarding' })).json().item as Item
  const a = (await make({ title: 'A' })).json().item as Item
  const b = (await make({ title: 'B' })).json().item as Item
  const sub = (await make({ type: 'subtask', title: 'S', parentId: a.id })).json().item as Item
  const bulk = (ids: string[]) =>
    call(app, member.session, 'POST', `/api/projects/${project.id}/items/bulk`, {
      ids,
      patch: { parentId: epic.id },
    })
  assert.equal((await bulk([a.id, sub.id])).statusCode, 400)
  const ok = await bulk([a.id, b.id])
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(
    (ok.json().items as Item[]).map((each) => each.parentId),
    [epic.id, epic.id],
  )
})
