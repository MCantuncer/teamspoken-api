import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bootstrap } from '../src/db/bootstrap.ts'
import {
  call,
  confirmEmail,
  createChannel,
  invite,
  join,
  loungeId,
  ownerAndMember,
  rooms,
  setup,
  type TestApp,
} from './helpers.ts'

const myChannels = async (app: TestApp, session: string) =>
  (await call(app, session, 'GET', '/api/channels')).json().channels as {
    id: string
    name: string
    role: string
  }[]

/** Owner of the bootstrap channel, an admin, a member, and an outsider with their own channel. */
async function crew(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  const admin = await join(app, await invite(app, owner.session, app.channelId), 'Admin')
  const promote = await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${admin.user.id}`,
    { role: 'admin' },
  )
  assert.equal(promote.statusCode, 200, promote.body)
  const elsewhere = await createChannel(app, owner.session, 'Elsewhere')
  const outsider = await join(app, await invite(app, owner.session, elsewhere.id), 'Outsider')
  return { owner, admin, member, outsider, elsewhere }
}

test('channels list my channels with my role', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const mine = await myChannels(app, owner.session)
  assert.deepEqual(
    mine.map((c) => [c.id, c.name, c.role]),
    [[app.channelId, 'My channel', 'owner']],
  )
  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.role),
    ['member'],
  )
})

test('any user with a confirmed email can create a channel and owns it; it starts with a Lounge', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)

  const early = await call(app, member.session, 'POST', '/api/channels', { name: 'Game night' })
  assert.equal(early.statusCode, 403)
  assert.equal(early.json().error.code, 'email_unconfirmed')

  confirmEmail(app, member.session)
  const res = await call(app, member.session, 'POST', '/api/channels', { name: ' Game night ' })
  assert.equal(res.statusCode, 201)
  const { channel } = res.json()
  assert.equal(channel.name, 'Game night')
  assert.equal(channel.role, 'owner')
  assert.equal(channel.initials, 'GN')
  assert.equal(channel.customInitials, false)
  assert.match(channel.color, /^#[0-9a-f]{6}$/)

  assert.deepEqual(
    (await rooms(app, member.session, channel.id)).map((r) => r.name),
    ['Lounge'],
  )
  // New channels go to the end of the creator's dock.
  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.id),
    [app.channelId, channel.id],
  )

  const custom = await call(app, member.session, 'POST', '/api/channels', {
    name: 'Work',
    initials: 'w2',
    color: '#ABCDEF',
  })
  assert.equal(custom.statusCode, 201)
  assert.equal(custom.json().channel.initials, 'W2')
  assert.equal(custom.json().channel.customInitials, true)
  assert.equal(custom.json().channel.color, '#abcdef')
})

test('channel input is validated', async (t) => {
  const app = await setup(t)
  const owner = await join(app, app.ownerCode, 'Owner')
  for (const payload of [
    {},
    { name: '   ' },
    { name: 'x'.repeat(51) },
    { name: 'Ok', initials: '😀' },
    { name: 'Ok', initials: 'ABCD' },
    { name: 'Ok', initials: '' },
    { name: 'Ok', initials: 'A-B' },
    { name: 'Ok', color: 'blue' },
  ]) {
    const res = await call(app, owner.session, 'POST', '/api/channels', payload)
    assert.equal(res.statusCode, 400, JSON.stringify(payload))
    assert.equal(res.json().error.code, 'validation_error')
  }
})

test('admins edit the channel; null initials go back to derived ones', async (t) => {
  const app = await setup(t)
  const { owner, admin, member, outsider } = await crew(app)
  const url = `/api/channels/${app.channelId}`

  const renamed = await call(app, admin.session, 'PATCH', url, {
    name: 'Friends Club',
    initials: 'fc',
  })
  assert.equal(renamed.statusCode, 200)
  assert.equal(renamed.json().channel.name, 'Friends Club')
  assert.equal(renamed.json().channel.initials, 'FC')
  assert.equal(renamed.json().channel.role, 'admin')

  const reset = await call(app, owner.session, 'PATCH', url, { initials: null, name: 'Best Pals' })
  assert.equal(reset.json().channel.initials, 'BP')
  assert.equal(reset.json().channel.customInitials, false)

  const byMember = await call(app, member.session, 'PATCH', url, { name: 'Mine' })
  assert.equal(byMember.statusCode, 403)
  assert.equal(byMember.json().error.code, 'forbidden')
  const byOutsider = await call(app, outsider.session, 'PATCH', url, { name: 'Mine' })
  assert.equal(byOutsider.statusCode, 404)
  const empty = await call(app, owner.session, 'PATCH', url, {})
  assert.equal(empty.statusCode, 400)
})

test('only the owner deletes a channel; its rooms and invites go with it', async (t) => {
  const app = await setup(t)
  const { owner, admin, member } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)
  const code = await invite(app, owner.session, app.channelId)
  const url = `/api/channels/${app.channelId}`

  assert.equal((await call(app, admin.session, 'DELETE', url)).statusCode, 403)
  assert.equal((await call(app, member.session, 'DELETE', url)).statusCode, 403)
  assert.equal((await call(app, owner.session, 'DELETE', url)).statusCode, 200)

  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.id),
    [],
  )
  const messages = await call(app, owner.session, 'GET', `/api/rooms/${roomId}/messages`)
  assert.equal(messages.statusCode, 404)
  const check = await app.inject({ method: 'GET', url: `/api/invites/${code}` })
  assert.equal(check.json().valid, false)
  assert.equal((await call(app, owner.session, 'DELETE', url)).statusCode, 404)
})

test('non-members cannot see or touch a channel (404)', async (t) => {
  const app = await setup(t)
  const { member, outsider } = await crew(app)
  const roomId = await loungeId(app, member.session, app.channelId)
  const c = `/api/channels/${app.channelId}`
  const attempts = [
    ['GET', `${c}/rooms`],
    ['POST', `${c}/rooms`, { name: 'Sneaky' }],
    ['GET', `${c}/members`],
    ['PATCH', `${c}/members/${member.user.id}`, { role: 'admin' }],
    ['DELETE', `${c}/members/${member.user.id}`],
    ['GET', `${c}/invites`],
    ['POST', `${c}/invites`, {}],
    ['PATCH', c, { name: 'Mine' }],
    ['DELETE', c],
    ['GET', `/api/rooms/${roomId}/messages`],
    ['POST', `/api/rooms/${roomId}/messages`, { body: 'hi' }],
    ['POST', `/api/rooms/${roomId}/voice-token`, {}],
    ['PATCH', `/api/rooms/${roomId}`, { name: 'Mine' }],
    ['DELETE', `/api/rooms/${roomId}`],
  ] as const
  for (const [method, url, payload] of attempts) {
    const res = await call(app, outsider.session, method, url, payload)
    assert.equal(res.statusCode, 404, `${method} ${url}`)
    assert.equal(res.json().error.code, 'not_found')
  }
  // Nothing changed.
  assert.equal((await rooms(app, member.session, app.channelId)).length, 1)
})

test('members list shows roles and online state', async (t) => {
  const app = await setup(t)
  const { owner, admin, member } = await crew(app)
  const res = await call(app, member.session, 'GET', `/api/channels/${app.channelId}/members`)
  assert.equal(res.statusCode, 200)
  const members = res.json().members
  assert.deepEqual(
    members.map((m: { nickname: string; role: string; online: boolean }) => [
      m.nickname,
      m.role,
      m.online,
    ]),
    [
      ['Owner', 'owner', false],
      ['Member', 'member', false],
      ['Admin', 'admin', false],
    ],
  )
  assert.deepEqual(
    members.map((m: { id: string }) => m.id),
    [owner.user.id, member.user.id, admin.user.id],
  )
  assert.ok(members.every((m: { joinedAt: string }) => !Number.isNaN(Date.parse(m.joinedAt))))
})

test('admins and the owner change the roles of people ranked below them', async (t) => {
  const app = await setup(t)
  const { owner, admin, member } = await crew(app)
  const memberUrl = (userId: string) => `/api/channels/${app.channelId}/members/${userId}`
  const manager = await join(app, await invite(app, owner.session, app.channelId), 'Manager')
  const made = await call(app, admin.session, 'PATCH', memberUrl(manager.user.id), {
    role: 'manager',
  })
  assert.equal(made.statusCode, 200, made.body)
  assert.equal(made.json().member.role, 'manager')

  const byManager = await call(app, manager.session, 'PATCH', memberUrl(member.user.id), {
    role: 'manager',
  })
  assert.equal(byManager.statusCode, 403)
  const byMember = await call(app, member.session, 'PATCH', memberUrl(admin.user.id), {
    role: 'member',
  })
  assert.equal(byMember.statusCode, 403)
  // An admin adds admins but cannot demote one, nor hand the channel over.
  const adminOnAdmin = await call(app, admin.session, 'PATCH', memberUrl(owner.user.id), {
    role: 'member',
  })
  assert.equal(adminOnAdmin.statusCode, 403)
  const adminOwner = await call(app, admin.session, 'PATCH', memberUrl(member.user.id), {
    role: 'owner',
  })
  assert.equal(adminOwner.statusCode, 403)

  const promoted = await call(app, admin.session, 'PATCH', memberUrl(member.user.id), {
    role: 'admin',
  })
  assert.equal(promoted.statusCode, 200)
  assert.equal(promoted.json().member.role, 'admin')
  const notByPeer = await call(app, admin.session, 'PATCH', memberUrl(member.user.id), {
    role: 'member',
  })
  assert.equal(notByPeer.statusCode, 403)
  const demoted = await call(app, owner.session, 'PATCH', memberUrl(admin.user.id), {
    role: 'member',
  })
  assert.equal(demoted.json().member.role, 'member')

  const self = await call(app, owner.session, 'PATCH', memberUrl(owner.user.id), {
    role: 'member',
  })
  assert.equal(self.statusCode, 400)
  assert.equal(self.json().error.code, 'invalid_role_change')
  const unknown = await call(app, owner.session, 'PATCH', memberUrl('nobody'), { role: 'admin' })
  assert.equal(unknown.statusCode, 404)
  const bad = await call(app, owner.session, 'PATCH', memberUrl(member.user.id), { role: 'god' })
  assert.equal(bad.statusCode, 400)
})

test('owner can hand ownership over and becomes an admin', async (t) => {
  const app = await setup(t)
  const { owner, member } = await crew(app)
  const res = await call(
    app,
    owner.session,
    'PATCH',
    `/api/channels/${app.channelId}/members/${member.user.id}`,
    { role: 'owner' },
  )
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().member.role, 'owner')
  const roles = (await myChannels(app, owner.session))[0]?.role
  assert.equal(roles, 'admin')
  const owners = app.db
    .prepare("SELECT count(*) AS n FROM channel_members WHERE channel_id = ? AND role = 'owner'")
    .get(app.channelId) as { n: number }
  assert.equal(owners.n, 1)
  // The new owner can now delete; the old one cannot.
  const url = `/api/channels/${app.channelId}`
  assert.equal((await call(app, owner.session, 'DELETE', url)).statusCode, 403)
  assert.equal((await call(app, member.session, 'DELETE', url)).statusCode, 200)
})

test('kick: admins remove members, owner removes anyone, kicked lose access', async (t) => {
  const app = await setup(t)
  const { owner, admin, member } = await crew(app)
  const second = await join(app, await invite(app, owner.session, app.channelId), 'Second')
  const roomId = await loungeId(app, member.session, app.channelId)
  const memberUrl = (userId: string) => `/api/channels/${app.channelId}/members/${userId}`

  // Members cannot kick; admins cannot kick the owner.
  assert.equal(
    (await call(app, member.session, 'DELETE', memberUrl(second.user.id))).statusCode,
    403,
  )
  assert.equal((await call(app, admin.session, 'DELETE', memberUrl(owner.user.id))).statusCode, 403)
  assert.equal((await call(app, admin.session, 'DELETE', memberUrl('nobody'))).statusCode, 404)

  assert.equal(
    (await call(app, admin.session, 'DELETE', memberUrl(member.user.id))).statusCode,
    200,
  )
  assert.equal((await call(app, owner.session, 'DELETE', memberUrl(admin.user.id))).statusCode, 200)

  for (const kicked of [member, admin]) {
    assert.deepEqual(await myChannels(app, kicked.session), [])
    for (const [method, url, payload] of [
      ['GET', `/api/channels/${app.channelId}/rooms`],
      ['GET', `/api/rooms/${roomId}/messages`],
      ['POST', `/api/rooms/${roomId}/messages`, { body: 'let me in' }],
      ['POST', `/api/rooms/${roomId}/voice-token`, {}],
    ] as const) {
      const res = await call(app, kicked.session, method, url, payload)
      assert.equal(res.statusCode, 404, `${method} ${url}`)
    }
  }

  // An admin cannot kick another admin.
  await call(app, owner.session, 'PATCH', memberUrl(second.user.id), { role: 'admin' })
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  await call(app, owner.session, 'PATCH', memberUrl(third.user.id), { role: 'admin' })
  assert.equal(
    (await call(app, third.session, 'DELETE', memberUrl(second.user.id))).statusCode,
    403,
  )
})

test('members can leave; the owner cannot', async (t) => {
  const app = await setup(t)
  const { owner, admin, member } = await crew(app)
  const memberUrl = (userId: string) => `/api/channels/${app.channelId}/members/${userId}`
  for (const leaver of [member, admin]) {
    const res = await call(app, leaver.session, 'DELETE', memberUrl(leaver.user.id))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(await myChannels(app, leaver.session), [])
  }
  const ownerLeaves = await call(app, owner.session, 'DELETE', memberUrl(owner.user.id))
  assert.equal(ownerLeaves.statusCode, 409)
  assert.equal(ownerLeaves.json().error.code, 'owner_cannot_leave')
})

test('invites belong to a channel; only admins manage them', async (t) => {
  const app = await setup(t)
  const { owner, admin, member, elsewhere } = await crew(app)

  const byMember = await call(
    app,
    member.session,
    'POST',
    `/api/channels/${app.channelId}/invites`,
    {},
  )
  assert.equal(byMember.statusCode, 403)

  const code = await invite(app, admin.session, app.channelId)
  const otherCode = await invite(app, owner.session, elsewhere.id)
  const info = await app.inject({ method: 'GET', url: `/api/invites/${otherCode}` })
  assert.equal(info.json().channel.name, 'Elsewhere')

  // A sign-up with the Elsewhere invite joins only that channel.
  const newbie = await join(app, otherCode, 'Newbie')
  assert.equal(newbie.channel.id, elsewhere.id)
  assert.equal(newbie.channel.role, 'member')
  assert.deepEqual(
    (await myChannels(app, newbie.session)).map((c) => c.id),
    [elsewhere.id],
  )

  const list = await call(app, admin.session, 'GET', `/api/channels/${app.channelId}/invites`)
  assert.equal(list.statusCode, 200)
  const codes = list.json().invites.map((i: { code: string }) => i.code)
  assert.ok(codes.includes(code))
  assert.ok(!codes.includes(otherCode), 'other channels invites are not listed')
  const listed = list.json().invites.find((i: { code: string }) => i.code === code)
  assert.equal(listed.channelId, app.channelId)
  assert.equal(listed.createdBy, admin.user.id)
  assert.equal(listed.url, `http://localhost:5173/invite/${code}`)

  assert.equal(
    (await call(app, member.session, 'GET', `/api/channels/${app.channelId}/invites`)).statusCode,
    403,
  )
  // Revoking needs the right channel.
  const wrongChannel = await call(
    app,
    owner.session,
    'DELETE',
    `/api/channels/${elsewhere.id}/invites/${code}`,
  )
  assert.equal(wrongChannel.statusCode, 404)
  const revoke = await call(
    app,
    admin.session,
    'DELETE',
    `/api/channels/${app.channelId}/invites/${code}`,
  )
  assert.equal(revoke.statusCode, 200)
  const after = await call(app, admin.session, 'GET', `/api/channels/${app.channelId}/invites`)
  assert.ok(!after.json().invites.some((i: { code: string }) => i.code === code))
})

