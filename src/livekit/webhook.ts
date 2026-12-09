import type { WebhookEvent } from 'livekit-server-sdk'
import type { Db } from '../db/database.ts'
import { getRoom } from '../db/rooms.ts'
import type { Hub } from '../realtime/hub.ts'
import type { VoicePresence } from './presence.ts'
import { roomIdFromLivekit } from './rooms.ts'

/** Applies a verified LiveKit webhook event to voice presence and broadcasts changes. */
export function applyWebhookEvent(
  event: WebhookEvent,
  deps: { db: Db; voice: VoicePresence; hub: Hub },
) {
  const roomId = roomIdFromLivekit(event.room?.name)
  if (!roomId) return
  const userId = event.participant?.identity
  const sid = event.participant?.sid

  switch (event.event) {
    case 'participant_joined': {
      if (!userId || !getRoom(deps.db, roomId)) return
      if (deps.voice.join(roomId, userId, sid ?? '')) {
        deps.hub.broadcast({ type: 'voice.joined', data: { roomId, userId } })
      }
      return
    }
    case 'participant_left': {
      if (!userId) return
      if (deps.voice.leave(roomId, userId, sid)) {
        deps.hub.broadcast({ type: 'voice.left', data: { roomId, userId } })
      }
      return
    }
    case 'room_finished': {
      for (const left of deps.voice.clear(roomId)) {
        deps.hub.broadcast({ type: 'voice.left', data: { roomId, userId: left } })
      }
      return
    }
  }
}
