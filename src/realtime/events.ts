import type { Message } from '../db/messages.ts'
import type { Room } from '../db/rooms.ts'
import type { User } from '../db/users.ts'

/** Every server → client WebSocket event, as `{ type, data }`. */
export type ServerEvent =
  | { type: 'message.created'; data: Message }
  | { type: 'message.updated'; data: Message }
  | { type: 'message.deleted'; data: { id: string; roomId: string } }
  | { type: 'room.created'; data: Room & { voice: string[] } }
  | { type: 'room.updated'; data: Room & { voice: string[] } }
  | { type: 'room.deleted'; data: { id: string } }
  | { type: 'voice.joined'; data: { roomId: string; userId: string } }
  | { type: 'voice.left'; data: { roomId: string; userId: string } }
  | { type: 'user.updated'; data: User }
  | { type: 'presence.online'; data: { userId: string } }
  | { type: 'presence.offline'; data: { userId: string } }
