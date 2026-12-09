import { RoomServiceClient } from 'livekit-server-sdk'
import type { Config } from '../config.ts'
import { livekitRoomName } from './rooms.ts'

/** LiveKit's server API client (HTTP on the same host as the signalling URL). */
export function roomService(config: Config) {
  const host = config.LIVEKIT_URL.replace(/^ws(s?):\/\//, 'http$1://')
  return new RoomServiceClient(host, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET)
}

/**
 * Disconnects a user from the given rooms' voice calls, e.g. after a kick.
 * Best effort: resolves with the rooms that could not be reached.
 */
export async function disconnectFromVoice(
  config: Config,
  roomIds: string[],
  userId: string,
): Promise<string[]> {
  if (roomIds.length === 0) return []
  const client = roomService(config)
  const results = await Promise.allSettled(
    roomIds.map((roomId) => client.removeParticipant(livekitRoomName(roomId), userId)),
  )
  return roomIds.filter((_, index) => results[index]?.status === 'rejected')
}

/** Ends the given rooms' voice calls, disconnecting everyone. Resolves with the failures. */
export async function closeVoiceRooms(config: Config, roomIds: string[]): Promise<string[]> {
  if (roomIds.length === 0) return []
  const client = roomService(config)
  const results = await Promise.allSettled(
    roomIds.map((roomId) => client.deleteRoom(livekitRoomName(roomId))),
  )
  return roomIds.filter((_, index) => results[index]?.status === 'rejected')
}
