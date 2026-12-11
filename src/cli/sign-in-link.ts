/**
 * Prints a one-time sign-in link for an account: `pnpm sign-in-link <nickname or email>`.
 *
 * The last way back in: for an account with no email yet (made before emails), or while email
 * sending is not set up. Whoever runs the server makes a link here and opens it, or sends it to the
 * friend it is for. Once in, they add an email and a password in Settings. Being able to run this is the proof of
 * ownership: it needs the server's shell and its database.
 */
import { loadConfig } from '../config.ts'
import { openDatabase } from '../db/database.ts'
import { createSignInLink, SIGN_IN_LINK_TTL_MS, signInUrl } from '../db/signInLinks.ts'
import { findPerson } from './findPerson.ts'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig()
} catch (error) {
  fail((error as Error).message)
}

const name = process.argv.slice(2).join(' ').trim()
const db = openDatabase(config.DATABASE_PATH)
try {
  const { user, problem } = findPerson(db, name, 'pnpm sign-in-link <nickname or email>')
  if (!user) fail(problem)

  const url = signInUrl(config.PUBLIC_URL, createSignInLink(db, user.id))
  const minutes = SIGN_IN_LINK_TTL_MS / 60_000
  console.log(
    `Sign-in link for ${user.nickname} (one use, valid for ${minutes} minutes):\n\n  ${url}\n`,
  )
} finally {
  db.close()
}
