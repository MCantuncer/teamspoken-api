import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WebhookEvent } from 'livekit-server-sdk'
import { readersOf, syncMeetingRooms } from '../src/calendar/meetingRooms.ts'
import { getRoom } from '../src/db/rooms.ts'
import { livekitRoomName } from '../src/livekit/rooms.ts'
import { applyWebhookEvent } from '../src/livekit/webhook.ts'
import { call, invite, join, ownerAndMember, rooms, setup, type TestApp } from './helpers.ts'

const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

async function calendarOn(app: TestApp) {
  const { owner, member } = await ownerAndMember(app)
  const outsider = await join(app, await invite(app, owner.session, app.channelId), 'Outsider')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    calendarEnabled: true,
  })
  return { owner, member, outsider }
}

/** A meeting the owner holds with the member; the third person is not invited. */
async function meet(
  app: TestApp,
  session: string,
  invited: string[],
  startIn: number,
  length = 30,
) {
  const now = Date.now()
  const res = await call(app, session, 'POST', `/api/channels/${app.channelId}/meetings`, {
    title: 'Design review',
    startsAt: iso(now + startIn * MIN),
    endsAt: iso(now + (startIn + length) * MIN),
    invited,
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().meeting as { id: string }
}

type ListedRoom = { id: string; name: string; meeting: { id: string; guests: string[] } | null }
const meetingRoom = async (app: TestApp, session: string) =>
  ((await rooms(app, session, app.channelId)) as unknown as ListedRoom[]).find(
    (room) => room.meeting,
  )

test('a meeting gets its own room 30 minutes before it starts, not earlier', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 45)
  assert.equal(await meetingRoom(app, owner.session), undefined, 'too early: no room yet')

  const soon = await meet(app, owner.session, [member.user.id], 10)
  const room = await meetingRoom(app, outsider.session)
  assert.ok(room, 'everyone in the channel sees the room')
  assert.equal(room.name, 'Design review')
  assert.equal(room.meeting?.id, soon.id)
  assert.deepEqual(room.meeting?.guests, [owner.user.id, member.user.id])

  // The 45-minute one appears once its 30 minutes come.
  syncMeetingRooms(app, Date.now() + 20 * MIN)
  const all = (await rooms(app, owner.session, app.channelId)) as unknown as ListedRoom[]
  assert.equal(all.filter((each) => each.meeting).length, 2)
})

test('only invited people read and join a meeting room; its call opens 5 minutes early', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 10)
  const room = await meetingRoom(app, owner.session)
  assert.ok(room)

  const locked = await call(app, outsider.session, 'GET', `/api/rooms/${room.id}/messages`)
  assert.equal(locked.statusCode, 403)
  assert.equal(locked.json().error.code, 'meeting_locked')
  const post = await call(app, outsider.session, 'POST', `/api/rooms/${room.id}/messages`, {
    body: 'hi',
  })
  assert.equal(post.json().error.code, 'meeting_locked')
  assert.equal(
    (await call(app, member.session, 'GET', `/api/rooms/${room.id}/messages`)).statusCode,
    200,
  )

  const early = await call(app, member.session, 'POST', `/api/rooms/${room.id}/voice-token`, {})
  assert.equal(early.statusCode, 403)
  assert.equal(early.json().error.code, 'meeting_not_open')
  assert.ok(early.json().error.opensAt)

  const stored = getRoom(app.db, room.id)
  assert.ok(stored)
  assert.deepEqual(readersOf(app.db, stored).sort(), [owner.user.id, member.user.id].sort())
})

test('a meeting starting within 5 minutes lets its guests into the call', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  await meet(app, owner.session, [member.user.id], 4)
  const room = await meetingRoom(app, owner.session)
  assert.ok(room)
  const token = await call(app, member.session, 'POST', `/api/rooms/${room.id}/voice-token`, {})
  assert.equal(token.statusCode, 200, token.body)
  const outside = await call(app, outsider.session, 'POST', `/api/rooms/${room.id}/voice-token`, {})
  assert.equal(outside.json().error.code, 'meeting_locked')
})

test('a meeting room is changed only through its meeting', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], 10)
  const room = await meetingRoom(app, owner.session)
  assert.ok(room)
  const rename = await call(app, owner.session, 'PATCH', `/api/rooms/${room.id}`, { name: 'x' })
  assert.equal(rename.json().error.code, 'meeting_room')
  assert.equal(
    (await call(app, owner.session, 'DELETE', `/api/rooms/${room.id}`)).json().error.code,
    'meeting_room',
  )

  await call(app, owner.session, 'PATCH', `/api/meetings/${meeting.id}`, { title: 'Roadmap' })
  assert.equal((await meetingRoom(app, owner.session))?.name, 'Roadmap')

  // Moved two hours out: the empty room goes until its time comes again.
  const later = Date.now() + 120 * MIN
  await call(app, owner.session, 'PATCH', `/api/meetings/${meeting.id}`, {
    startsAt: iso(later),
    endsAt: iso(later + 30 * MIN),
  })
  assert.equal(await meetingRoom(app, owner.session), undefined)
})

