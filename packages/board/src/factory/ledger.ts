import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { factoryHome } from "./store.ts"
import type { MeterWindow, Usage, UsageResult } from "./usage.ts"

/**
 * The fleet's rate-limit ledger.
 *
 * A throttled pass used to leave its only trace on that workstream's receipt, so the same
 * exhausted Go meter could be "discovered" by every workstream in turn, and the fleet view could
 * only answer per workstream. The ledger is the central observation: every usage read and every
 * 429 lands here once, with the windows, the reset, where it came from, and what the pass cost.
 * Dispatch reads it instead of re-reading the endpoint on every tick.
 */

export const PROVIDER = "opencode-go"

/**
 * The pass cost the engine reports when `opencode.allowance` is published to the environment.
 * A missing or malformed value is null (not zero): an unpublished cost is not a free pass.
 */
export const passCostFrom = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | null => {
  const raw = env.OPENCODE_ALLOWANCE?.trim()
  if (raw === undefined || raw === "") return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

export type RateLimitSource = "429" | "usage"

export interface RateLimitObservation {
  readonly at: string
  readonly workstream: string
  readonly provider: string
  readonly model: string
  /** Percent spent in each window at observation time; null is an unreadable meter. */
  readonly rolling: number | null
  readonly weekly: number | null
  readonly monthly: number | null
  /** The earliest reset among the observed meters, or the 429's retry-after. */
  readonly resetsAt: string | null
  readonly source: RateLimitSource
  readonly retryAfter: string | null
  /** What the pass spent, when the engine reported an allowance. */
  readonly passCost: number | null
}

export const RateLimitObservationSchema = Schema.Struct({
  at: Schema.String,
  workstream: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  rolling: Schema.NullOr(Schema.Finite),
  weekly: Schema.NullOr(Schema.Finite),
  monthly: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(Schema.String),
  source: Schema.Literals(["429", "usage"]),
  retryAfter: Schema.NullOr(Schema.String),
  passCost: Schema.NullOr(Schema.Finite),
})

export interface Ledger {
  readonly observations: ReadonlyArray<RateLimitObservation>
}

const EMPTY: Ledger = { observations: [] }

/** Keep the ledger bounded: it is an observation window, not an audit archive. */
export const LEDGER_LIMIT = 500

export const LedgerSchema = Schema.Struct({
  observations: Schema.Array(RateLimitObservationSchema),
})

export const ledgerFile = (home?: string | undefined): string =>
  join(home ?? factoryHome(), "fleet", "rate-limit.json")

const percentOf = (usage: Usage, window: MeterWindow): number | null =>
  usage[window]?.percent ?? null

const earliestReset = (usage: Usage): string | null => {
  const resets = ([usage.rolling, usage.weekly, usage.monthly] as const)
    .map((meter) => meter?.resetsAt ?? "")
    .filter((at) => at !== "" && Number.isFinite(Date.parse(at)))
    .map((at) => Date.parse(at))
  return resets.length === 0 ? null : new Date(Math.min(...resets)).toISOString()
}

/**
 * Turn one usage read or 429 into an observation.
 *
 * The fields are copied, never inferred from a rendering: a failed read records null meters
 * (an observation), not a zero (a fabricated fact).
 */
export const observeUsage = (input: {
  readonly at: string
  readonly workstream: string
  readonly result: UsageResult
  readonly source: RateLimitSource
  readonly retryAfter?: string | null | undefined
  readonly passCost?: number | null | undefined
  readonly model?: string | undefined
}): RateLimitObservation => ({
  at: input.at,
  workstream: input.workstream,
  provider: PROVIDER,
  model: input.model ?? "",
  rolling: percentOf(input.result.usage, "rolling"),
  weekly: percentOf(input.result.usage, "weekly"),
  monthly: percentOf(input.result.usage, "monthly"),
  resetsAt:
    input.retryAfter !== undefined && input.retryAfter !== null && input.retryAfter !== ""
      ? input.retryAfter
      : earliestReset(input.result.usage),
  source: input.source,
  retryAfter: input.retryAfter ?? null,
  passCost: input.passCost ?? passCostFrom(),
})

/** The human-chat reservation: a chief must still be able to talk while the factory works. */
export const HUMAN_LANE = { rolling: 70, weekly: 60 } as const

export interface HumanLaneHold {
  readonly window: MeterWindow
  readonly percent: number
  readonly ceiling: number
}

/**
 * Whether spending another pass would eat the human's lane.
 *
 * At or above the ceiling the factory holds. Equality is held deliberately: the reserve is a
 * floor for the human, so "exactly 70%" is already spent.
 */
export const humanLaneHold = (usage: Usage): HumanLaneHold | null => {
  const rolling = usage.rolling?.percent
  if (rolling !== undefined && rolling >= HUMAN_LANE.rolling)
    return { window: "rolling", percent: rolling, ceiling: HUMAN_LANE.rolling }
  const weekly = usage.weekly?.percent
  if (weekly !== undefined && weekly >= HUMAN_LANE.weekly)
    return { window: "weekly", percent: weekly, ceiling: HUMAN_LANE.weekly }
  return null
}

/** Read the ledger; a missing or malformed file is an empty window, not a failure. */
export const readLedger = async (input?: {
  readonly home?: string | undefined
}): Promise<Ledger> => {
  const text = await readFile(ledgerFile(input?.home), "utf8").catch(() => undefined)
  if (text === undefined) return EMPTY
  const decoded = Schema.decodeResult(Schema.fromJsonString(LedgerSchema))(text)
  return Result.isSuccess(decoded) ? decoded.success : EMPTY
}

/** Append one observation, merging with what is already there and capping the window. */
export const recordObservation = async (input: {
  readonly observation: RateLimitObservation
  readonly home?: string | undefined
}): Promise<void> => {
  const ledger = await readLedger({ home: input.home })
  const observations = [...ledger.observations, input.observation].slice(-LEDGER_LIMIT)
  const path = ledgerFile(input.home)
  await mkdir(join(input.home ?? factoryHome(), "fleet"), { recursive: true })
  // A fixed `.tmp` name is a race: two passes reading the same exhausted meter would rename
  // each other's file and one would fail with ENOENT. A unique name makes each write atomic;
  // the last writer wins, and a lost observation only costs a re-read of the meter.
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp"
  await writeFile(temporary, JSON.stringify({ observations }, null, 2) + "\n")
  await rename(temporary, path)
}

/** The newest observation, as meters the dispatcher can reuse without another endpoint read. */
export const latestUsage = (ledger: Ledger): Usage | null => {
  let newest: RateLimitObservation | null = null
  for (const observation of ledger.observations)
    if (newest === null || observation.at >= newest.at) newest = observation
  if (newest === null) return null
  const meter = (window: MeterWindow) => {
    const percent = newest[window]
    return percent === null
      ? null
      : { status: "observed", percent, resetsAt: newest.resetsAt ?? "" }
  }
  return { rolling: meter("rolling"), weekly: meter("weekly"), monthly: meter("monthly") }
}

export interface LedgerHold {
  /** null is fleet-wide: the Go meter is shared by every workstream on this machine. */
  readonly workstream: string | null
  readonly until: string
  readonly window: MeterWindow
  readonly source: RateLimitSource
}

const WINDOWS: ReadonlyArray<MeterWindow> = ["rolling", "weekly", "monthly"]

/**
 * Every unexpired hold in the ledger, newest per scope.
 *
 * A `usage` observation is fleet-wide; a `429` is scoped to the workstream that saw it. An
 * observation without a future reset cannot hold anything — a bad timestamp is not a reason to
 * stop the shop.
 */
export const ledgerHolds = (input: {
  readonly ledger: Ledger
  readonly now: number
}): ReadonlyArray<LedgerHold> => {
  const newest = new Map<string, RateLimitObservation>()
  for (const observation of input.ledger.observations) {
    // A routine usage read carries a future reset too; it only holds when a meter is spent.
    const limited =
      observation.source === "429" || WINDOWS.some((window) => (observation[window] ?? -1) >= 100)
    if (!limited) continue
    const until = observation.resetsAt === null ? Number.NaN : Date.parse(observation.resetsAt)
    if (!Number.isFinite(until) || until <= input.now) continue
    const scope = observation.source === "429" ? observation.workstream : "*"
    const current = newest.get(scope)
    if (current === undefined || observation.at >= current.at) newest.set(scope, observation)
  }
  return [...newest.entries()].map(([scope, observation]) => ({
    workstream: scope === "*" ? null : scope,
    until: observation.resetsAt as string,
    window: WINDOWS.find((window) => observation[window] !== null) ?? "rolling",
    source: observation.source,
  }))
}

/** The hold that lifts first, for the fleet view's one-line summary. */
export const ledgerHold = (input: {
  readonly ledger: Ledger
  readonly now: number
}): LedgerHold | null => {
  let newest: LedgerHold | null = null
  for (const hold of ledgerHolds(input))
    if (newest === null || hold.until <= newest.until) newest = hold
  return newest
}

/** A usage read at or over a window's ceiling is a limit observation, not a routine reading. */
const atCeiling = (observation: RateLimitObservation): boolean =>
  WINDOWS.some((window) => (observation[window] ?? -1) >= 100)

/**
 * Whether an observation is worth notifying about.
 *
 * One notice per outcome and window: the key names both, so fourteen workstreams that read the
 * same exhaustion produce one message, not fourteen ticks of them.
 */
export const noticeKey = (observation: RateLimitObservation): string =>
  observation.source +
  ":" +
  (observation.resetsAt ?? "no-reset") +
  ":" +
  (WINDOWS.find((window) => atCeiling(observation)) ?? "window")

/** The last notice key per window, so a repeat of the same outcome is coalesced. */
export interface NoticeLedger {
  readonly sent: Readonly<Record<string, string>>
}

export const noticeLedgerFile = (home?: string | undefined): string =>
  join(home ?? factoryHome(), "fleet", "notices.json")

export interface NotifyDecision {
  readonly send: boolean
  readonly key: string
}

/**
 * Decide whether this outcome/window still needs a notice.
 *
 * Pure, so a test can prove coalescing without a transport; the caller persists `key`.
 */
export const coalesceNotice = (input: {
  readonly observation: RateLimitObservation
  readonly notice: NoticeLedger
}): NotifyDecision => {
  const key = noticeKey(input.observation)
  return { send: input.notice.sent[key] === undefined, key }
}
