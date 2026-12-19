import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { atLeast, currentUser, requireUser } from '../auth/guards.ts'
import { memberIds } from '../db/channels.ts'
import { AppError, forbidden, notFound, parse } from '../errors.ts'
import { purgeFiles } from '../files/purge.ts'
import {
  answerAsks,
  closeAsk,
  createAsks,
  createComment,
  editComment,
  follow,
  followers,
  getAsk,
  getComment,
  listAsks,
  listComments,
  listHistory,
  removeComment,
  unfollow,
} from '../tasks/comments.ts'
import { notifyAnswered, notifyComment } from '../tasks/notify.ts'
import type { Item } from '../tasks/tasks.ts'
import { checkCanWrite, itemAccess } from './tasks.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })

/** People named in a comment: `<@` their id `>`. */
const MENTION = /<@([0-9A-HJKMNP-TV-Z]{26})>/g
const body = z.string().trim().max(10_000)
const commentBody = z
  .object({
    body: body.default(''),
    parentId: z.string().min(1).max(64).nullable().default(null),
    /** Ask the people it names for their input. */
    ask: z.boolean().default(false),
    fileIds: z.array(z.string().min(1).max(64)).max(6).default([]),
  })
  .refine((each) => each.body.length > 0 || each.fileIds.length > 0, {
    message: 'A comment needs words or an image',
  })
const commentPatch = z.object({ body: body.min(1) })

/**
 * Comments on an item, with one level of replies, images and code; asking the people a comment
 * names for their input; following an item; and its history.
 */
export async function taskCommentRoutes(app: FastifyInstance) {
  const { db, hub } = app
  app.addHook('preHandler', requireUser)

  const activityChanged = (item: Item) =>
    hub.toChannel(item.channelId, {
      type: 'item.activity',
      data: { itemId: item.id, channelId: item.channelId },
    })

  /** The channel's members a body names, each once, in the order named. */
  const mentionsIn = (text: string, channelId: string): string[] => {
    const named = [...new Set([...text.matchAll(MENTION)].map((match) => match[1] as string))]
    if (!named.length) return []
    const members = new Set(memberIds(db, channelId))
    return named.filter((id) => members.has(id))
  }

  const commentAccess = (request: FastifyRequest, id: string) => {
    const comment = getComment(db, id)
    if (!comment) throw notFound('Comment')
    try {
      return { comment, ...itemAccess(request, comment.itemId) }
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) throw notFound('Comment')
      throw error
    }
  }

  app.get('/items/:id/activity', async (request) => {
    const { item } = itemAccess(request, parse(idParams, request.params).id)
    return {
      comments: listComments(db, item.id),
      asks: listAsks(db, item.id),
      history: listHistory(db, item.id),
      followers: followers(db, item.id),
    }
  })

  app.post(
    '/items/:id/comments',
    { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const { item } = itemAccess(request, parse(idParams, request.params).id)
      checkCanWrite(request, item.channelId)
      const input = parse(commentBody, request.body)
      const userId = currentUser(request).id
      // A reply to a reply joins its thread: replies go one level deep.
      let parentId = input.parentId
      if (parentId) {
        const parent = getComment(db, parentId)
        if (!parent || parent.itemId !== item.id) {
          throw new AppError(400, 'bad_parent', 'Reply to a comment on this item')
        }
        parentId = parent.parentId ?? parent.id
      }
      const mentions = mentionsIn(input.body, item.channelId)
      const asked = input.ask ? mentions.filter((id) => id !== userId) : []
      if (input.ask && !asked.length) {
        throw new AppError(400, 'no_one_to_ask', 'Name someone in the channel to ask for input')
      }
      const comment = createComment(db, {
        itemId: item.id,
        authorId: userId,
        parentId,
        body: input.body,
        mentions,
        fileIds: input.fileIds,
      })
      if (!comment) throw new AppError(400, 'bad_file', 'Attach images you uploaded to this item')
      // Their comment answers what was asked of them here.
      const answered = answerAsks(db, { itemId: item.id, userId, answerId: comment.id })
      if (asked.length)
        createAsks(db, { itemId: item.id, commentId: comment.id, askerId: userId, userIds: asked })
      // Who comments, and who is named, follow the item.
      for (const id of [userId, ...mentions]) follow(db, item.id, id)
      notifyComment(app, item, comment, asked)
      if (answered.length) notifyAnswered(app, item, answered, comment)
      activityChanged(item)
      return reply.code(201).send({ comment })
    },
  )

  app.patch('/comments/:id', async (request) => {
    const { comment, item } = commentAccess(request, parse(idParams, request.params).id)
    if (comment.authorId !== currentUser(request).id || comment.removed) {
      throw forbidden('Only who wrote a comment edits it')
    }
    checkCanWrite(request, item.channelId)
    const { body: text } = parse(commentPatch, request.body)
    const edited = editComment(db, comment.id, {
      body: text,
      mentions: mentionsIn(text, item.channelId),
    })
    activityChanged(item)
    return { comment: edited }
  })

  /** Who wrote it, and the channel's admins, remove a comment. */
  app.delete('/comments/:id', async (request) => {
    const { comment, item, role } = commentAccess(request, parse(idParams, request.params).id)
    if (comment.authorId !== currentUser(request).id && !atLeast(role, 'admin')) {
      throw forbidden('Only who wrote it and the channel’s admins remove a comment')
    }
    purgeFiles(app, removeComment(db, comment.id))
    activityChanged(item)
    return { ok: true }
  })

  /** An ask settled elsewhere: who asked, who was asked, or an admin closes it. */
  app.post('/asks/:id/close', async (request) => {
    const ask = getAsk(db, parse(idParams, request.params).id)
    if (!ask) throw notFound('Ask')
    const { item, role } = itemAccess(request, ask.itemId)
    const userId = currentUser(request).id
    if (ask.askerId !== userId && ask.userId !== userId && !atLeast(role, 'admin')) {
      throw forbidden('Only who asked, or who was asked, closes it')
    }
    const closed = closeAsk(db, ask.id)
    activityChanged(item)
    return { ask: closed }
  })

  app.put('/items/:id/follow', async (request) => {
    const { item } = itemAccess(request, parse(idParams, request.params).id)
    if (follow(db, item.id, currentUser(request).id)) activityChanged(item)
    return { followers: followers(db, item.id) }
  })

  app.delete('/items/:id/follow', async (request) => {
    const { item } = itemAccess(request, parse(idParams, request.params).id)
    if (unfollow(db, item.id, currentUser(request).id)) activityChanged(item)
    return { followers: followers(db, item.id) }
  })
}
