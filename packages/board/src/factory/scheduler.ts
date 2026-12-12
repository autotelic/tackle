import { join } from "node:path"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { humanLaneHold } from "./ledger.ts"
import { factoryHome, type SchedulingPriority } from "./store.ts"
import type { Usage } from "./usage.ts"

/**
 * The fleet dispatcher: one decision for the whole shop.
 *
 * The daemon used to start a pass inside each workstream's own poll loop, so the fastest loop
 * (or the one with the largest queue) took the slots. Here every eligible workstream competes
 * in one ranking, and the global fleet limit and a per-workstream cooldown are applied before
 * anything starts. The ranking is a pure function so the daemon and a test answer the same
 * question; the only state is the persisted "when did this workstream last start" stamp, which
 * survives a daemon restart.
 */

/** How long one workstream must wait between two pass starts it wins. */
export const DEFAULT_COOLDOWN_MS = 60_000

/** After this long queued, age outranks priority: a normal child must not starve forever. */
export const STARVATION_MS = 15 * 60_000

/** The cooldown from `FACTORY_COOLDOWN_MS`. A malformed value is the default, not zero. */
export const cooldownMs = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): number => {
  const value = Number(env.FACTORY_COOLDOWN_MS)
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_COOLDOWN_MS
}

/** Critical sorts before high, high before normal; age only breaks ties inside a class. */
export const priorityRank = (priority: SchedulingPriority): number =>
  priority === "critical" ? 0 : priority === "high" ? 1 : 2

/**
 * A starving stream is promoted ONE class, not to the top.
 *
 * The absolute jump let any starved normal stream beat every high-priority one — measured as a
 * normal stream taking the only free slot while a high stream with queued briefs waited. One
 * class keeps the anti-starvation guarantee (a normal stream still out-ages a younger high one
 * at the same class) without letting age alone decide the shop's focus. `critical` is the
 * human's override, and starvation cannot outrank it.
 */
export const effectiveRank = (input: {
  readonly priority: SchedulingPriority
  readonly starved: boolean
}): number =>
  input.starved ? Math.max(0, priorityRank(input.priority) - 1) : priorityRank(input.priority)

/** One pending event as the scheduler sees it: an id, when it arrived, and what it is. */
export interface PendingWork {
  readonly id: string
  readonly at: string
  readonly kind?: string | undefined
  readonly payload?: unknown
}

/** One workstream's share of the queue. */
export interface SchedulerWorkstream {
  readonly id: string
  readonly priority: SchedulingPriority
  readonly phase: string
  /** A live pass already holds this workstream; a second pass would only bounce off its lock. */
  readonly running?: boolean | undefined
  readonly pending: ReadonlyArray<PendingWork>
}

const resumable = (event: PendingWork): boolean => {
  if (event.kind !== "desk") return false
  const choice = event.payload
  return (
    typeof choice === "object" &&
    choice !== null &&
    (choice as { readonly choice?: unknown }).choice === "resume"
  )
}

/**
 * A workstream may run a pass only when it has work it could actually spend one on.
 *
 * `done` is retired. `blocked` is held by a desk decision, and only the `resume` answer lifts
 * it — a pending review must not run a pass behind a human's unanswered hold.
 */
export const eligibleWorkstream = (workstream: SchedulerWorkstream): boolean => {
  if (workstream.running === true) return false
  if (workstream.phase === "done") return false
  if (workstream.pending.length === 0) return false
  // A report is evidence, not a ticket. A workstream whose only pending mail is a report has
  // nothing to build; dispatching it only produces the no-work desk. Keep the report visible in
  // status and wait for an actual task.
  if (workstream.pending.every((event) => event.kind === "report")) return false
  if (workstream.phase === "blocked") return workstream.pending.some(resumable)
  return true
}

/** The oldest pending event for a workstream, or null when it has none. */
/**
 * Feature work outranks the fleet's bookkeeping.
 *
 * A report is information a chief reads, a check-failed event asks for CI chasing, and an issue
 * may be waiting on a human. A directive from the operator (2026-12-03) was explicit: stop
 * spending passes on verification, ship features. The rank decides which event a workstream
 * offers first; it never drops one — every kind still queues.
 */
const FEATURE_RANK: Readonly<Record<string, number>> = {
  task: 0,
  review: 0,
  comment: 1,
  "merge-conflict": 1,
  parent: 1,
  issue: 2,
  report: 3,
  "check-failed": 4,
}

export const eventRank = (kind: string): number => FEATURE_RANK[kind] ?? 2

export const oldestPending = (workstream: SchedulerWorkstream): PendingWork | null => {
  let best: PendingWork | null = null
  for (const event of workstream.pending) {
    const at = Date.parse(event.at)
    if (!Number.isFinite(at)) continue
    if (best === null) {
      best = event
      continue
    }
    const rank = eventRank(event.kind ?? "")
    const bestRank = eventRank(best.kind ?? "")
    if (rank < bestRank || (rank === bestRank && at < Date.parse(best.at))) best = event
  }
  // A log whose timestamps are all unreadable still has work; fall back to its first entry so
  // the queue is late rather than silently absent.
  return best ?? workstream.pending[0] ?? null
}

export interface ScheduleChoice {
  readonly workstream: string
  readonly priority: SchedulingPriority
  readonly event: PendingWork
}