test('a signed-in user accepts another channel invite', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const other = await createChannel(app, owner.session, 'Other')
  const created = await call(app, owner.session, 'POST', `/api/channels/${other.id}/invites`, {
    maxUses: 1,
  })
  const { code } = created.json()

  const accepted = await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(accepted.statusCode, 201)
  assert.equal(accepted.json().channel.id, other.id)
  assert.equal(accepted.json().channel.role, 'member')
  // It is added at the end of the dock, and the account is the same one.
  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.id),
    [app.channelId, other.id],
  )
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM users').pluck().get(), 2)

  // Accepting again is harmless and does not need a use left.
  const again = await call(app, member.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(again.statusCode, 200)
  assert.equal(again.json().channel.id, other.id)

  // The single use is gone for anyone else.
  const third = await join(app, await invite(app, owner.session, app.channelId), 'Third')
  const late = await call(app, third.session, 'POST', `/api/invites/${code}/accept`)
  assert.equal(late.statusCode, 400)
  assert.equal(late.json().error.code, 'invalid_invite')
  const unknown = await call(app, third.session, 'POST', '/api/invites/nope/accept')
  assert.equal(unknown.statusCode, 400)
  assert.equal(unknown.json().error.code, 'invalid_invite')
})

test('dock order is per user and can be rewritten', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  const a = await createChannel(app, member.session, 'Alpha')
  const b = await createChannel(app, member.session, 'Beta')
  const order = (ids: string[]) =>
    call(app, member.session, 'PUT', '/api/me/channels/order', { channelIds: ids })

  const res = await order([b.id, app.channelId, a.id])
  assert.equal(res.statusCode, 200)
  assert.deepEqual(
    res.json().channels.map((c: { id: string }) => c.id),
    [b.id, app.channelId, a.id],
  )
  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.id),
    [b.id, app.channelId, a.id],
  )
  // The owner's dock is untouched.
  assert.deepEqual(
    (await myChannels(app, owner.session)).map((c) => c.id),
    [app.channelId],
  )

  const foreign = await createChannel(app, owner.session, 'Foreign')
  for (const ids of [
    [b.id, app.channelId],
    [b.id, app.channelId, a.id, a.id],
    [b.id, app.channelId, foreign.id],
    [b.id, app.channelId, a.id, foreign.id],
  ]) {
    const bad = await order(ids)
    assert.equal(bad.statusCode, 400, JSON.stringify(ids))
    assert.equal(bad.json().error.code, 'validation_error')
  }

  // A channel joined later goes to the end.
  const accepted = await call(
    app,
    member.session,
    'POST',
    `/api/invites/${await invite(app, owner.session, foreign.id)}/accept`,
  )
  assert.equal(accepted.statusCode, 201)
  assert.deepEqual(
    (await myChannels(app, member.session)).map((c) => c.id),
    [b.id, app.channelId, a.id, foreign.id],
  )
})

test('bootstrap: one empty channel with a one-time invite until someone signs up', async (t) => {
  const app = await setup(t)
  // A restart before anyone joined gives the same invite.
  assert.deepEqual(bootstrap(app.db), { ownerInviteCode: app.ownerCode })
  assert.equal(app.db.prepare('SELECT count(*) FROM channels').pluck().get(), 1)
  await join(app, app.ownerCode, 'Owner')
  assert.deepEqual(bootstrap(app.db), { ownerInviteCode: null })
  assert.equal(app.db.prepare('SELECT count(*) FROM channels').pluck().get(), 1)
})
