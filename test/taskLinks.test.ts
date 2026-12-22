import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, ownerAndMember, setup, type TestApp } from './helpers.ts'

type Item = { id: string; key: string; statusId: string }
type Link = { id: string; fromId: string; toId: string; kind: string }

async function ready(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { tasksEnabled: true })
  const { project } = (
    await call(app, owner.session, 'POST', `/api/channels/${app.channelId}/projects`, {
      key: 'ATL',
      name: 'Atlas',
    })
  ).json() as { project: { id: string; statuses: { id: string; category: string }[] } }
  const make = async (title: string, body: object = {}) =>
    (
      await call(app, member.session, 'POST', `/api/projects/${project.id}/items`, {
        title,
        ...body,
      })
    ).json().item as Item
  const link = (item: Item, way: string, other: Item) =>
    call(app, member.session, 'POST', `/api/items/${item.id}/links`, { way, itemId: other.id })
  return { owner, member, project, make, link }
}

test('links read both ways and land in both histories', async (t) => {
  const app = await setup(t)
  const { make, link, member, project } = await ready(app)
  const [a, b, c] = [await make('Motion'), await make('Phone layout'), await make('Export')]
  const made = await link(b, 'blocked_by', a)
  assert.equal(made.statusCode, 201, made.body)
  assert.deepEqual((({ fromId, toId, kind }) => [fromId, toId, kind])(made.json().link as Link), [
    a.id,
    b.id,
    'blocks',
  ])
  assert.equal((await link(c, 'relates', b)).statusCode, 201)
  // The same link again, either way round, is refused.
  assert.equal((await link(a, 'blocks', b)).json().error.code, 'link_exists')
  assert.equal((await link(b, 'relates', c)).json().error.code, 'link_exists')
  assert.equal((await link(a, 'blocks', a)).statusCode, 400)

  const mine = (await call(app, member.session, 'GET', `/api/items/${b.id}/links`)).json()
  assert.equal(mine.links.length, 2)
  assert.deepEqual(mine.items.map((each: Item) => each.key).sort(), [a.key, c.key].sort())
  const all = (await call(app, member.session, 'GET', `/api/projects/${project.id}/links`)).json()
    .links
  assert.equal(all.length, 2)
  const history = (await call(app, member.session, 'GET', `/api/items/${a.id}/activity`)).json()
    .history
  assert.ok(
    history.some(
      (each: { field: string; after: string }) =>
        each.field === 'link' && each.after === `blocks ${b.key}`,
    ),
  )

  const gone = await call(
    app,
    member.session,
    'DELETE',
    `/api/links/${(made.json().link as Link).id}`,
  )
  assert.equal(gone.statusCode, 200)
  const after = (await call(app, member.session, 'GET', `/api/items/${b.id}/activity`)).json()
    .history
  assert.ok(
    after.some(
      (each: { field: string; before: string }) =>
        each.field === 'link' && each.before === `is blocked by ${a.key}`,
    ),
  )
})

test('a chain of blocks never runs in a circle', async (t) => {
  const app = await setup(t)
  const { make, link } = await ready(app)
  const [a, b, c] = [await make('A'), await make('B'), await make('C')]
  assert.equal((await link(a, 'blocks', b)).statusCode, 201)
  assert.equal((await link(b, 'blocks', c)).statusCode, 201)
  const loop = await link(c, 'blocks', a)
  assert.equal(loop.statusCode, 409)
  assert.equal(loop.json().error.code, 'link_cycle')
  assert.equal((await link(a, 'blocked_by', c)).json().error.code, 'link_cycle')
})

test('when the last blocker is done, who has the waiting item hears it can start', async (t) => {
  const app = await setup(t)
  const { make, link, member, owner, project } = await ready(app)
  const done = project.statuses.find((each) => each.category === 'done')?.id
  const me = (await call(app, owner.session, 'GET', '/api/me')).json().user.id as string
  const waiting = await make('Phone layout', { assigneeId: me })
  const [a, b] = [await make('Motion'), await make('Copy')]
  await link(waiting, 'blocked_by', a)
  await link(waiting, 'blocked_by', b)
  const readyNotes = async () =>
    (
      (await call(app, owner.session, 'GET', '/api/me/inbox')).json().items as { kind: string }[]
    ).filter((each) => each.kind === 'task.ready').length
  await call(app, member.session, 'PATCH', `/api/items/${a.id}`, { statusId: done })
  assert.equal(await readyNotes(), 0)
  await call(app, member.session, 'PATCH', `/api/items/${b.id}`, { statusId: done })
  assert.equal(await readyNotes(), 1)
})

test('a link reaches only items in the same channel, and goes with its item', async (t) => {
  const app = await setup(t)
  const { make, link, owner } = await ready(app)
  const [a, b] = [await make('A'), await make('B')]
  assert.equal(
    (
      await call(app, owner.session, 'POST', `/api/items/${a.id}/links`, {
        way: 'blocks',
        itemId: 'nope',
      })
    ).statusCode,
    400,
  )
  await link(a, 'duplicates', b)
  await call(app, owner.session, 'DELETE', `/api/items/${b.id}`)
  assert.equal(
    (await call(app, owner.session, 'GET', `/api/items/${a.id}/links`)).json().links.length,
    0,
  )
})
