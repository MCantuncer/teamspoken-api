import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { atLeast, currentUser, requireUser } from '../auth/guards.ts'
import { AppError, forbidden, notFound, parse } from '../errors.ts'
import { ITEM_TYPES, PRIORITIES } from '../tasks/tasks.ts'
import {
  COLUMNS,
  clearLayout,
  countViews,
  createView,
  deleteView,
  getView,
  layoutFor,
  listViews,
  saveLayout,
} from '../tasks/views.ts'
import { projectAccess } from './tasks.ts'

const idParams = z.object({ id: z.string().min(1).max(64) })

/** Most saved views one person keeps on a project. */
const MAX_VIEWS = 20

const filter = z
  .object({
    text: z.string().trim().max(100).optional(),
    people: z.array(z.string().min(1).max(64)).max(50).optional(),
    priorities: z.array(z.enum(PRIORITIES)).max(PRIORITIES.length).optional(),
    types: z.array(z.enum(ITEM_TYPES)).max(ITEM_TYPES.length).optional(),
    /** Epic ids; 'none' for items with no epic. */
    epics: z.array(z.string().min(1).max(64)).max(50).optional(),
    due: z.enum(['overdue', 'today', 'week', 'none']).optional(),
  })
  .strict()
  .refine(
    (each) => Object.values(each).some((value) => (Array.isArray(value) ? value.length : value)),
    {
      message: 'A view needs at least one filter',
    },
  )
const viewBody = z.object({ name: z.string().trim().min(1).max(40), filter })
const layoutBody = z.object({
  columns: z.array(z.enum(COLUMNS)).max(COLUMNS.length),
})

/**
 * Saved views (one person's named filters) and the list's columns (one person's own, or the
 * project's default that an admin sets) for a project's items.
 */
export async function taskViewRoutes(app: FastifyInstance) {
  const { db } = app
  app.addHook('preHandler', requireUser)

  app.get('/projects/:id/views', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    return { views: listViews(db, project.id, currentUser(request).id) }
  })

  app.post('/projects/:id/views', async (request, reply) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    const body = parse(viewBody, request.body)
    const userId = currentUser(request).id
    if (countViews(db, project.id, userId) >= MAX_VIEWS) {
      throw new AppError(409, 'too_many_views', `Keep up to ${MAX_VIEWS} saved views on a project`)
    }
    const view = createView(db, {
      projectId: project.id,
      userId,
      name: body.name,
      filter: body.filter,
    })
    return reply.code(201).send({ view })
  })

  app.delete('/views/:id', async (request, reply) => {
    const { id } = parse(idParams, request.params)
    const view = getView(db, id)
    if (!view || view.user_id !== currentUser(request).id) throw notFound('View')
    deleteView(db, view.id)
    return reply.code(204).send()
  })

  app.get('/projects/:id/columns', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    return layoutFor(db, project.id, currentUser(request).id)
  })

  /** My own columns. */
  app.put('/projects/:id/columns', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    const { columns } = parse(layoutBody, request.body)
    const userId = currentUser(request).id
    saveLayout(db, project.id, userId, columns)
    return layoutFor(db, project.id, userId)
  })

  /** Back to the project's default. */
  app.delete('/projects/:id/columns', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project } = projectAccess(request, id)
    const userId = currentUser(request).id
    clearLayout(db, project.id, userId)
    return layoutFor(db, project.id, userId)
  })

  /** The project's default, for everyone without their own: the channel's admins. */
  app.put('/projects/:id/columns/default', async (request) => {
    const { id } = parse(idParams, request.params)
    const { project, role } = projectAccess(request, id)
    if (!atLeast(role, 'admin'))
      throw forbidden('Only the channel’s admins set the project’s columns')
    const { columns } = parse(layoutBody, request.body)
    saveLayout(db, project.id, null, columns)
    return layoutFor(db, project.id, currentUser(request).id)
  })
}
