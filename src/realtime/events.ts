import type { Channel, ChannelMember, MyChannel } from '../db/channels.ts'
import type { Message } from '../db/messages.ts'
import type { Room } from '../db/rooms.ts'
import type { User } from '../db/users.ts'

export type RoomWithVoice = Room & { voice: string[] }
export type MemberWithPresence = ChannelMember & { online: boolean }

/**
 * Every server → client WebSocket event, as `{ type, data }`. Channel-scoped
 * events go only to that channel's current members.
 */
export type ServerEvent =
  | { type: 'channel.created'; data: MyChannel }
  | { type: 'channel.updated'; data: Channel }
  | { type: 'channel.deleted'; data: { id: string } }
  | { type: 'dock.updated'; data: { channelIds: string[] } }
  | { type: 'member.joined'; data: { channelId: string; member: MemberWithPresence } }
  | { type: 'member.updated'; data: { channelId: string; member: MemberWithPresence } }
  | { type: 'member.left'; data: { channelId: string; userId: string; kicked: boolean } }
  | { type: 'room.created'; data: RoomWithVoice }
  | { type: 'room.updated'; data: RoomWithVoice }
  | { type: 'room.deleted'; data: { id: string; channelId: string } }
  | { type: 'message.created'; data: Message }
  | { type: 'message.updated'; data: Message }
  | { type: 'message.deleted'; data: { id: string; roomId: string } }
  /** Someone is writing in a room. Not sent to them. It lapses on its own after a few seconds. */
  | { type: 'typing.started'; data: { roomId: string; userId: string } }
  | { type: 'voice.joined'; data: { channelId: string; roomId: string; userId: string } }
  | { type: 'voice.left'; data: { channelId: string; roomId: string; userId: string } }
  | { type: 'user.updated'; data: User }
  | { type: 'presence.online'; data: { userId: string } }
  | { type: 'presence.offline'; data: { userId: string } }
