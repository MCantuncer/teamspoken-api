import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser, requireSiteAdmin, requireUser } from '../auth/guards.ts'
import { endVoiceCalls, removeFromChannel } from '../channels/membership.ts'
import { announceMember } from '../channels/moderation.ts'
import {
  channelIdsOf,
  deleteChannel,
  ownedChannelIds,
  setRole,
  successorOf,
} from '../db/channels.ts'
import { fileKeysOfUploader } from '../db/files.ts'
import { listRemovedMessages } from '../db/messages.ts'
import { listOpenReports, resolveReports } from '../db/reports.ts'
import { listRooms } from '../db/rooms.ts'
import { deleteOtherSessions } from '../db/sessions.ts'
import { createSignInLink, SIGN_IN_LINK_TTL_MS, signInUrl } from '../db/signInLinks.ts'
import {
  banEmail,
  countSiteAdmins,
  deleteUser,
  getAdminUser,
  getAvatar,
  getUser,
  listAdminUsers,
  setAvatar,
  setSiteAdmin,
  siteAdminIds,
} from '../db/users.ts'
import { badRequest, conflict, notFound, parse } from '../errors.ts'
import { fileKeysOf, purgeFiles } from '../files/purge.ts'
import { announceReports, setOnHold } from '../safety/holds.ts'
import { taskFileKeys } from '../tasks/comments.ts'

const userParams = z.object({ id: z.string().min(1).max(64) })
const patchUserBody = z.object({ siteAdmin: z.boolean() })
const holdBody = z.object({ onHold: z.boolean() })

/**
 * The Admin page: site admins see every account and run the instance. Anyone else gets 404 here,
 * as if there were no such page. There is always at least one admin.
 */
