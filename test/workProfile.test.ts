import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  call,
  confirmEmail,
  invite,
  join,
  newEmail,
  ownerAndMember,
  PASSWORD,
  setup,
} from './helpers.ts'

const PROFILE = {
  firstName: 'Maya',
  lastName: 'Collins',
  role: 'Product designer',
  timeZone: 'Europe/Istanbul',
}

type Member = { id: string; nickname: string; work?: typeof PROFILE }

test('the work profile is set once and read back on /me', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  let me = await call(app, member.session, 'GET', '/api/me')
  assert.equal(me.json().workProfile, null)

  const bad = await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: '  ',
    lastName: 'Collins',
  })
  assert.equal(bad.statusCode, 400)
  const zone = await call(app, member.session, 'PUT', '/api/me/work-profile', {
    ...PROFILE,
    timeZone: 'Mars/Olympus',
  })
  assert.equal(zone.statusCode, 400)

  const res = await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: ' Maya ',
    lastName: 'Collins',
    role: '',
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().workProfile, {
    firstName: 'Maya',
    lastName: 'Collins',
    role: null,
    timeZone: null,
    email: null,
  })
  await call(app, member.session, 'PUT', '/api/me/work-profile', PROFILE)
  me = await call(app, member.session, 'GET', '/api/me')
  assert.deepEqual(me.json().workProfile, { ...PROFILE, email: null })
})

test('a Work channel needs a work profile to make or join', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  confirmEmail(app, owner.session)
  const refused = await call(app, owner.session, 'POST', '/api/channels', {
    name: 'Atlas',
    kind: 'work',
  })
  assert.equal(refused.statusCode, 409)
  assert.equal(refused.json().error.code, 'work_profile_required')

  await call(app, owner.session, 'PUT', '/api/me/work-profile', PROFILE)
  const made = await call(app, owner.session, 'POST', '/api/channels', {
    name: 'Atlas',
    kind: 'work',
  })
  assert.equal(made.statusCode, 201, made.body)
  const atlas = made.json().channel as { id: string }
  const code = await invite(app, owner.session, atlas.id)

  const preview = await call(app, member.session, 'GET', `/api/invites/${code}`)
  assert.equal(preview.json().channel.kind, 'work')

  const blocked = await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(blocked.statusCode, 409)
  assert.equal(blocked.json().error.code, 'work_profile_required')
  // The refusal used none of the invite.
  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })
  const joined = await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(joined.statusCode, 201, joined.body)

  // A new account signs up through the Work invite with its profile, or not at all.
  const bare = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: { code, nickname: 'Newbie', email: newEmail(), password: PASSWORD },
  })
  assert.equal(bare.statusCode, 409)
  const full = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: {
      code,
      nickname: 'Newbie',
      email: newEmail(),
      password: PASSWORD,
      workProfile: { firstName: 'Noor', lastName: 'Haddad' },
    },
  })
  assert.equal(full.statusCode, 201, full.body)
})

test('only Work channels show the work profile', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  confirmEmail(app, owner.session)
  await call(app, owner.session, 'PUT', '/api/me/work-profile', PROFILE)
  const made = await call(app, owner.session, 'POST', '/api/channels', {
    name: 'Atlas',
    kind: 'work',
  })
  const atlas = made.json().channel as { id: string }

  const members = async (channelId: string) => {
    const res = await call(app, member.session, 'GET', `/api/channels/${channelId}/members`)
    assert.equal(res.statusCode, 200, res.body)
    return res.json().members as Member[]
  }
  // The bootstrap channel is Friends: the owner is their nickname there.
  const inFriends = (await members(app.channelId)).find((m) => m.id === owner.user.id)
  assert.equal(inFriends?.nickname, 'Owner')
  assert.equal(inFriends?.work, undefined)

  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })
  const code = await invite(app, owner.session, atlas.id)
  await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  const inWork = (await members(atlas.id)).find((m) => m.id === owner.user.id)
  assert.deepEqual(inWork?.work, { ...PROFILE, email: null })
  // The nickname stays what it is; the app shows the work name in Work channels.
  assert.equal(inWork?.nickname, 'Owner')
})

test('a new account without a profile still joins a Friends channel', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  const friend = await join(app, await invite(app, owner.session, app.channelId), 'Friend')
  assert.equal(friend.res.statusCode, 201)
})
