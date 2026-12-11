/**
 * A clock for tests that write records with timestamps.
 *
 * Every fixture in a suite must agree on one instant. A literal timestamp makes the
 * test read as a fixed point even while production code compares it with the real
 * clock; the same file then passes in 2026 and fails once the record is "stale".
 * `testClock` pins one `now` per call and hands back ISO strings offset from it, so
 * a receipt, its events and the `now` passed to the reader can never drift apart.
 */
export type TestClock = {
  /** The base instant, in epoch milliseconds. */
  readonly now: number
  /** An ISO timestamp `offsetMs` after the base instant (default: the base). */
  readonly iso: (offsetMs?: number) => string
}

export const testClock = (): TestClock => {
  const now = Date.now()
  return {
    now,
    iso: (offsetMs = 0) => new Date(now + offsetMs).toISOString(),
  }
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/

/** Move one ISO token by `deltaMs`, keeping the token's own offset notation. */
const shiftToken = (token: string, deltaMs: number): string => {
  const instant = Date.parse(token)
  if (Number.isNaN(instant)) return token
  const offset = OFFSET.exec(token)?.[1] ?? "Z"
  const shifted = new Date(instant + deltaMs)
  if (offset === "Z") return shifted.toISOString()
  const sign = offset.startsWith("-") ? -1 : 1
  const [hours = 0, minutes = 0] = offset.slice(1).split(":").map(Number)
  const local = new Date(shifted.getTime() + sign * (hours * 60 + minutes) * 60_000)
  return local.toISOString().slice(0, -1) + offset
}

const shiftValue = (value: unknown, deltaMs: number): unknown => {
  if (typeof value === "string") return value.replace(ISO, (token) => shiftToken(token, deltaMs))
  if (Array.isArray(value)) return value.map((entry) => shiftValue(entry, deltaMs))
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, shiftValue(entry, deltaMs)]),
    )
  return value
}

const instantsIn = (value: unknown): number[] => {
  if (typeof value === "string")
    return [...value.matchAll(ISO)]
      .map((match) => Date.parse(match[0]))
      .filter((instant) => !Number.isNaN(instant))
  if (Array.isArray(value)) return value.flatMap(instantsIn)
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(instantsIn)
  return []
}

/**
 * Re-anchor every timestamp in a fixture so its earliest timestamp is the test's now.
 *
 * A golden JSON file cannot call `Date.now()`, so a literal year in it drifts out of
 * agreement with the records the test writes beside it. Shifting the whole file by one
 * delta preserves every interval in the fixture while keeping the whole conversation
 * relative to this run. Pass `fromMs` when several files share one conversation (mailbox
 * send/receipt/list), so they all move by the same delta.
 */
export const relativeDates = <A>(value: A, clock: TestClock, fromMs?: number): A => {
  const base = fromMs ?? Math.min(...instantsIn(value))
  if (!Number.isFinite(base)) return value
  return shiftValue(value, clock.now - base) as A
}
