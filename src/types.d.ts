import type { TimeOutTimers } from './channels/moderation.ts'
import type { Config } from './config.ts'
import type { Db } from './db/database.ts'
import type { User } from './db/users.ts'
import type { Mailer } from './email/mailer.ts'
import type { FileStore } from './files/store.ts'
import type { VoicePresence } from './livekit/presence.ts'
import type { Hub } from './realtime/hub.ts'

declare module 'fastify' {
  interface FastifyInstance {
    config: Config
    db: Db
    hub: Hub
    voice: VoicePresence
    mailer: Mailer
    timeOuts: TimeOutTimers
    /** Object storage for images and voice messages; null when it is not set up. */
    files: FileStore | null
  }
  interface FastifyRequest {
    /** Set by the requireUser guard. */
    user: User | null
    /** SHA-256 hash of the session token, set by the requireUser guard. */
    sessionHash: string | null
  }
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Skip the "state-changing requests must be application/json" CSRF check. */
    allowNonJson?: boolean
  }
}
