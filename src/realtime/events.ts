import type { RoomMeeting } from '../calendar/meetingRooms.ts'
import type { Meeting } from '../calendar/meetings.ts'
import type { Channel, ChannelMember, MyChannel } from '../db/channels.ts'
import type { Message } from '../db/messages.ts'
import type { Room } from '../db/rooms.ts'
import type { User } from '../db/users.ts'
import type { InboxItem } from '../inbox/inbox.ts'
import type { Link } from '../tasks/links.ts'
import type { Sprint } from '../tasks/sprints.ts'
import type { Item, Project } from '../tasks/tasks.ts'

/** A knock on a meeting room's door. */
export type MeetingKnock = { meetingId: string; channelId: string; roomId: string; userId: string }

/** A room as the app gets it: who is in its call, and its meeting when it is a one-time room. */
export type RoomWithVoice = Room & { voice: string[]; meeting: RoomMeeting | null }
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
  | {
      type: 'member.left'
      data: { channelId: string; userId: string; kicked: boolean; banned: boolean }
    }
  /** Calendar, to the channel's members: a meeting was made, changed or cancelled. */
  | { type: 'meeting.created'; data: Meeting }
  | { type: 'meeting.updated'; data: Meeting }
  | { type: 'meeting.deleted'; data: { id: string; channelId: string } }
  /** Someone not invited asks to join a meeting's room: to its owner (and admins in its call). */
  | { type: 'meeting.knocked'; data: MeetingKnock }
  /** A knock was answered: to the person who knocked and to everyone who heard it. */
  | { type: 'meeting.knockAnswered'; data: MeetingKnock & { letIn: boolean; by: string } }
  /** Tasks, to the channel's members: projects and their items. */
  | { type: 'project.created'; data: Project }
  | { type: 'project.updated'; data: Project }
  | { type: 'project.deleted'; data: { id: string; channelId: string } }
  | { type: 'item.created'; data: Item }
  | { type: 'item.updated'; data: Item }
  | { type: 'item.deleted'; data: { id: string; channelId: string; projectId: string } }
  /** An item's comments, asks, followers or history changed: read them again. */
  | { type: 'item.activity'; data: { itemId: string; channelId: string } }
  /** A link between two items, made or taken away. */
  | { type: 'link.created'; data: Link & { channelId: string } }
  | { type: 'link.deleted'; data: Link & { channelId: string } }
  | { type: 'sprint.created'; data: Sprint }
  | { type: 'sprint.updated'; data: Sprint }
  | { type: 'sprint.deleted'; data: { id: string; channelId: string; projectId: string } }
  /** Something new in my Inbox; and items I read in another tab. */
  | { type: 'inbox.added'; data: InboxItem }
  | { type: 'inbox.read'; data: { ids: string[] } }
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
  /** To the moved person only: a manager moved them to another room's call; their app follows. */
  | { type: 'voice.moved'; data: { channelId: string; roomId: string; by: string } }
  /** To the sharer only: a manager stopped their screen share; their app ends it. */
  | { type: 'share.stopped'; data: { channelId: string; roomId: string; by: string } }
  | { type: 'user.updated'; data: User }
  /**
   * To the account's own sockets: a site admin made them one or took it away, or the account was
   * put on hold or let go.
   */
  | { type: 'account.updated'; data: { siteAdmin: boolean } | { onHold: boolean } }
  /** To site admins: the number of people with open reports changed. */
  | { type: 'reports.updated'; data: { open: number } }
  | { type: 'presence.online'; data: { userId: string } }
  | { type: 'presence.offline'; data: { userId: string } }
