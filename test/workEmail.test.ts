import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, confirmEmail, invite, ownerAndMember, setup, type TestApp } from './helpers.ts'

const codeIn = (app: TestApp) => {
  const last = app.outbox.at(-1)
  const code = last && /Your code: (\d{6})/.exec(last.text)?.[1]
  if (!code) throw new Error('no code mailed')
  return { code, to: last.to }
}

test('the sign-in email becomes the work email at once, once confirmed', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  const email = (await call(app, member.session, 'GET', '/api/me')).json().account.email as string

  const early = await call(app, member.session, 'PUT', '/api/me/work-email', { email })
  assert.equal(early.json().error.code, 'work_profile_required')

  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })
  // Not confirmed yet: it needs a code like any other address.
  const unconfirmed = await call(app, member.session, 'PUT', '/api/me/work-email', { email })
  assert.equal(unconfirmed.json().pending, email)

  confirmEmail(app, member.session)
  const sent = app.outbox.length
  const res = await call(app, member.session, 'PUT', '/api/me/work-email', {
    email: email.toUpperCase(),
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().pending, null)
  assert.equal(res.json().workProfile.email, email)
  assert.equal(app.outbox.length, sent)
})

test('another address is kept only after its code is typed back', async (t) => {
  const app = await setup(t)
  const { owner, member } = await ownerAndMember(app)
  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })

  const res = await call(app, member.session, 'PUT', '/api/me/work-email', {
    email: 'sam@atlas.dev',
  })
  assert.equal(res.json().pending, 'sam@atlas.dev')
  assert.equal(res.json().workProfile.email, null)
  const { code, to } = codeIn(app)
  assert.equal(to, 'sam@atlas.dev')
  assert.equal(
    (await call(app, member.session, 'GET', '/api/me')).json().workEmailPending,
    'sam@atlas.dev',
  )

  // Again within the minute: no second email.
  const again = await call(app, member.session, 'PUT', '/api/me/work-email', {
    email: 'sam@atlas.dev',
  })
  assert.equal(again.json().sent, false)

  const wrong = await call(app, member.session, 'POST', '/api/me/work-email/confirm', {
    code: code === '000000' ? '111111' : '000000',
  })
  assert.equal(wrong.json().error.code, 'wrong_code')
  const right = await call(app, member.session, 'POST', '/api/me/work-email/confirm', { code })
  assert.equal(right.statusCode, 200, right.body)
  assert.equal(right.json().workProfile.email, 'sam@atlas.dev')
  // Used up.
  const reused = await call(app, member.session, 'POST', '/api/me/work-email/confirm', { code })
  assert.equal(reused.json().error.code, 'code_expired')

  // A Work channel shows it on the member; a Friends channel does not.
  confirmEmail(app, owner.session)
  await call(app, owner.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Maya',
    lastName: 'Collins',
  })
  const atlas = (
    await call(app, owner.session, 'POST', '/api/channels', { name: 'Atlas', kind: 'work' })
  ).json().channel.id as string
  await call(
    app,
    member.session,
    'POST',
    `/api/invites/${await invite(app, owner.session, atlas)}/accept`,
  )
  const work = (await call(app, owner.session, 'GET', `/api/channels/${atlas}/members`)).json()
    .members
  assert.equal(
    work.find((m: { id: string }) => m.id === member.user.id).work.email,
    'sam@atlas.dev',
  )
  const friends = (
    await call(app, owner.session, 'GET', `/api/channels/${app.channelId}/members`)
  ).json().members
  assert.equal(friends.find((m: { id: string }) => m.id === member.user.id).work, undefined)

  const removed = await call(app, member.session, 'DELETE', '/api/me/work-email')
  assert.equal(removed.json().workProfile.email, null)
})

test('five wrong codes use the code up', async (t) => {
  const app = await setup(t)
  const { member } = await ownerAndMember(app)
  await call(app, member.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Sam',
    lastName: 'Reyes',
  })
  await call(app, member.session, 'PUT', '/api/me/work-email', { email: 'sam@atlas.dev' })
  const { code } = codeIn(app)
  const wrong = code === '000000' ? '111111' : '000000'
  const answers: string[] = []
  for (let i = 0; i < 5; i++) {
    answers.push(
      (
        await call(app, member.session, 'POST', '/api/me/work-email/confirm', { code: wrong })
      ).json().error.code,
    )
  }
  assert.deepEqual(answers, [
    'wrong_code',
    'wrong_code',
    'wrong_code',
    'wrong_code',
    'code_expired',
  ])
  const late = await call(app, member.session, 'POST', '/api/me/work-email/confirm', { code })
  assert.equal(late.json().error.code, 'code_expired')
})

test('a new Work member’s sign-in email becomes the work email once confirmed', async (t) => {
  const app = await setup(t)
  const { owner } = await ownerAndMember(app)
  confirmEmail(app, owner.session)
  await call(app, owner.session, 'PUT', '/api/me/work-profile', {
    firstName: 'Maya',
    lastName: 'Collins',
  })
  const atlas = (
    await call(app, owner.session, 'POST', '/api/channels', { name: 'Atlas', kind: 'work' })
  ).json().channel.id as string
  const code = await invite(app, owner.session, atlas)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/join',
    payload: {
      code,
      nickname: 'Noor',
      email: 'noor@atlas.dev',
      password: 'correct horse battery',
      workProfile: { firstName: 'Noor', lastName: 'Haddad' },
    },
  })
  assert.equal(res.statusCode, 201, res.body)
  const link = app.outbox.find((mail) => mail.to === 'noor@atlas.dev')?.text ?? ''
  const token = /verify-email\/([\w-]+)/.exec(link)?.[1]
  assert.ok(token)
  await app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token } })
  const members = (await call(app, owner.session, 'GET', `/api/channels/${atlas}/members`)).json()
    .members
  const noor = members.find((m: { work?: { firstName: string } }) => m.work?.firstName === 'Noor')
  assert.equal(noor.work.email, 'noor@atlas.dev')
})
