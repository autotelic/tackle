import { alive } from "@autotelic/room/run"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Meter, MeterWindow, Usage, UsageResult } from "./usage.ts"

/**
 * The fleet-wide pass ceiling and the rate-limit gate.
 *
 * Both answer the same question — may this pass start now — and both keep the answer outside
 * the workstream, because neither limit belongs to one workstream: the ceiling is shared by
 * every workstream in the fleet, and the Go meter is shared by every pass on this machine.
 * A refusal here never charges a pass and never consumes an event.
 */

export const DEFAULT_FLEET_LIMIT = 2

/** The ceiling from `FACTORY_FLEET_LIMIT`. A malformed value is the default, not zero. */
export const fleetLimit = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): number => {
  const value = Number(env.FACTORY_FLEET_LIMIT)
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_FLEET_LIMIT
}

/**
 * The limit a restart should record: an explicit environment wins, then the shop's own record.
 *
 * A restart without the variable must not silently halve a four-slot shop to the default two,
 * and a human who sets the variable must still be able to lower it.
 */
export const shopLimit = async (input: {
  readonly home: string
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}): Promise<number> => {
  const env = input.env ?? process.env
  if (env.FACTORY_FLEET_LIMIT !== undefined) {
    const explicit = Number(env.FACTORY_FLEET_LIMIT)
    if (Number.isInteger(explicit) && explicit > 0) return explicit
  }
  const text = await readFile(join(input.home, "shop.lock"), "utf8").catch(() => undefined)
  if (text !== undefined) {
    // oxlint-disable-next-line plumb-effect/no-try-catch -- a malformed lock falls back
    try {
      const value = (JSON.parse(text) as { readonly limit?: unknown }).limit
      if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
    } catch {
      // read defensively: a malformed record is silence, not a different shop
    }
  }
  return fleetLimit(env)
}

const slotsDir = (home: string): string => join(home, "fleet")

const slotPath = (input: { readonly home: string; readonly index: number }): string =>
  join(slotsDir(input.home), "slot-" + input.index + ".pid")

export interface FleetSlot {
  readonly index: number
  readonly path: string
}

/**
 * Claim one of the fleet's `limit` slots.
 *
 * A slot is a pid file created with `wx`, so the claim is atomic across processes. A holder
 * that is no longer alive is stale: it is reclaimed rather than waited out, because a crashed
 * daemon must not wedge the fleet. `null` means every slot is genuinely held.
 */
export const acquireFleetSlot = async (input: {
  readonly home: string
  readonly limit?: number
  readonly pid?: number
}): Promise<FleetSlot | null> => {
  // The limit is a property of the shop, not of whoever is starting: a daemon at four and a CLI
  // at five both got five slots, so the cap held only on the polite path. The daemon's recorded
  // limit is authoritative once it exists.
  const recorded = await readFile(join(input.home, "shop.lock"), "utf8")
    .then((text) => (JSON.parse(text) as { readonly limit?: number }).limit)
    .catch(() => undefined)
  const limit =
    typeof recorded === "number" && recorded > 0 ? recorded : (input.limit ?? fleetLimit())
  const pid = input.pid ?? process.pid
  await mkdir(slotsDir(input.home), { recursive: true })
  for (let index = 0; index < limit; index += 1) {
    const path = slotPath({ home: input.home, index })
    const claimed = await writeFile(path, String(pid), { flag: "wx" }).then(
      () => true,
      () => false,
    )
    if (claimed) return { index, path }
    const text = await readFile(path, "utf8").catch(() => undefined)
    const holder = text === undefined ? Number.NaN : Number(text)
    // Read defensively: an unreadable slot is reclaimed, never trusted as a live holder.
    if (Number.isFinite(holder) && alive(holder)) continue
    await rm(path, { force: true })
    const reclaimed = await writeFile(path, String(pid), { flag: "wx" }).then(
      () => true,
      () => false,
    )
    if (reclaimed) return { index, path }
  }
  return null
}

