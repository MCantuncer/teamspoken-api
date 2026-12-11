/**
 * Makes an account a site admin: `pnpm make-admin <email or nickname>`.
 *
 * The first account of an instance is its admin already, and admins make others admins on the
 * Admin page. This is the way back when no admin can sign in: it needs the server's shell and its
 * database, which is the proof of ownership.
 */
import { loadConfig } from '../config.ts'
import { openDatabase } from '../db/database.ts'
import { isSiteAdmin, setSiteAdmin } from '../db/users.ts'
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

const who = process.argv.slice(2).join(' ').trim()
const db = openDatabase(config.DATABASE_PATH)
try {
  const { user, problem } = findPerson(db, who, 'pnpm make-admin <email or nickname>')
  if (!user) fail(problem)
  if (isSiteAdmin(db, user.id)) {
    console.log(`${user.nickname} is an admin already.`)
  } else {
    setSiteAdmin(db, user.id, true)
    console.log(`${user.nickname} is an admin now. The Admin page is in their profile menu.`)
  }
} finally {
  db.close()
}
