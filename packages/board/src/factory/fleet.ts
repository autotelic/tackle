import { join } from "node:path"
import { readdir, readFile } from "node:fs/promises"
import { alive } from "@autotelic/room/run"
import { readEvents } from "./events.ts"
import {
  humanLaneHold,
  ledgerHolds,
  readLedger,
  type HumanLaneHold,
  type LedgerHold,
  type RateLimitObservation,
} from "./ledger.ts"
import { receiptsDir } from "./kernel.ts"
import { fleetUsage, type FleetUsage, type RateLimit } from "./limit.ts"
import { factoryHome, listWorkstreams } from "./store.ts"
import { readUsage, type Usage } from "./usage.ts"

/**
 * The fleet view: what is running now, what is waiting, what the Go meters say, and which
 * workstream was last throttled.
 *
 * A view, not a scheduler. It reads the same artifacts the gate reads — the slot pids, the
 * event logs, the receipts the gate writes — so the picture and the gate cannot disagree.
 */

export interface ActivePass {
  readonly workstream: string
  readonly pass: number
  readonly since: string
}

export interface QueuedEvents {
  readonly workstream: string
  readonly pending: number
  readonly oldest: string | null
}

export interface FleetView {
  readonly active: ReadonlyArray<ActivePass>
  readonly slots: FleetUsage
  readonly queued: ReadonlyArray<QueuedEvents>
  readonly meters: Usage
  readonly metersError: string | null
  readonly lastRateLimit: Readonly<Record<string, RateLimit>>
  /** The central observation window, newest last. */
  readonly observations: ReadonlyArray<RateLimitObservation>
  readonly holds: ReadonlyArray<LedgerHold>
  /** Non-null when the factory is holding to keep a human's chat lane. */
  readonly humanLane: HumanLaneHold | null
}

const RUNNING = "running"
const RATE_LIMITED = "rate-limited"

interface ReceiptPeek {
  readonly pass?: unknown
  readonly at?: unknown
  readonly status?: unknown
  readonly pid?: unknown
  readonly rateLimited?: unknown
}

const peekReceipts = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<ReadonlyArray<ReceiptPeek>> => {
  const dir = receiptsDir(input)
  const names = (await readdir(dir).catch(() => [] as Array<string>))
    .filter((name) => name.endsWith(".json"))
    .sort()
  const receipts: Array<ReceiptPeek> = []
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    try {
      const decoded: unknown = JSON.parse(text)
      // Read defensively: a receipt this version cannot parse says nothing about the fleet.
      if (typeof decoded === "object" && decoded !== null) receipts.push(decoded as ReceiptPeek)
    } catch {
      continue
    }
  }
  return receipts
}

const isRateLimit = (value: unknown): value is RateLimit => {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.until === "string" && typeof candidate.window === "string"
}

/**
 * The newest 429 for one workstream, whether or not it has expired.
 *
 * The gate only cares about an unexpired limit; the view answers "was this workstream
 * throttled recently", so an expired record is still the last 429 and is still shown.
 */
export const lastRateLimitOf = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<RateLimit | null> => {
  const receipts = await peekReceipts(input)
  let newest: RateLimit | null = null
  let newestAt = ""
  for (const receipt of receipts) {
    if (receipt.status !== RATE_LIMITED || !isRateLimit(receipt.rateLimited)) continue
    const at = typeof receipt.at === "string" ? receipt.at : ""
    if (newest === null || at >= newestAt) {
      newest = receipt.rateLimited
      newestAt = at
    }
  }
  return newest
}

const activeOf = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<ActivePass | null> => {
  const receipts = await peekReceipts(input)
  const sorted = [...receipts].sort((left, right) => {
    const leftAt = typeof left.at === "string" ? left.at : ""
    const rightAt = typeof right.at === "string" ? right.at : ""
    return leftAt.localeCompare(rightAt)
  })
  for (const receipt of sorted.reverse()) {
    if (receipt.status !== RUNNING) continue
    // A receipt that says running is a claim about a process. A dead writer is not active,
    // and counting it here made the fleet view say "14 of 2 slots" while two passes ran.
    if (typeof receipt.pid !== "number" || !alive(receipt.pid)) continue
    const pass = typeof receipt.pass === "number" ? receipt.pass : null
    if (pass === null) continue
    return {
      workstream: input.id,
      pass,
      since: typeof receipt.at === "string" ? receipt.at : "",
    }
  }
  return null
}

export interface FleetViewOptions {
  readonly home?: string | undefined
  readonly readUsageImpl?: typeof readUsage
}

