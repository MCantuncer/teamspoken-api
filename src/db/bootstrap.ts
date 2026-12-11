import { randomAvatarColor } from '../auth/profile.ts'
import { createChannelWithLounge, findEmptyChannel } from './channels.ts'
import type { Db } from './database.ts'
import { createInvite, findBootstrapInvite } from './invites.ts'
import { deleteExpiredSessions } from './sessions.ts'
import { deleteExpiredSignInLinks } from './signInLinks.ts'
import { countUsers } from './users.ts'

export const DEFAULT_CHANNEL_NAME = 'My channel'

/**
 * First-start setup. While nobody has signed up yet, makes sure there is a
 * channel nobody has joined (seeded as "My channel" with a "Lounge" room) and a
 * single-use invite for it, and returns that invite's code. Whoever joins a
 * channel with no members becomes its owner.
 */
export function bootstrap(db: Db): { ownerInviteCode: string | null } {
  return db.transaction(() => {
    deleteExpiredSessions(db)
    deleteExpiredSignInLinks(db)
    if (countUsers(db) > 0) return { ownerInviteCode: null }
    const channel =
      findEmptyChannel(db) ??
      createChannelWithLounge(db, {
        name: DEFAULT_CHANNEL_NAME,
        initials: null,
        color: randomAvatarColor(),
      })
    const existing = findBootstrapInvite(db, channel.id)
    const code =
      existing?.code ??
      createInvite(db, { channelId: channel.id, createdBy: null, maxUses: 1, expiresAt: null })
    return { ownerInviteCode: code }
  })()
}
