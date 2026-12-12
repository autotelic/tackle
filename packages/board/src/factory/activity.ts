import { readFile, readdir } from "node:fs/promises"
import { Option } from "effect"
import { join } from "node:path"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { readEvents, type Event } from "./events.ts"
import { passesUsed, receiptsDir, runningPass, type Receipt } from "./kernel.ts"
import { Phase, type Workstream } from "./store.ts"

const Quality = Schema.Struct({
  available: Schema.Boolean,
  errors: Schema.Finite,
  warnings: Schema.Finite,
  note: Schema.String,
})

const StoredPass = Schema.Struct({
  workstream: Schema.String,
  pass: Schema.Finite,
  at: Schema.String,
  status: Schema.Literals(["running", "done", "failed", "rate-limited"]),
  phase: Phase,
  events: Schema.Array(Schema.String),
  // The receipt's writer. `factory status` names the pid a running pass claims, and asks the
  // process itself before calling the pass live, so this is decoded rather than dropped.
  pid: Schema.optional(Schema.Finite),
  checkpoint: Schema.optional(Schema.String),
  exit: Schema.optional(Schema.Finite),
  commit: Schema.optional(Schema.String),
  // What the pass shipped, so `factory status` can say what to check without reading receipts.
  filesTouched: Schema.optional(Schema.Array(Schema.String)),
  testsShipped: Schema.optional(Schema.Array(Schema.String)),
  quality: Schema.optional(
    Schema.Struct({ before: Quality, after: Quality, regressed: Schema.Boolean }),
  ),
  journal: Schema.optional(Schema.String),
})

const EventSummary = Schema.Struct({
  actual: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
  body: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
})

const summaryOf = (event: Event): Option.Option<string> => {
  const decoded = Schema.decodeUnknownResult(EventSummary)(event.payload)
  if (Result.isFailure(decoded)) return Option.none()
  const text =
    decoded.success.actual ??
    decoded.success.task ??
    decoded.success.title ??
    decoded.success.body ??
    decoded.success.command
  return text === undefined ? Option.none() : Option.some(text.slice(0, 160))
}

export type ActivityPass = Omit<Receipt, "workstream" | "journal">

/** A run of completed passes that ended with the same head, gate, and tickets. */
export interface Progress {
  readonly consecutive: number
  readonly stalled: boolean
  readonly signature: string | null
}

/** Three identical completed passes is a stall, not a budget. */
export const STALL_AFTER = 3

const signatureOf = (pass: ActivityPass): string =>
  [
    pass.checkpoint ?? "no-checkpoint",
    pass.quality?.after.errors ?? "unmeasured-errors",
    pass.quality?.after.warnings ?? "unmeasured-warnings",
    [...pass.events].sort((left, right) => left.localeCompare(right)).join(","),
  ].join("|")

/**
 * Count the trailing run of passes that changed nothing observable.
 *
 * A pass that moves HEAD, the gate counts, or the ticket set has made progress even if the
 * result is still red. Only the same head + same gate + same tickets across passes is a stall.
 */
export const progressOfPasses = (passes: ReadonlyArray<ActivityPass>): Progress => {
  const completed = passes.filter((pass) => pass.status !== "running")
  const last = completed.at(-1)
  if (last === undefined) return { consecutive: 0, stalled: false, signature: null }
  const signature = signatureOf(last)
  let consecutive = 0
  for (let index = completed.length - 1; index >= 0; index -= 1) {
    const pass = completed[index]
    if (pass === undefined || signatureOf(pass) !== signature) break
    consecutive += 1
  }
  return { consecutive, stalled: consecutive >= STALL_AFTER, signature }
}