export const releaseFleetSlot = async (slot: FleetSlot): Promise<void> => {
  await rm(slot.path, { force: true })
}

export interface FleetUsage {
  readonly held: number
  readonly limit: number
}

/** How much of the fleet ceiling is in use right now; a stale slot is not counted. */
export const fleetUsage = async (input: {
  readonly home: string
  readonly limit?: number
}): Promise<FleetUsage> => {
  // The limit is a property of the RUNNING daemon, not of whoever reads the fleet: a reader's
  // environment once made a four-slot daemon report two. The lock names it; the env is only a
  // fallback for a daemon that was started before the field existed.
  const declared = await readFile(join(input.home, "shop.lock"), "utf8")
    .then((text) => {
      const parsed: unknown = JSON.parse(text)
      const value =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { readonly limit?: unknown }).limit
          : undefined
      return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
    })
    .catch(() => undefined)
  const limit = input.limit ?? declared ?? fleetLimit()
  const names = (await readdir(slotsDir(input.home)).catch(() => [] as Array<string>)).filter(
    (name) => name.startsWith("slot-") && name.endsWith(".pid"),
  )
  let held = 0
  for (const name of names) {
    const text = await readFile(join(slotsDir(input.home), name), "utf8").catch(() => undefined)
    const pid = text === undefined ? Number.NaN : Number(text)
    if (Number.isFinite(pid) && alive(pid)) held += 1
  }
  return { held, limit }
}

/** A meter reports one of these when the quota is spent; anything else is a usage reading. */
const LIMITED_STATUS = /(rate.?limit|limit|exhaust|quota|blocked)/i

/**
 * Whether one meter says the quota is spent.
 *
 * Two independent signals, because the endpoint is not ours: the status word and a percent at
 * or above 100. A missing meter is never exhausted — a read that failed is not a quota fact.
 */
export const meterExhausted = (meter: Meter | null): boolean =>
  meter !== null && (meter.percent >= 100 || LIMITED_STATUS.test(meter.status))

export interface RateLimit {
  /** The instant a pass may try again. */
  readonly until: string
  /** The window that refused, and what it said. */
  readonly window: MeterWindow
  readonly status: string
  readonly percent: number
}

const WINDOWS: ReadonlyArray<MeterWindow> = ["rolling", "weekly", "monthly"]

/**
 * The rate-limit outcome for a usage read, or null when a pass may start.
 *
 * `until` is the earliest reset among the exhausted meters: waiting past the first window is
 * enough to try again. A window with no readable `resetsAt` falls back to a jittered backoff,
 * so fourteen workstreams that all read the same exhaustion do not retry in lockstep.
 */
export const rateLimitOf = (input: {
  readonly usage: Usage
  readonly now?: number
  readonly backoffMs?: number
}): RateLimit | null => {
  const now = input.now ?? Date.now()
  const backoffMs = input.backoffMs ?? 60_000
  const exhausted: Array<{ readonly window: MeterWindow; readonly meter: Meter }> = []
  for (const window of WINDOWS) {
    const meter = input.usage[window]
    if (meterExhausted(meter) && meter !== null) exhausted.push({ window, meter })
  }
  const first = exhausted[0]
  if (first === undefined) return null
  const resets = exhausted
    .map((entry) => Date.parse(entry.meter.resetsAt))
    .filter((at) => Number.isFinite(at) && at > now)
  const until =
    resets.length > 0 ? Math.min(...resets) : now + Math.round(backoffMs * (0.5 + Math.random()))
  return {
    until: new Date(until).toISOString(),
    window: first.window,
    status: first.meter.status,
    percent: first.meter.percent,
  }
}

/** The gate a pass consults before it starts; a failed read is not a rate limit. */
export const rateLimitFrom = (input: {
  readonly result: UsageResult
  readonly now?: number
  readonly backoffMs?: number
}): RateLimit | null =>
  rateLimitOf({
    usage: input.result.usage,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.backoffMs === undefined ? {} : { backoffMs: input.backoffMs }),
  })