export async function adminRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)
  app.addHook('preHandler', requireSiteAdmin)

  const withPresence = <T extends { id: string }>(user: T) => ({
    ...user,
    online: hub.isOnline(user.id),
  })

  app.get('/admin/users', async () => ({ users: listAdminUsers(db).map(withPresence) }))

  /** Makes someone a site admin, or takes it away (also from yourself), never from the last one. */
  app.patch('/admin/users/:id', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    const { siteAdmin } = parse(patchUserBody, request.body)
    const user = db.transaction(() => {
      const target = getAdminUser(db, id)
      if (!target) throw notFound('User')
      if (target.siteAdmin && !siteAdmin && countSiteAdmins(db) === 1) {
        throw conflict('last_admin', 'There must be at least one admin')
      }
      setSiteAdmin(db, id, siteAdmin)
      return getAdminUser(db, id)
    })()
    if (!user) throw notFound('User')
    hub.toUsers([id], { type: 'account.updated', data: { siteAdmin } })
    app.log.info({ by: me.id, userId: id, siteAdmin }, 'site admin changed')
    return { user: withPresence(user) }
  })

  /** A one-time sign-in link for the account (15 minutes), for a friend locked out of it. */
  app.post('/admin/users/:id/sign-in-link', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    if (!getAdminUser(db, id)) throw notFound('User')
    const url = signInUrl(app.config.PUBLIC_URL, createSignInLink(db, id))
    app.log.info({ by: me.id, userId: id }, 'sign-in link made by an admin')
    return { url, expiresAt: new Date(Date.now() + SIGN_IN_LINK_TTL_MS).toISOString() }
  })

  /**
   * Open reports, grouped by the person reported. Only here does anyone see a reported message's
   * text, and each look is logged.
   */
  app.get('/admin/reports', async (request) => {
    const me = currentUser(request)
    const people = listOpenReports(db)
    app.log.info({ by: me.id, people: people.length }, 'reports viewed')
    return { people }
  })

  /**
   * Messages managers and up removed in the last 30 days, with their text. Only here does anyone
   * see it again, and each look is logged.
   */
  app.get('/admin/removed-messages', async (request) => {
    const me = currentUser(request)
    const messages = listRemovedMessages(db)
    app.log.info({ by: me.id, messages: messages.length }, 'removed messages viewed')
    return { messages }
  })

  /** Puts an account on hold (reads and listens only), or lifts the hold. */
  app.post('/admin/users/:id/hold', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    const { onHold } = parse(holdBody, request.body)
    if (id === me.id) throw badRequest('invalid_target', 'You cannot put yourself on hold')
    if (!getAdminUser(db, id)) throw notFound('User')
    setOnHold(app, id, onHold, me.id)
    const user = getAdminUser(db, id)
    if (!user) throw notFound('User')
    return { user: withPresence(user) }
  })

  /** Closes the reports on someone without action, and lifts their hold. */
  app.post('/admin/users/:id/dismiss-reports', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    if (!getAdminUser(db, id)) throw notFound('User')
    const closed = resolveReports(db, id, me.id, 'dismissed')
    setOnHold(app, id, false, me.id)
    announceReports(app, siteAdminIds(db))
    app.log.info({ by: me.id, userId: id, closed }, 'reports dismissed')
    return { ok: true }
  })

  /**
   * Takes a reported photo down: the person goes back to their portrait tile, everyone is told, and
   * the bytes leave storage. They may upload another.
   */
  app.delete('/admin/users/:id/avatar', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    if (!getAdminUser(db, id)) throw notFound('User')
    const previous = setAvatar(db, id, null)
    if (previous) purgeFiles(app, [previous])
    const updated = getUser(db, id)
    if (updated) hub.toContacts(id, { type: 'user.updated', data: updated })
    app.log.info({ by: me.id, userId: id }, 'photo removed by an admin')
    const user = getAdminUser(db, id)
    if (!user) throw notFound('User')
    return { user: withPresence(user) }
  })

  /** Removes an account for good (see DELETE below). */
  app.delete('/admin/users/:id', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    removeAccount(me.id, id)
    app.log.info({ by: me.id, userId: id }, 'account removed by an admin')
    return { ok: true }
  })

  /** Removes an account for abuse: as DELETE, and its email can never sign up again. */
  app.post('/admin/users/:id/ban', async (request) => {
    const me = currentUser(request)
    const { id } = parse(userParams, request.params)
    const email = getAdminUser(db, id)?.email ?? null
    // Removal checks come first (not yourself, not the last admin); the email is banned after.
    removeAccount(me.id, id)
    if (email) banEmail(db, email, me.id)
    announceReports(app, siteAdminIds(db))
    app.log.info({ by: me.id, userId: id }, 'account banned by an admin')
    return { ok: true }
  })

  /**
   * Removes an account for good: its messages, images and voice messages go with it. Each channel it owned passes to its
   * highest-ranked, longest-standing member; a channel with nobody else in it is deleted.
   */
  function removeAccount(myId: string, id: string) {
    if (id === myId) throw badRequest('invalid_target', 'You cannot remove your own account here')
    const target = getAdminUser(db, id)
    if (!target) throw notFound('User')
    if (target.siteAdmin && countSiteAdmins(db) === 1) {
      throw conflict('last_admin', 'There must be at least one admin')
    }
    const { handedOver, deleted } = db.transaction(() => {
      const handedOver: { channelId: string; userId: string }[] = []
      const deleted: { channelId: string; roomIds: string[]; keys: string[] }[] = []
      for (const channelId of ownedChannelIds(db, id)) {
        const next = successorOf(db, channelId, id)
        if (next) {
          // One owner per channel: the old one steps down before the new one steps up.
          setRole(db, channelId, id, 'member')
          setRole(db, channelId, next, 'owner')
          handedOver.push({ channelId, userId: next })
        } else {
          const roomIds = listRooms(db, channelId).map((room) => room.id)
          deleted.push({
            channelId,
            roomIds,
            keys: [...fileKeysOf(app, roomIds), ...taskFileKeys(db, { channelId })],
          })
          deleteChannel(db, channelId)
        }
      }
      return { handedOver, deleted }
    })()

    for (const { channelId, roomIds, keys } of deleted) {
      endVoiceCalls(app, roomIds)
      purgeFiles(app, keys)
      hub.toUsers([id], { type: 'channel.deleted', data: { id: channelId } })
    }
    for (const { channelId, userId } of handedOver) announceMember(app, channelId, userId)
    // Out of every channel the usual way: calls end for them and everyone is told.
    for (const channelId of channelIdsOf(db, id)) removeFromChannel(app, channelId, id, true)
    for (const hash of deleteOtherSessions(db, id)) hub.disconnectSession(hash)
    // Their images and voice messages go with their messages: the rows by cascade, the bytes here.
    const keys = [...fileKeysOfUploader(db, id), ...taskFileKeys(db, { uploaderId: id })]
    const photo = getAvatar(db, id)?.key
    if (photo) keys.push(photo)
    deleteUser(db, id)
    purgeFiles(app, keys)
  }
}
