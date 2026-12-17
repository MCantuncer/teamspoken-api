import { randomInt } from 'node:crypto'
import { z } from 'zod'

/** Soft, readable avatar colours that work on light and dark glass backgrounds. */
export const AVATAR_COLORS = [
  '#f87171', // coral
  '#fb923c', // tangerine
  '#fbbf24', // amber
  '#a3e635', // lime
  '#34d399', // emerald
  '#2dd4bf', // teal
  '#38bdf8', // sky
  '#60a5fa', // blue
  '#818cf8', // indigo
  '#a78bfa', // violet
  '#e879f9', // orchid
  '#f472b6', // pink
] as const

export const randomAvatarColor = (): string =>
  AVATAR_COLORS[randomInt(AVATAR_COLORS.length)] ?? AVATAR_COLORS[0]

/** 2 to 32 characters after trimming, no control or invisible formatting characters. */
export const nicknameSchema = z
  .string()
  .transform((value) => value.normalize('NFC').trim())
  .pipe(
    z
      .string()
      .refine((value) => [...value].length >= 2, 'Nickname must be at least 2 characters')
      .refine((value) => [...value].length <= 32, 'Nickname must be at most 32 characters')
      .refine((value) => !/\p{C}/u.test(value), 'Nickname contains invalid characters'),
  )

export const colorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Colour must be a hex value like #60a5fa')
  .transform((value) => value.toLowerCase())

/** A name part or a role: 1 to `max` characters after trimming, no control characters. */
const plainText = (what: string, max: number) =>
  z
    .string()
    .transform((value) => value.normalize('NFC').trim())
    .pipe(
      z
        .string()
        .refine((value) => value.length > 0, `${what} is required`)
        .refine((value) => [...value].length <= max, `${what} must be at most ${max} characters`)
        .refine((value) => !/\p{C}/u.test(value), `${what} contains invalid characters`),
    )

/** True for a time zone the runtime knows, such as `Europe/Istanbul`. */
const knownZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** The work profile: names required; role and time zone optional (empty or null clears them). */
export const workProfileSchema = z.object({
  firstName: plainText('First name', 40),
  lastName: plainText('Last name', 40),
  role: z
    .union([z.literal(''), plainText('Role', 60)])
    .nullish()
    .transform((value) => value || null),
  timeZone: z
    .string()
    .max(64)
    .refine((zone) => zone === '' || knownZone(zone), 'Unknown time zone')
    .nullish()
    .transform((value) => value || null),
})
