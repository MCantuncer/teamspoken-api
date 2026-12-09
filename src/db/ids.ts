import { monotonicFactory } from 'ulid'

/** ULIDs: unique, sortable by creation time, and monotonic within the same millisecond. */
export const newId: () => string = monotonicFactory()

export const toIso = (ms: number) => new Date(ms).toISOString()
export const toIsoOrNull = (ms: number | null) => (ms === null ? null : toIso(ms))
