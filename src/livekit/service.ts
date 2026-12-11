import { RoomServiceClient, TrackSource } from 'livekit-server-sdk'
import type { Config } from '../config.ts'
import { livekitRoomName } from './rooms.ts'
import { publishSources, type VoiceRights } from './tokens.ts'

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

/**
 * Applies a member's voice rights to the call they are in now: a time-out takes away publishing,
 * a mute the microphone. LiveKit drops what is no longer allowed; the microphone is also muted at
 * once, so nobody hears the rest of a sentence.
 */
export async function applyVoiceRights(
  config: Config,
  roomId: string,
  userId: string,
  rights: VoiceRights,
) {
  const client = roomService(config)
  const room = livekitRoomName(roomId)
  const sources = publishSources(rights)
  await client.updateParticipant(room, userId, undefined, {
    canSubscribe: true,
    canPublishData: true,
    canPublish: rights.speak,
    canPublishSources: rights.speak && sources ? sources : [],
  })
  if (rights.speak && rights.mic) return
  const silenced = rights.speak
    ? [TrackSource.MICROPHONE]
    : [
        TrackSource.MICROPHONE,
        TrackSource.CAMERA,
        TrackSource.SCREEN_SHARE,
        TrackSource.SCREEN_SHARE_AUDIO,
      ]
  await muteTracks(client, room, userId, silenced)
}

/** Mutes the member's screen share (picture and sound) in the room's call. */
export async function muteScreenShare(config: Config, roomId: string, userId: string) {
  await muteTracks(roomService(config), livekitRoomName(roomId), userId, [
    TrackSource.SCREEN_SHARE,
    TrackSource.SCREEN_SHARE_AUDIO,
  ])
}

async function muteTracks(
  client: RoomServiceClient,
  room: string,
  userId: string,
  sources: TrackSource[],
) {
  const participant = await client.getParticipant(room, userId)
  const tracks = participant.tracks.filter(
    (track) => sources.includes(track.source) && !track.muted,
  )
  await Promise.all(tracks.map((track) => client.mutePublishedTrack(room, userId, track.sid, true)))
}
