import { AccessToken, TrackSource } from 'livekit-server-sdk'
import type { Config } from '../config.ts'
import type { User } from '../db/users.ts'
import { livekitRoomName } from './rooms.ts'

export const VOICE_TOKEN_TTL = '6h'

/**
 * What a member may send in a call. `speak: false` (timed out): listen only. `mic: false` (muted by
 * a manager): everything but the microphone.
 */
export type VoiceRights = { speak: boolean; mic: boolean }

export const FULL_RIGHTS: VoiceRights = { speak: true, mic: true }

/** LiveKit's names for the sources a member may publish; undefined means all of them. */
export function publishSources(rights: VoiceRights): TrackSource[] | undefined {
  return rights.mic
    ? undefined
    : [TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]
}

/** A LiveKit join token scoped to one room. Identity = user id, name = nickname. */
export async function createVoiceToken(
  config: Config,
  user: User,
  roomId: string,
  rights: VoiceRights = FULL_RIGHTS,
) {
  const token = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: user.id,
    name: user.nickname,
    ttl: VOICE_TOKEN_TTL,
  })
  const sources = publishSources(rights)
  token.addGrant({
    room: livekitRoomName(roomId),
    roomJoin: true,
    canPublish: rights.speak,
    canSubscribe: true,
    canPublishData: true,
    ...(rights.speak && sources ? { canPublishSources: sources } : {}),
  })
  return token.toJwt()
}
