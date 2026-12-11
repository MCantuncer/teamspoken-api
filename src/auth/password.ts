import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

export const PASSWORD_MIN = 8
export const PASSWORD_MAX = 128

/** 8 to 128 characters, taken as typed (no trimming: a space can be part of it). */
export const passwordSchema = z
  .string()
  .refine(
    (value) => [...value].length >= PASSWORD_MIN,
    `Password must be at least ${PASSWORD_MIN} characters`,
  )
  .refine(
    (value) => [...value].length <= PASSWORD_MAX,
    `Password must be at most ${PASSWORD_MAX} characters`,
  )

/** An email address, trimmed, as most sites accept it; the case is kept but ignored for uniqueness. */
export const emailSchema = z
  .string()
  .trim()
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.email('Enter a valid email address'))

// scrypt at N = 2^15, r = 8, p = 1: OWASP's recommended minimum, about 32 MiB and ~50 ms a hash.
const PARAMS = { N: 2 ** 15, r: 8, p: 1 } as const
const KEY_LENGTH = 32
const MAXMEM = 64 * 1024 * 1024

function derive(password: string, salt: Buffer, params: ScryptOptions, length: number) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, length, { ...params, maxmem: MAXMEM }, (error, key) =>
      error ? reject(error) : resolve(key),
    )
  })
}

/** `scrypt$N$r$p$salt$key` (base64url), so the parameters can be raised later without a migration. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, PARAMS, KEY_LENGTH)
  const { N, r, p } = PARAMS
  return ['scrypt', N, r, p, salt.toString('base64url'), key.toString('base64url')].join('$')
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !key) return false
  const expected = Buffer.from(key, 'base64url')
  const actual = await derive(
    password,
    Buffer.from(salt, 'base64url'),
    { N: Number(N), r: Number(r), p: Number(p) },
    expected.length,
  )
  return timingSafeEqual(actual, expected)
}

/**
 * Checked against when the nickname is unknown or has no password, so that a
 * wrong nickname takes as long to refuse as a wrong password.
 */
let dummy: Promise<string> | undefined
export const dummyHash = () => {
  dummy ??= hashPassword(randomBytes(16).toString('hex'))
  return dummy
}