export interface Activity {
  readonly workstream: string
  readonly lastPass: ActivityPass | null
  /**
   * The newest pass that has finished, beside `lastPass` which may still be running.
   *
   * A running receipt has no commit and no files yet, so a reader that shows only the newest
   * receipt reports the pass in flight as `commit: null, filesTouched: 0` — a shipped ticket
   * read as noWork, which is the quiet version of the over-reporting bug.
   */
  readonly lastSettled?: ActivityPass | null
  readonly pending: ReadonlyArray<{
    readonly id: string
    readonly kind: string
    readonly at: string
    readonly summary: string | undefined
  }>
  readonly lastEvent: {
    readonly id: string
    readonly kind: string
    readonly at: string
    readonly summary: string | undefined
  } | null
  readonly ageMinutes: number | null
  readonly budget: { readonly used: number; readonly passesPerPhase: number }
  readonly progress: Progress
  readonly phase: Workstream["phase"]
  readonly state: "working" | "queued" | "blocked" | "idle" | "done"
  readonly blockedBy: ReadonlyArray<string>
}

const minutesSince = (at: string, now: number): number =>
  Math.max(0, Math.round((now - Date.parse(at)) / 60_000))

/**
 * Summarize what a workstream is doing from its receipts and pending events.
 *
 * @param input - the workstream, optional home, and a clock for the age.
 * @returns the last pass, queued events, and how stale the last activity is.
 */
export const activityOf = async (input: {
  readonly record: Workstream
  readonly home?: string | undefined
  readonly now: number
}): Promise<Activity> => {
  const directory = receiptsDir({ id: input.record.id, home: input.home })
  const names = (await readdir(directory).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort((left, right) => left.localeCompare(right))
  const passes: Array<ActivityPass> = []
  for (const name of names) {
    const text = await readFile(join(directory, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const decoded = Schema.decodeResult(Schema.fromJsonString(StoredPass))(text)
    if (Result.isFailure(decoded)) continue
    const base = {
      pass: decoded.success.pass,
      at: decoded.success.at,
      status: decoded.success.status,
      phase: decoded.success.phase,
      events: decoded.success.events,
      pid: decoded.success.pid,
      checkpoint: decoded.success.checkpoint,
      exit: decoded.success.exit,
      commit: decoded.success.commit,
      filesTouched: decoded.success.filesTouched,
      testsShipped: decoded.success.testsShipped,
    }
    passes.push(
      decoded.success.quality === undefined ? base : { ...base, quality: decoded.success.quality },
    )
  }
  const lastPass = passes.at(-1) ?? null
  const lastSettled = [...passes].reverse().find((pass) => pass.status !== "running") ?? null
  const events = await readEvents({ id: input.record.id, home: input.home }).catch(() => [])
  // Oldest first, because that is what the dispatcher picks (`oldestPending`) and what
  // `nextEvent` claims. The log's own order is append order, so a re-queued brief with an old `at`
  // could sit below a newer one and the status line named a different event than the pass ran.
  const pending = events
    .filter((event) => event.status === "pending")
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .map((event) => ({
      id: event.id,
      kind: event.kind,
      at: event.at,
      summary: Option.getOrUndefined(summaryOf(event)),
    }))
  const latestEvent = events.at(-1)
  const lastAt = lastPass?.at ?? latestEvent?.at ?? input.record.checkpoint.at
  const used = await passesUsed({ id: input.record.id, home: input.home })
  const progress = progressOfPasses(passes)
  // A receipt that says `running` is a claim about a process, so the process is
  // asked. The extra read happens only when the last receipt makes the claim.
  const live =
    lastPass?.status === "running"
      ? await runningPass({ id: input.record.id, home: input.home })
      : undefined
  const state =
    input.record.phase === "done"
      ? ("done" as const)
      : live !== undefined
        ? ("working" as const)
        : input.record.phase === "blocked"
          ? ("blocked" as const)
          : pending.length > 0
            ? ("queued" as const)
            : ("idle" as const)
  const blockedBy = input.record.phase === "blocked" ? ["phase:blocked"] : []
  return {
    workstream: input.record.id,
    lastPass,
    lastSettled,
    pending,
    lastEvent:
      latestEvent === undefined
        ? null
        : {
            id: latestEvent.id,
            kind: latestEvent.kind,
            at: latestEvent.at,
            summary: Option.getOrUndefined(summaryOf(latestEvent)),
          },
    ageMinutes: minutesSince(lastAt, input.now),
    budget: { used, passesPerPhase: input.record.budgets.passesPerPhase },
    progress,
    phase: input.record.phase,
    state,
    blockedBy,
  }
}