test('a meeting room closes after the end once its call is empty, and goes with a cancel', async (t) => {
  const app = await setup(t)
  const { owner, member } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], -5, 20)
  const room = await meetingRoom(app, owner.session)
  assert.ok(room)

  app.voice.join(room.id, member.user.id, 'sid-1')
  syncMeetingRooms(app, Date.now() + 30 * MIN)
  assert.ok(await meetingRoom(app, owner.session), 'people still talking keep it open')

  app.voice.leave(room.id, member.user.id)
  syncMeetingRooms(app, Date.now() + 30 * MIN)
  assert.equal(await meetingRoom(app, owner.session), undefined, 'closed once empty')
  const over = await call(app, member.session, 'POST', `/api/rooms/${room.id}/voice-token`, {})
  assert.equal(over.json().error.code, 'meeting_over')
  // Its chat stays readable for the guests.
  assert.equal(
    (await call(app, member.session, 'GET', `/api/rooms/${room.id}/messages`)).statusCode,
    200,
  )

  const other = await meet(app, owner.session, [member.user.id], 10)
  assert.ok(await meetingRoom(app, owner.session))
  await call(app, owner.session, 'DELETE', `/api/meetings/${other.id}`)
  assert.equal(await meetingRoom(app, owner.session), undefined)
  assert.equal(getRoom(app.db, room.id)?.meetingId, meeting.id)
})

test('someone not invited asks to join; the owner lets them in or says not now', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], -5)
  const knock = () => call(app, outsider.session, 'POST', `/api/meetings/${meeting.id}/knock`)
  const answer = (session: string, letIn: boolean) =>
    call(app, session, 'PUT', `/api/meetings/${meeting.id}/knocks/${outsider.user.id}`, { letIn })

  assert.equal(
    (await call(app, member.session, 'POST', `/api/meetings/${meeting.id}/knock`)).json().error
      .code,
    'already_invited',
  )
  assert.equal((await answer(owner.session, false)).json().error.code, 'no_knock')

  assert.equal((await knock()).statusCode, 204)
  assert.equal((await answer(member.session, true)).statusCode, 403, 'a guest cannot let people in')
  assert.equal((await answer(owner.session, false)).statusCode, 200)
  assert.equal((await answer(owner.session, true)).json().error.code, 'no_knock', 'answered once')

  // After Not now they may knock again at once.
  assert.equal((await knock()).statusCode, 204)
  const res = await answer(owner.session, true)
  assert.equal(res.statusCode, 200, res.body)
  assert.ok(res.json().meeting.invited.includes(outsider.user.id))
  assert.equal(res.json().meeting.answers[outsider.user.id], 'going')
  const room = await meetingRoom(app, outsider.session)
  assert.ok(room?.meeting?.guests.includes(outsider.user.id))
  assert.ok(room)
  assert.equal(
    (await call(app, outsider.session, 'GET', `/api/rooms/${room.id}/messages`)).statusCode,
    200,
  )
})

test('nobody knocks on a meeting whose room is not up', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], 90)
  const res = await call(app, outsider.session, 'POST', `/api/meetings/${meeting.id}/knock`)
  assert.equal(res.json().error.code, 'meeting_not_up')
})

test('the last one out ends the meeting; the meeting keeps who came and its chat', async (t) => {
  const app = await setup(t)
  const { owner, member, outsider } = await calendarOn(app)
  const meeting = await meet(app, owner.session, [member.user.id], -10)
  const room = await meetingRoom(app, owner.session)
  assert.ok(room)
  const voice = (event: 'participant_joined' | 'participant_left', userId: string) =>
    applyWebhookEvent(
      {
        event,
        room: { name: livekitRoomName(room.id) },
        participant: { identity: userId, sid: `sid-${userId}` },
      } as unknown as WebhookEvent,
      app,
    )
  voice('participant_joined', owner.user.id)
  voice('participant_joined', member.user.id)
  await call(app, member.session, 'POST', `/api/rooms/${room.id}/messages`, { body: 'Notes' })

  const end = () => call(app, owner.session, 'POST', `/api/meetings/${meeting.id}/end`)
  assert.equal((await end()).json().error.code, 'people_in_call')
  voice('participant_left', member.user.id)
  assert.equal(
    (await call(app, outsider.session, 'POST', `/api/meetings/${meeting.id}/end`)).statusCode,
    403,
  )
  const res = await end()
  assert.equal(res.statusCode, 200, res.body)
  const after = res.json().meeting
  assert.ok(after.endedAt)
  assert.ok(after.startedAt)
  assert.deepEqual(after.came.sort(), [owner.user.id, member.user.id].sort())
  assert.deepEqual(after.room, { id: room.id, closed: true })
  assert.equal(await meetingRoom(app, owner.session), undefined)

  // Its chat is kept to read, not to add to.
  const read = await call(app, member.session, 'GET', `/api/rooms/${room.id}/messages`)
  assert.equal(read.json().messages[0].body, 'Notes')
  const write = await call(app, member.session, 'POST', `/api/rooms/${room.id}/messages`, {
    body: 'More',
  })
  assert.equal(write.json().error.code, 'meeting_over')
  assert.equal((await end()).json().error.code, 'meeting_not_up')
})
