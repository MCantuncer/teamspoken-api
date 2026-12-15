/**
 * When a series' meetings fall: on the wall clock of the series' time zone, so a 09:00 meeting
 * stays at 09:00 when the clocks change.
 */

export const EVERY = ['day', 'weekday', 'week', '2weeks', 'month'] as const
export type Every = (typeof EVERY)[number]

type Wall = { year: number; month: number; day: number; hour: number; minute: number }

const formats = new Map<string, Intl.DateTimeFormat>()
function format(timeZone: string) {
  let found = formats.get(timeZone)
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
    formats.set(timeZone, found)
  }
  return found
}

/** True for a time zone this server's Intl knows (an IANA name such as Europe/Istanbul). */
export function isTimeZone(timeZone: string) {
  try {
    format(timeZone)
    return true
  } catch {
    return false
  }
}

/** The wall clock in a time zone at an instant. */
export function wallAt(ms: number, timeZone: string): Wall {
  const parts = Object.fromEntries(
    format(timeZone)
      .formatToParts(new Date(ms))
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
  }
}

/** The instant a wall clock time happens in a time zone (in a gap, the hour after). */
export function instantOf(wall: Wall, timeZone: string): number {
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
  let guess = asUtc
  for (let i = 0; i < 2; i++) {
    const seen = wallAt(guess, timeZone)
    const seenUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute)
    guess += asUtc - seenUtc
  }
  return guess
}

/**
 * The starts of a series after `after` and up to `upTo` (both instants), from its anchor. A
 * monthly series skips months without its day (the 31st), as most calendars do.
 */
export function startsBetween(
  anchorAt: number,
  every: Every,
  timeZone: string,
  after: number,
  upTo: number,
): number[] {
  const anchor = wallAt(anchorAt, timeZone)
  const out: number[] = []
  for (let step = 0; step < 2000; step++) {
    const date = new Date(
      Date.UTC(
        anchor.year,
        anchor.month - 1 + (every === 'month' ? step : 0),
        anchor.day +
          (every === 'day' || every === 'weekday'
            ? step
            : every === 'week'
              ? step * 7
              : every === '2weeks'
                ? step * 14
                : 0),
      ),
    )
    if (every === 'month' && date.getUTCDate() !== anchor.day) continue
    const weekday = date.getUTCDay()
    if (every === 'weekday' && (weekday === 0 || weekday === 6)) continue
    const start = instantOf(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour: anchor.hour,
        minute: anchor.minute,
      },
      timeZone,
    )
    if (start > upTo) break
    if (start > after) out.push(start)
  }
  return out
}
