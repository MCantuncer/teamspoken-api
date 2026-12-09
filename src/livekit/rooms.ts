const PREFIX = 'room_'

/** LiveKit room name for a TeamSpoken room. */
export const livekitRoomName = (roomId: string) => `${PREFIX}${roomId}`

/** TeamSpoken room id from a LiveKit room name, or undefined if it is not one of ours. */
export const roomIdFromLivekit = (name: string | undefined) =>
  name?.startsWith(PREFIX) ? name.slice(PREFIX.length) || undefined : undefined
