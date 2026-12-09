import { RoomServiceClient } from 'livekit-server-sdk'
import type { Config } from '../config.ts'
import type { Db } from '../db/database.ts'
import { listRooms } from '../db/rooms.ts'
import type { VoicePresence } from './presence.ts'
import { livekitRoomName } from './rooms.ts'

/**
 * Seeds voice presence from LiveKit's own state, so a restarted API does not
 * forget who is in a call. Webhooks keep it current from then on.
 */
export async function syncVoicePresence(config: Config, db: Db, voice: VoicePresence) {
  const host = config.LIVEKIT_URL.replace(/^ws(s?):\/\//, 'http$1://')
  const client = new RoomServiceClient(host, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET)
  for (const room of listRooms(db)) {
    const participants = await client.listParticipants(livekitRoomName(room.id)).catch(() => [])
    for (const participant of participants) {
      voice.join(room.id, participant.identity, participant.sid)
    }
  }
}
