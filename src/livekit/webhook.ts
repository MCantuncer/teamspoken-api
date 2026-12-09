import type { WebhookEvent } from 'livekit-server-sdk'
import { getRole } from '../db/channels.ts'
import type { Db } from '../db/database.ts'
import { getRoom } from '../db/rooms.ts'
import type { Hub } from '../realtime/hub.ts'
import type { VoicePresence } from './presence.ts'
import { roomIdFromLivekit } from './rooms.ts'

/** Applies a verified LiveKit webhook event to voice presence and notifies the channel. */
export function applyWebhookEvent(
  event: WebhookEvent,
  deps: { db: Db; voice: VoicePresence; hub: Hub },
) {
  const roomId = roomIdFromLivekit(event.room?.name)
  if (!roomId) return
  const userId = event.participant?.identity
  const sid = event.participant?.sid
  // A deleted room's presence was already cleared, so there is no one to tell.
  const channelId = getRoom(deps.db, roomId)?.channelId

  switch (event.event) {
    case 'participant_joined': {
      // Ignore people who are no longer members (e.g. kicked with a still-valid token).
      if (!userId || !channelId || !getRole(deps.db, channelId, userId)) return
      if (deps.voice.join(roomId, userId, sid ?? '')) {
        deps.hub.toChannel(channelId, { type: 'voice.joined', data: { channelId, roomId, userId } })
      }
      return
    }
    case 'participant_left': {
      if (!userId) return
      if (deps.voice.leave(roomId, userId, sid) && channelId) {
        deps.hub.toChannel(channelId, { type: 'voice.left', data: { channelId, roomId, userId } })
      }
      return
    }
    case 'room_finished': {
      for (const left of deps.voice.clear(roomId)) {
        if (!channelId) continue
        deps.hub.toChannel(channelId, {
          type: 'voice.left',
          data: { channelId, roomId, userId: left },
        })
      }
      return
    }
  }
}
