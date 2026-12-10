import type { Config } from '../config.ts'
import type { Db } from '../db/database.ts'
import { listAllRoomIds } from '../db/rooms.ts'
import type { VoicePresence } from './presence.ts'
import { livekitRoomName } from './rooms.ts'
import { roomService } from './service.ts'

/**
 * Seeds voice presence from LiveKit's own state, so a restarted API does not
 * forget who is in a call. Webhooks keep it current from then on.
 */
export async function syncVoicePresence(config: Config, db: Db, voice: VoicePresence) {
  const client = roomService(config)
  for (const roomId of listAllRoomIds(db)) {
    const participants = await client.listParticipants(livekitRoomName(roomId)).catch(() => [])
    for (const participant of participants) {
      voice.join(roomId, participant.identity, participant.sid)
    }
  }
}
