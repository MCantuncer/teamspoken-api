import type { Db } from '../db/database.ts'
import { findUsersByName, listPeople } from '../db/users.ts'

/**
 * The one account a command line tool was given, by email or nickname, or a message saying why
 * not: nobody fits, or (nicknames being shared freely) several people do.
 */
export function findPerson(db: Db, name: string, usage: string) {
  const people = listPeople(db)
  const known = people.length ? `People here: ${people.join(', ')}` : 'Nobody has signed up yet.'
  if (!name) return { problem: `Usage: ${usage}\n${known}` }
  const found = findUsersByName(db, name)
  const [user] = found
  if (!user) return { problem: `Nobody here has the email or nickname "${name}".\n${known}` }
  if (found.length > 1) {
    const each = found.map((one) => `  ${one.nickname}: ${one.email ?? 'no email'}`).join('\n')
    return {
      problem: `${found.length} people are called "${name}". Run it again with their email:\n${each}`,
    }
  }
  return { user }
}