export const fleetView = async (options: FleetViewOptions = {}): Promise<FleetView> => {
  const home = options.home
  const records = await listWorkstreams({ home })
  const active: Array<ActivePass> = []
  const queued: Array<QueuedEvents> = []
  const lastRateLimit: Record<string, RateLimit> = {}
  for (const record of records) {
    const running = await activeOf({ id: record.id, home })
    if (running !== null) active.push(running)
    const events = await readEvents({ id: record.id, home }).catch(() => [])
    const pending = events.filter((event) => event.status === "pending")
    if (pending.length > 0)
      queued.push({
        workstream: record.id,
        pending: pending.length,
        oldest: pending[0]?.at ?? null,
      })
    const limit = await lastRateLimitOf({ id: record.id, home })
    if (limit !== null) lastRateLimit[record.id] = limit
  }
  const usage = await (options.readUsageImpl ?? readUsage)(
    process.env.FACTORY_USAGE_URL === undefined ? {} : { url: process.env.FACTORY_USAGE_URL },
  ).catch(() => ({
    usage: { rolling: null, weekly: null, monthly: null } as Usage,
    error: "usage read failed",
  }))
  const ledger = await readLedger({ home })
  return {
    active,
    slots: await fleetUsage({ home: home ?? factoryHome() }),
    queued,
    meters: usage.usage,
    metersError: usage.error,
    lastRateLimit,
    observations: ledger.observations,
    holds: ledgerHolds({ ledger, now: Date.now() }),
    humanLane: humanLaneHold(usage.usage),
  }
}

const meterLine = (label: string, meter: Usage["rolling"]): string => {
  if (meter === null) return "  " + label.padEnd(8) + " unavailable"
  const reset = meter.resetsAt === "" ? "" : "  resets " + meter.resetsAt
  return (
    "  " + label.padEnd(8) + " " + String(meter.percent).padStart(3) + "%  " + meter.status + reset
  )
}

/** The human table. Empty sections say so rather than printing a bare heading. */
export const renderFleet = (view: FleetView): string => {
  const lines: Array<string> = []
  lines.push("active " + String(view.active.length) + " of " + String(view.slots.limit) + " slots")
  if (view.active.length === 0) lines.push("  none")
  for (const pass of view.active)
    lines.push(
      "  " + pass.workstream.padEnd(26) + " pass " + String(pass.pass) + " since " + pass.since,
    )
  lines.push("queued")
  if (view.queued.length === 0) lines.push("  none")
  for (const row of view.queued)
    lines.push(
      "  " +
        row.workstream.padEnd(26) +
        " " +
        String(row.pending).padStart(2) +
        " pending" +
        (row.oldest === null ? "" : "  oldest " + row.oldest),
    )
  lines.push("Go usage" + (view.metersError === null ? "" : " (" + view.metersError + ")"))
  lines.push(meterLine("rolling", view.meters.rolling))
  lines.push(meterLine("weekly", view.meters.weekly))
  lines.push(meterLine("monthly", view.meters.monthly))
  lines.push("last 429")
  const throttled = Object.keys(view.lastRateLimit).sort()
  if (throttled.length === 0) lines.push("  none")
  for (const workstream of throttled) {
    const limit = view.lastRateLimit[workstream] as RateLimit
    lines.push(
      "  " +
        workstream.padEnd(26) +
        " " +
        limit.window.padEnd(8) +
        " until " +
        limit.until +
        "  " +
        limit.status,
    )
  }
  if (view.holds.length > 0) {
    lines.push("holds")
    for (const hold of view.holds)
      lines.push(
        "  " +
          (hold.workstream ?? "fleet").padEnd(26) +
          " " +
          hold.window.padEnd(8) +
          " until " +
          hold.until +
          "  " +
          hold.source,
      )
  }
  if (view.humanLane !== null)
    lines.push(
      "human lane held: " +
        view.humanLane.window +
        " at " +
        String(view.humanLane.percent) +
        "% (reserve " +
        String(view.humanLane.ceiling) +
        "%)",
    )
  lines.push("rate-limit ledger " + String(view.observations.length) + " observations")
  return lines.join("\n")
}

/** The stable shape: one document, keyed by workstream where the rows are per workstream. */
export const fleetJson = (view: FleetView): string =>
  JSON.stringify(
    {
      active: view.active,
      slots: view.slots,
      queued: view.queued,
      meters: view.meters,
      metersError: view.metersError,
      lastRateLimit: view.lastRateLimit,
      observations: view.observations,
      holds: view.holds,
      humanLane: view.humanLane,
    },
    null,
    2,
  )
