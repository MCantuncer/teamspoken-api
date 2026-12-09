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
