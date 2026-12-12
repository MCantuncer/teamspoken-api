import type { z } from 'zod'

/** An error with an HTTP status and a stable machine-readable code. */
export class AppError extends Error {
  readonly statusCode: number
  readonly code: string
  /** Extra fields for the client, sent beside `code` and `message` (e.g. `retryAfter`). */
  readonly details: Record<string, unknown> | undefined

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'AppError'
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

export const badRequest = (code: string, message: string) => new AppError(400, code, message)
export const unauthorized = () => new AppError(401, 'unauthorized', 'You need to be signed in')
export const forbidden = (message = 'You are not allowed to do this') =>
  new AppError(403, 'forbidden', message)
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`)
export const emailNotAllowed = () =>
  new AppError(403, 'email_not_allowed', 'This email cannot be used on Speik')
export const conflict = (code: string, message: string) => new AppError(409, code, message)

/** Validates input against a zod schema, throwing a 400 validation_error on failure. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input ?? {})
  if (!result.success) {
    const message = result.error.issues
      .map((issue) =>
        issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
      )
      .join('; ')
    throw badRequest('validation_error', message)
  }
  return result.data
}
