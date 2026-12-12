import { z } from 'zod'

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1')

/** Compose passes unset variables as empty strings; treat those as unset. */
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional())

const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  DATABASE_PATH: z.string().min(1).default('./data/teamspoken.db'),
  PUBLIC_URL: z
    .url()
    .default('http://localhost:5173')
    .transform((value) => value.replace(/\/+$/, '')),
  /**
   * Where the API can fetch the web app's page (in Compose, http://web:8080). Invite links are
   * served from here with their own link preview tags; unset, /api/pages/* answers 404.
   */
  WEB_URL: blankAsUnset(z.url().transform((value) => value.replace(/\/+$/, ''))),
  LIVEKIT_URL: z.url().default('ws://localhost:7880'),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(1),
  COOKIE_SECURE: booleanString.default(true),
  TRUST_PROXY: booleanString.default(false),
  /** Resend (resend.com) API key for password reset emails; unset, emails go to the log. */
  RESEND_API_KEY: z.preprocess((value) => value || undefined, z.string().min(1).optional()),
  /** Sender, like `Speik <no-reply@speik.app>`; defaults to no-reply@ the PUBLIC_URL host. */
  EMAIL_FROM: z.preprocess((value) => value || undefined, z.string().min(3).optional()),
  // Images and voice messages (Cloudflare R2, or any S3 API). Without all four, files are off.
  FILES_S3_ENDPOINT: blankAsUnset(z.url()),
  FILES_S3_BUCKET: blankAsUnset(z.string().min(1)),
  FILES_S3_ACCESS_KEY_ID: blankAsUnset(z.string().min(1)),
  FILES_S3_SECRET_ACCESS_KEY: blankAsUnset(z.string().min(1)),
  FILES_S3_REGION: z.string().min(1).default('auto'),
  /** `memory`: keep files in the API's memory, for a local run with no R2 (lost on restart). */
  FILES_STORE: z.enum(['s3', 'memory']).default('s3'),
  /** New uploads stop once stored files reach this many MB (R2's free tier is 10 GB). */
  FILES_MAX_TOTAL_MB: z.coerce.number().int().min(1).default(9000),
  /** One person's stored files, at most (MB). */
  FILES_USER_MAX_MB: z.coerce.number().int().min(1).default(500),
  /** One person's uploads per day (UTC), at most: files, and MB. Refused uploads do not count. */
  FILES_DAILY_UPLOADS: z.coerce.number().int().min(1).default(100),
  FILES_DAILY_MB: z.coerce.number().int().min(1).default(100),
  /**
   * New accounts through open sign-up, at most, in any 24 hours (all accounts count, invites too).
   * Each one sends a confirmation email (Resend's free plan: 100 a day). 0 closes open sign-up.
   */
  SIGN_UPS_PER_DAY: z.coerce.number().int().min(0).default(50),
  /**
   * Accounts younger than this many hours have tighter limits: fewer messages a minute, fewer files
   * a day, and their reports do not count toward putting someone on hold.
   */
  NEW_ACCOUNT_HOURS: z.coerce.number().int().min(0).default(24),
  /**
   * Different established people reporting one account within a day put it on hold (reads and
   * listens only) until a site admin reviews it. 0 turns the automatic hold off.
   */
  REPORTS_TO_HOLD: z.coerce.number().int().min(0).default(3),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
})

export type Config = z.infer<typeof configSchema>

/** Parses and validates configuration; throws a readable error listing every bad variable. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env)
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid configuration:\n${issues}`)
  }
  return result.data
}
