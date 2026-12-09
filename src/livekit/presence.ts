/**
 * Who is in which voice call, kept in memory from LiveKit webhooks.
 * Keyed by room id, then user id (= LiveKit identity) → participant sid, so a
 * late `participant_left` from an older connection of the same user does not
 * remove the newer one.
 */
export class VoicePresence {
  readonly #rooms = new Map<string, Map<string, string>>()

  /** Returns true if the user was not in the room before. */
  join(roomId: string, userId: string, sid: string): boolean {
    let members = this.#rooms.get(roomId)
    if (!members) {
      members = new Map()
      this.#rooms.set(roomId, members)
    }
    const isNew = !members.has(userId)
    members.set(userId, sid)
    return isNew
  }

  /** Returns true if the user was removed. A sid that no longer matches is ignored. */
  leave(roomId: string, userId: string, sid?: string): boolean {
    const members = this.#rooms.get(roomId)
    const current = members?.get(userId)
    if (!members || current === undefined) return false
    if (sid && current && sid !== current) return false
    members.delete(userId)
    if (members.size === 0) this.#rooms.delete(roomId)
    return true
  }

  /** Empties a room and returns the user ids that were in it. */
  clear(roomId: string): string[] {
    const users = this.usersIn(roomId)
    this.#rooms.delete(roomId)
    return users
  }

  usersIn(roomId: string): string[] {
    return [...(this.#rooms.get(roomId)?.keys() ?? [])]
  }
}
