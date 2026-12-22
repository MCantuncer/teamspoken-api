import type { FastifyInstance } from 'fastify'
import { deliver, type InboxData, type InboxKind } from '../inbox/inbox.ts'
import type { Ask, Comment } from './comments.ts'
import { followers } from './comments.ts'
import type { Item } from './tasks.ts'

/** The start of a comment, kept with the Inbox item; mentions stay `<@id>` for the app to name. */
export function excerptOf(body: string, chars = 160): string {
  if (body.length <= chars) return body
  // Never cut a mention in half.
  return `${body
    .slice(0, chars)
    .replace(/<@[0-9A-Z]*$/, '')
    .trimEnd()}…`
}

function tell(
  app: FastifyInstance,
  kind: InboxKind,
  item: Item,
  userIds: Iterable<string>,
  actorId: string | null,
  more: InboxData = {},
) {
  deliver(app, userIds, {
    channelId: item.channelId,
    kind,
    itemId: item.id,
    actorId,
    data: { title: item.title, key: item.key, ...more },
  })
}

/** Someone was given an item. */
export function notifyAssigned(app: FastifyInstance, item: Item, actorId: string) {
  if (item.assigneeId) tell(app, 'task.assigned', item, [item.assigneeId], actorId)
}

/** An item moved in the flow: its followers hear. */
export function notifyMoved(
  app: FastifyInstance,
  item: Item,
  from: string,
  to: string,
  actorId: string,
) {
  tell(app, 'task.moved', item, followers(app.db, item.id), actorId, { from, to })
}

/**
 * A new comment: people asked for input hear that; others it names hear they were named; the
 * rest of the followers hear there is a comment. Each person hears once.
 */
export function notifyComment(app: FastifyInstance, item: Item, comment: Comment, asked: string[]) {
  const actorId = comment.authorId
  const more = { excerpt: excerptOf(comment.body), commentId: comment.id }
  const named = comment.mentions.filter((id) => !asked.includes(id))
  tell(app, 'task.asked', item, asked, actorId, more)
  tell(app, 'task.mentioned', item, named, actorId, more)
  const told = new Set([...asked, ...named])
  tell(
    app,
    'task.commented',
    item,
    followers(app.db, item.id).filter((id) => !told.has(id)),
    actorId,
    more,
  )
}

/** Asks were answered: who asked hears, with the answer's words. */
export function notifyAnswered(app: FastifyInstance, item: Item, asks: Ask[], answer: Comment) {
  const askers = asks.flatMap((ask) => (ask.askerId ? [ask.askerId] : []))
  tell(app, 'task.answered', item, askers, answer.authorId, {
    excerpt: excerptOf(answer.body),
    commentId: answer.id,
  })
}

/** The last item blocking another is done: who has the waiting item hears it can start. */
export function notifyReady(app: FastifyInstance, item: Item, blocker: Item, actorId: string) {
  if (item.assigneeId)
    tell(app, 'task.ready', item, [item.assigneeId], actorId, { from: blocker.key })
}