export interface ScheduleInput {
  readonly workstreams: ReadonlyArray<SchedulerWorkstream>
  /** Epoch milliseconds; passed in so the test's clock is the scheduler's clock. */
  readonly now: number
  readonly lastStarted: Readonly<Record<string, string>>
  readonly cooldownMs?: number
  readonly slots?: { readonly held: number; readonly limit: number } | undefined
  /** Unexpired rate-limit holds; a null workstream holds the whole fleet. */
  readonly holds?:
    | ReadonlyArray<{
        readonly workstream: string | null
        readonly until: string
      }>
    | undefined
  /** The latest meters, so dispatch can keep the human's lane before it spends a pass. */
  readonly usage?: Usage | undefined
}

/**
 * Choose the one pass the fleet may start now, or none.
 *
 * Order: the fleet ceiling first (nothing starts when every slot is held), then the
 * per-workstream cooldown, then priority, then the oldest pending event. Age is the final key
 * inside one priority class: a high-priority parent outranks an older normal child, and two
 * normal workstreams are served oldest-first.
 */
export const choosePass = (input: ScheduleInput): ScheduleChoice | null => {
  const slots = input.slots
  if (slots !== undefined && slots.limit > 0 && slots.held >= slots.limit) return null
  // The human-chat reservation comes before any ranking: an exhausted reserve is not a reason
  // to serve the oldest event faster, it is a reason to start nothing at all.
  if (input.usage !== undefined && humanLaneHold(input.usage) !== null) return null
  const held = (input.holds ?? []).filter((hold) => Date.parse(hold.until) > input.now)
  const cooldown = input.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const candidates: Array<{
    readonly workstream: SchedulerWorkstream
    readonly event: PendingWork
    readonly rank: number
    readonly at: number
    readonly starved: boolean
  }> = []
  for (const workstream of input.workstreams) {
    if (!eligibleWorkstream(workstream)) continue
    // A rate-limited workstream keeps its event: the hold is checked before the pass starts, so
    // the event is neither consumed nor re-dispatched on every daemon tick.
    if (held.some((hold) => hold.workstream === null || hold.workstream === workstream.id)) continue
    const event = oldestPending(workstream)
    if (event === null) continue
    const started = Date.parse(input.lastStarted[workstream.id] ?? "")
    // An unreadable stamp is "never started", never an infinite cool-down.
    if (Number.isFinite(started) && input.now - started < cooldown) continue
    const at = Date.parse(event.at)
    const when = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER
    // A long wait is itself a reason to run. Without this, a steady high-priority feed can keep
    // every normal workstream queued forever; the promotion is one class, and age breaks the tie.
    const starved = input.now - when >= STARVATION_MS
    candidates.push({
      workstream,
      event,
      starved,
      rank: effectiveRank({ priority: workstream.priority, starved }),
      at: when,
    })
  }
  candidates.sort(
    (left, right) =>
      left.rank - right.rank ||
      left.at - right.at ||
      left.workstream.id.localeCompare(right.workstream.id),
  )
  const chosen = candidates[0]
  return chosen === undefined
    ? null
    : {
        workstream: chosen.workstream.id,
        priority: chosen.workstream.priority,
        event: chosen.event,
      }
}

/** When each workstream last won a pass. Persisted so a daemon restart keeps the cooldown. */
export const ScheduleState = Schema.Struct({
  lastStarted: Schema.Record(Schema.String, Schema.String),
})
export type ScheduleState = typeof ScheduleState.Type

export const scheduleStateFile = (home?: string | undefined): string =>
  join(home ?? factoryHome(), "fleet", "schedule.json")

const EMPTY: ScheduleState = { lastStarted: {} }

/** Read the scheduler state; a missing or malformed file is an empty memory, not a failure. */
export const readScheduleState = async (input?: {
  readonly home?: string | undefined
}): Promise<ScheduleState> => {
  const text = await readFile(scheduleStateFile(input?.home), "utf8").catch(() => undefined)
  if (text === undefined) return EMPTY
  const decoded = Schema.decodeResult(Schema.fromJsonString(ScheduleState))(text)
  return Result.isSuccess(decoded) ? decoded.success : EMPTY
}

/**
 * One writer at a time on the schedule.
 *
 * Its own lost update, seen in the daemon log as `ENOENT rename schedule.json.tmp`: two starters
 * each wrote the same temporary and renamed it, so one renamed nothing and one stamp vanished.
 * The temporary is per process now, and the read-merge-write holds the lock.
 */
const withScheduleLock = async <A>(home: string | undefined, run: () => Promise<A>): Promise<A> => {
  const dir = join(home ?? factoryHome(), "fleet")
  const path = join(dir, "schedule.lock")
  await mkdir(dir, { recursive: true })
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const claimed = await writeFile(path, String(process.pid), { flag: "wx" }).then(
      () => true,
      () => false,
    )
    if (claimed) {
      // oxlint-disable-next-line plumb-effect/no-try-catch -- the lock must be released
      try {
        return await run()
      } finally {
        await rm(path, { force: true }).catch(() => undefined)
      }
    }
    const stale = await stat(path)
      .then((info) => Date.now() - info.mtimeMs > 30_000)
      .catch(() => true)
    if (stale) await rm(path, { force: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("schedule is locked: " + path)
}

/** Record that a workstream started a pass now, merging with the other workstreams' stamps. */
export const recordPassStart = async (input: {
  readonly id: string
  readonly at: string
  readonly home?: string | undefined
}): Promise<void> => {
  await withScheduleLock(input.home, async () => {
    const state = await readScheduleState({ home: input.home })
    const path = scheduleStateFile(input.home)
    const temporary = path + "." + String(process.pid) + ".tmp"
    await writeFile(
      temporary,
      JSON.stringify({ lastStarted: { ...state.lastStarted, [input.id]: input.at } }, null, 2) +
        "\n",
    )
    await rename(temporary, path)
  })
}
