import { AccessToken } from 'livekit-server-sdk'
import type { Config } from '../config.ts'
import type { User } from '../db/users.ts'
import { livekitRoomName } from './rooms.ts'

export const VOICE_TOKEN_TTL = '6h'

/** A LiveKit join token scoped to one room. Identity = user id, name = nickname. */
export async function createVoiceToken(config: Config, user: User, roomId: string) {
  const token = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: user.id,
    name: user.nickname,
    ttl: VOICE_TOKEN_TTL,
  })
  token.addGrant({
    room: livekitRoomName(roomId),
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  })
  return token.toJwt()
}
