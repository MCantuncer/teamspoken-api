import type { FastifyInstance } from 'fastify'
import { syncVoiceRights } from '../channels/moderation.ts'
import { channelIdsOf } from '../db/channels.ts'
import { countOpenReports } from '../db/reports.ts'
import { createdAtOf, getUser, setHeld } from '../db/users.ts'

const HOUR_MS = 60 * 60 * 1000

/** True while the account is younger than NEW_ACCOUNT_HOURS: it gets the tighter limits. */
export function isNewAccount(app: FastifyInstance, userId: string): boolean {
  const createdAt = createdAtOf(app.db, userId)
  return createdAt !== null && Date.now() - createdAt < app.config.NEW_ACCOUNT_HOURS * HOUR_MS
}

/**
 * Puts the account on hold (or lifts it): it reads and listens only, everywhere, until a site
 * admin decides. Their app is told, and their mic closes in any call they are in now.
 */
export function setOnHold(app: FastifyInstance, userId: string, onHold: boolean, by: string) {
  if (!setHeld(app.db, userId, onHold)) return false
  app.hub.toUsers([userId], { type: 'account.updated', data: { onHold } })
  // A photo is hidden while the account is on hold, and comes back when the hold is lifted.
  const user = getUser(app.db, userId)
  if (user) app.hub.toContacts(userId, { type: 'user.updated', data: user })
  for (const channelId of channelIdsOf(app.db, userId)) syncVoiceRights(app, channelId, userId)
  app.log.info({ userId, onHold, by }, onHold ? 'account put on hold' : 'account hold lifted')
  return true
}

/** Tells every site admin's app how many people have open reports, for the Admin page badge. */
export function announceReports(app: FastifyInstance, adminIds: string[]) {
  app.hub.toUsers(adminIds, { type: 'reports.updated', data: { open: countOpenReports(app.db) } })
}
