/**
 * Off-peak preference for bulk passes.
 *
 * DeepSeek Flash charges a 2x model cost multiplier in two UTC weekday bands. A bulk pass —
 * one sweep that will re-judge many events or many tickets — may wait for the cheaper clock;
 * a bounded pass may not. Deferring one bounded pass costs more in latency than the
 * multiplier saves, so the rule is a preference with a floor: it can reorder bulk work and it
 * can never refuse a single pass.
 *
 * This is a recommendation, not a scheduler. Nothing here reorders the queue; the caller
 * reads `deferUntil` and decides.
 */

export const PEAK_MULTIPLIER = 2

/** The multiplier bands, in UTC hours, on UTC weekdays (Monday–Friday). */
export const PEAK_WINDOWS: ReadonlyArray<{ readonly start: number; readonly end: number }> = [
  { start: 1, end: 4 },
  { start: 6, end: 10 },
]

export interface CostReading {
  /** The multiplier in force at the instant: 2 in a peak band, 1 outside it. */
  readonly multiplier: number
  readonly peak: boolean
  /** The first instant the multiplier drops to 1, or the instant itself off-peak. */
  readonly offPeakAt: Date
}

const isWeekday = (date: Date): boolean => {
  const day = date.getUTCDay()
  return day >= 1 && day <= 5
}

/** Which peak band, if any, contains the instant. */
const bandAt = (date: Date): { readonly start: number; readonly end: number } | null => {
  if (!isWeekday(date)) return null
  const hour = date.getUTCHours()
  return PEAK_WINDOWS.find((band) => hour >= band.start && hour < band.end) ?? null
}

/**
 * The cost multiplier at a moment.
 *
 * A weekday band ends at its `end` hour; a band that runs to the end of the day rolls to the
 * next weekday 01:00. The next band's start is the next UTC day boundary when the hour is past
 * the last band, which is why this walks hour by hour rather than guessing.
 */
export const costAt = (at: Date = new Date()): CostReading => {
  const band = bandAt(at)
  if (band === null) return { multiplier: 1, peak: false, offPeakAt: new Date(at.getTime()) }
  const offPeakAt = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), band.end, 0, 0, 0),
  )
  return { multiplier: PEAK_MULTIPLIER, peak: true, offPeakAt }
}

/** How big a pass is. Bulk work may be deferred; a bounded pass is never refused. */
export type PassSize = "bounded" | "bulk"

export interface PassShape {
  /** Events this pass will consume. One is bounded, whatever else it says. */
  readonly events: number
  /** Tickets this pass claims. */
  readonly tickets?: number
  /** The pass sweeps the whole queue or repo rather than one ticket. */
  readonly sweep?: boolean
}

/**
 * Classify a pass. One event and at most one ticket is bounded — that is the floor the policy
 * may never block — and anything larger, or an explicit sweep, is bulk.
 */
export const classifyPass = (shape: PassShape): PassSize => {
  const tickets = shape.tickets ?? 1
  if (shape.sweep === true) return "bulk"
  return shape.events <= 1 && tickets <= 1 ? "bounded" : "bulk"
}

export interface OffPeakPreference {
  readonly size: PassSize
  readonly peak: boolean
  readonly multiplier: number
  /** Whether the caller should hold this pass for the cheaper clock. */
  readonly preferOffPeak: boolean
  /** Present only when `preferOffPeak`: the instant the price drops. */
  readonly deferUntil: string | null
  /** Always false. A preference that could refuse a bounded pass would be a gate. */
  readonly blocks: false
  readonly reason: string
}

/** The policy: bulk work prefers off-peak, bounded work always runs. */
export const offPeakPreference = (input: {
  readonly shape: PassShape
  readonly at?: Date
}): OffPeakPreference => {
  const at = input.at ?? new Date()
  const size = classifyPass(input.shape)
  const cost = costAt(at)
  if (!cost.peak)
    return {
      size,
      peak: false,
      multiplier: cost.multiplier,
      preferOffPeak: false,
      deferUntil: null,
      blocks: false,
      reason: "off-peak: price is 1x now",
    }
  if (size === "bounded")
    return {
      size,
      peak: true,
      multiplier: cost.multiplier,
      preferOffPeak: false,
      deferUntil: null,
      blocks: false,
      reason: "bounded pass: runs at peak rather than wait",
    }
  return {
    size,
    peak: true,
    multiplier: cost.multiplier,
    preferOffPeak: true,
    deferUntil: cost.offPeakAt.toISOString(),
    blocks: false,
    reason: "bulk pass: prefers the 1x clock",
  }
}
