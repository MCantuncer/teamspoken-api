import type { FastifyInstance } from 'fastify'
import { fileKeysOfRooms, takeUnsentFiles } from '../db/files.ts'
import { takeUnsentTaskFiles } from '../tasks/comments.ts'

/** Deletes stored bytes in the background; a failure is logged, never shown to the person. */
export function purgeFiles(app: FastifyInstance, keys: string[]) {
  const { files } = app
  if (!files || !keys.length) return
  void Promise.allSettled(keys.map((key) => files.delete(key))).then((results) => {
    const failed = results.filter((result) => result.status === 'rejected').length
    if (failed) app.log.warn({ failed }, 'could not delete some stored files')
  })
}

/** Before rooms go (deleting a room or its channel): their files' keys, to purge after. */
export const fileKeysOf = (app: FastifyInstance, roomIds: string[]) =>
  fileKeysOfRooms(app.db, roomIds)

/** Uploads that no message took within the hour. */
export async function sweepUnsentFiles(app: FastifyInstance) {
  purgeFiles(app, takeUnsentFiles(app.db, 60 * 60_000))
  purgeFiles(app, takeUnsentTaskFiles(app.db, 60 * 60_000))
}
