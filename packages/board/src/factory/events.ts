import { Data } from "effect"
import { join } from "node:path"
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { workstreamDir } from "./store.ts"

/**
 * How much of a source's own text a queued event may carry.
 *
 * A log line or a ticket body is evidence, not the ticket; a producer that pastes one whole would
 * spend the pass reading a report instead of the work the report named.
 */
export const EVIDENCE_LIMIT = 500

/** Where an event came from: the driver, its reference, and what it said. */
export const Provenance = Schema.Struct({
  source: Schema.Literals(["linear", "chat", "signal"]),
  ref: Schema.String,
  title: Schema.String,
  evidence: Schema.String,
  key: Schema.String,
})
export type Provenance = typeof Provenance.Type

/** Bound a quoted string; the ellipsis marks that the producer's text was longer. */
export const bounded = (value: string): string => {
  const text = value.trim()
  return text.length <= EVIDENCE_LIMIT ? text : text.slice(0, EVIDENCE_LIMIT - 1) + "…"
}

/** The drivers allowed to queue work; a producer names one, it does not invent one. */
export const isSource = (value: string): value is Provenance["source"] =>
  value === "linear" || value === "chat" || value === "signal"

/**
 * Build provenance for a queued event.
 *
 * The idempotency key defaults to source and ref, so two producers that see the same item — a
 * Linear poll and a chat list — queue it once. A producer that has a more stable identity (the
 * Linear issue id, say) passes its own key.
 */
export const provenanceOf = (input: {
  readonly source: Provenance["source"]
  readonly ref: string
  readonly title: string
  readonly evidence: string
  readonly key?: string | undefined
}): Provenance => {
  const ref = bounded(input.ref)
  return {
    source: input.source,
    ref,
    title: bounded(input.title),
    evidence: bounded(input.evidence),
    key: input.key ?? input.source + ":" + ref,
  }
}

/**
 * One writer at a time on the event log.
 *
 * Every rewrite — re-arm, consume, revive — is a read-modify-write of one file. The daemon, a
 * queueing chief and a shipping pass all do it concurrently, so a stale read inside a rewrite
 * writes back a log that has already lost a just-appended event: a queue that reports `queued`
 * and never lands. Appends alone are atomic; the rewrites are not, so they take the lock and
 * re-read inside it.
 */
const eventLock = (input: { readonly id: string; readonly home?: string | undefined }): string =>
  join(workstreamDir(input.home), input.id + ".events.lock")

const withEventLock = async <A>(
  input: { readonly id: string; readonly home?: string | undefined },
  run: () => Promise<A>,
): Promise<A> => {
  const path = eventLock(input)
  await mkdir(workstreamDir(input.home), { recursive: true })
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
    const held = await readFile(path, "utf8")
      .then((text) => Number(text.trim()))
      .catch(() => NaN)
    const stale = await stat(path)
      .then((info) => Date.now() - info.mtimeMs > 30_000)
      .catch(() => true)
    // A holder that is gone, or a lock older than any rewrite should take, is stale.
    if (stale || !Number.isFinite(held) || !alivePid(held)) await rm(path, { force: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("event log is locked: " + path)
}

const alivePid = (pid: number): boolean => {
  // oxlint-disable-next-line plumb-effect/no-try-catch -- the signal is the answer
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** One observed change the kernel has not consumed yet. */
export const Event = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  at: Schema.String,
  payload: Schema.Unknown,
  headSha: Schema.optional(Schema.String),
  actor: Schema.optional(Schema.String),
  status: Schema.Literals(["pending", "consumed"]),
  /**
   * When a human retired this event by hand. The open-set driver re-arms a consumed event
   * because the issue is still open; a hand retirement is an instruction, so it survives until
   * the issue itself moves again. Without this, retiring an open issue is a no-op: it came back
   * on the next poll, 934 times for one enterprise event.
   */
  retiredAt: Schema.optional(Schema.String),
  /** Why a human retired it. A move, a duplicate, a closed issue: the reason a reader needs. */
  retiredReason: Schema.optional(Schema.String),
  provenance: Schema.optional(Provenance),
})
export type Event = typeof Event.Type

export class EventDecodeError extends Data.TaggedError("EventDecodeError")<{
  readonly path: string
  readonly detail: string
}> {}

/**
 * The append-only event log for one workstream.
 *
 * @param input - the workstream id and optional home.
 * @returns the JSONL path.
 */
export const eventFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(workstreamDir(input.home), input.id + ".events.jsonl")

/**
 * How long a manual runner may hold an event before the daemon may take it.
 *
 * The daemon scans every minute, so a claim has to outlive the gap between a human queueing
 * work and starting it, and be short enough that a crash costs one expiry rather than a queue.
 */
export const CLAIM_TTL_MS = 10 * 60 * 1000

export interface Claim {
  readonly eventId: string
  readonly by: string
  readonly at: string
  readonly until: string
}

const claimsFile = (input: { readonly id: string; readonly home?: string | undefined }): string =>
  join(workstreamDir(input.home), input.id + ".claims.json")

/** Claims in the sidecar file; a malformed file claims nothing rather than blocking work. */
export const readClaims = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<ReadonlyArray<Claim>> => {
  const text = await readFile(claimsFile(input), "utf8").catch(() => undefined)
  if (text === undefined) return []
  // oxlint-disable-next-line plumb-effect/no-try-catch -- a corrupt claim file claims nothing
  try {
    const decoded: unknown = JSON.parse(text)
    if (!Array.isArray(decoded)) return []
    return decoded.filter(
      (entry): entry is Claim =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.eventId === "string" &&
        typeof entry.by === "string" &&
        typeof entry.at === "string" &&
        typeof entry.until === "string",
    )
  } catch {
    return []
  }
}

/** Whether a live claim holds this event, so the daemon must skip it rather than race it. */
export const claimedLive = (
  claims: ReadonlyArray<Claim>,
  eventId: string,
  now: number,
): Claim | undefined =>
  claims.find((claim) => claim.eventId === eventId && Date.parse(claim.until) > now)

/**
 * Claim a pending event for a manual runner.
 *
 * The daemon takes pending work every minute; a human who queues an event and then starts it by
 * hand loses the race silently, and 'NoPendingEvents' reads like their mistake. A claim makes the
 * window explicit: the daemon skips it, and a second runner is refused by name.
 */
export const claimEvent = async (input: {
  readonly id: string
  readonly eventId: string
  readonly by: string
  readonly at: string
  readonly ttlMs?: number | undefined
  readonly home?: string | undefined
}): Promise<"claimed" | "live-claim" | "not-pending"> => {
  const events = await readEvents(input)
  const event = events.find((candidate) => candidate.id === input.eventId)
  if (event === undefined || event.status !== "pending") return "not-pending"
  const now = Date.parse(input.at)
  const claims = (await readClaims(input)).filter((claim) => Date.parse(claim.until) > now)
  const held = claimedLive(claims, input.eventId, now)
  if (held !== undefined && held.by !== input.by) return "live-claim"
  const until = new Date(now + (input.ttlMs ?? CLAIM_TTL_MS)).toISOString()
  const next = [
    ...claims.filter((claim) => claim.eventId !== input.eventId),
    { eventId: input.eventId, by: input.by, at: input.at, until },
  ]
  const path = claimsFile(input)
  await mkdir(workstreamDir(input.home), { recursive: true })
  const temporary = path + ".tmp-" + process.pid
  await writeFile(temporary, JSON.stringify(next) + "\n")
  await rename(temporary, path)
  return "claimed"
}

/**
 * Append one event; the log is the clock, so it is never rewritten on append.
 *
 * Several sources observe the same work — a Linear poll, a chat list, a signal report — so the
 * append is a no-op when the log already holds the same id or the same provenance key. The result
 * says whether the event was appended, which is what a producer reports as queued vs. already
 * queued.
 */
export const appendEvent = async (input: {
  readonly id: string
  readonly event: Event
  readonly home?: string | undefined
}): Promise<boolean> => {
  const appended = await appendEvents({ id: input.id, events: [input.event], home: input.home })
  return appended.length > 0
}

/** Append many events with one read and one write; a producer that queues a list does not reread per item. */
const appendEventsLocked = async (input: {
  readonly id: string
  readonly events: ReadonlyArray<Event>
  readonly home?: string | undefined
}): Promise<ReadonlyArray<string>> => {
  const existing = await readEvents(input)
  const byId = new Map(existing.map((event) => [event.id, event] as const))
  const byKey = new Map(
    existing.flatMap((event) =>
      event.provenance === undefined ? [] : [[event.provenance.key, event] as const],
    ),
  )
  const added: Array<Event> = []
  const revived: Array<Event> = []
  for (const event of input.events) {
    const key = event.provenance?.key
    const match = byId.get(event.id) ?? (key === undefined ? undefined : byKey.get(key))
    if (match === undefined) {
      added.push(event)
      continue
    }
    // A retired event is not a duplicate: the human asked for the work again. The row is
    // replaced by the new request (new id, new at, new payload) so the log stays one row per
    // item and the pass has the text it was asked to work on.
    if (match.status === "consumed") revived.push(event)
  }
  if (added.length === 0 && revived.length === 0) return []
  await mkdir(workstreamDir(input.home), { recursive: true })
  if (revived.length > 0) {
    const replacement = new Map(revived.map((event) => [event.id, event] as const))
    const byOldId = new Map(
      revived.flatMap((event) => {
        const key = event.provenance?.key
        const match = byId.get(event.id) ?? (key === undefined ? undefined : byKey.get(key))
        return match === undefined ? [] : [[match.id, event] as const]
      }),
    )
    const text = existing
      .map((event) => JSON.stringify(replacement.get(event.id) ?? byOldId.get(event.id) ?? event))
      .join("\n")
    const path = eventFile(input)
    const temporary = path + ".tmp-" + process.pid
    await writeFile(temporary, text + "\n")
    await rename(temporary, path)
  }
  if (added.length > 0)
    await appendFile(
      eventFile(input),
      added.map((event) => JSON.stringify(event)).join("\n") + "\n",
    )
  return [...revived.map((event) => event.id), ...added.map((event) => event.id)]
}

/** Read the whole event log; a malformed line is a typed error, not a silent skip. */
export const readEvents = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<ReadonlyArray<Event>> => {
  const path = eventFile(input)
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return []
  const events: Array<Event> = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const decoded = Schema.decodeResult(Schema.fromJsonString(Event))(line)
    if (Result.isFailure(decoded))
      throw new EventDecodeError({ path, detail: String(decoded.failure) })
    events.push(decoded.success)
  }
  return events
}

/**
 * Re-arm events that are still open work but were consumed by an earlier pass.
 *
 * A Linear issue keeps one event id for its whole life (`linear:issue:<uuid>`); consuming that
 * event does not mean the issue is Done. Without reopening, the id is permanently invisible to
 * every later poll and the open-set driver cannot queue it again. The log stays one row per
 * event; only the status and timestamp move.
 */
const reopenEventsLocked = async (input: {
  readonly id: string
  readonly ids: ReadonlyArray<string>
  readonly at: string
  /** Fresh payloads to put on the matching rows, including still-pending ones. */
  readonly events?: ReadonlyArray<Pick<Event, "id" | "payload">> | undefined
  readonly home?: string | undefined
}): Promise<ReadonlyArray<string>> => {
  if (input.ids.length === 0) return []
  const events = await readEvents(input)
  const reopened = new Set(input.ids)
  const fresh = new Map((input.events ?? []).map((event) => [event.id, event.payload]))
  let changed = false
  const text = events
    .map((event) => {
      if (!reopened.has(event.id)) return event
      const payload = fresh.get(event.id)
      if (event.status === "consumed") {
        // A hand retirement re-arms only when the source moved after it.
        const freshAt =
          payload === undefined ? undefined : (payload as { readonly at?: unknown }).at
        if (
          event.retiredAt !== undefined &&
          (typeof freshAt !== "string" || Date.parse(freshAt) <= Date.parse(event.retiredAt))
        )
          return event
        changed = true
        return {
          ...event,
          ...(payload === undefined ? {} : { payload }),
          status: "pending" as const,
          at: input.at,
        }
      }
      if (payload !== undefined && JSON.stringify(payload) !== JSON.stringify(event.payload)) {
        changed = true
        return { ...event, payload }
      }
      return event
    })
    .map((event) => JSON.stringify(event))
    .join("\n")
  if (!changed) return []
  const path = eventFile(input)
  const temporary = path + ".tmp"
  await writeFile(temporary, text + (text === "" ? "" : "\n"))
  await rename(temporary, path)
  return events
    .filter((event) => reopened.has(event.id) && event.status === "consumed")
    .map((event) => event.id)
}

/** Mark exactly these events consumed; a crash before this replays them. */
const consumeEventsLocked = async (input: {
  readonly id: string
  readonly ids: ReadonlyArray<string>
  /** Set when a human retired the event: the open-set driver then leaves it alone. */
  readonly retire?: { readonly at: string; readonly reason?: string | undefined } | undefined
  readonly home?: string | undefined
}): Promise<void> => {
  const consumed = new Set(input.ids)
  const events = await readEvents(input)
  const text = events
    .map((event) =>
      JSON.stringify(
        consumed.has(event.id)
          ? {
              ...event,
              status: "consumed" as const,
              ...(input.retire === undefined
                ? {}
                : {
                    retiredAt: input.retire.at,
                    ...(input.retire.reason === undefined
                      ? {}
                      : { retiredReason: input.retire.reason }),
                  }),
            }
          : event,
      ),
    )
    .join("\n")
  const path = eventFile(input)
  const temporary = path + ".tmp"
  await writeFile(temporary, text + (text === "" ? "" : "\n"))
  await rename(temporary, path)
}

/** Serialised wrappers: the three rewrites re-read inside the lock. */
export const appendEvents = (
  input: Parameters<typeof appendEventsLocked>[0],
): ReturnType<typeof appendEventsLocked> => withEventLock(input, () => appendEventsLocked(input))

/**
 * Rewrite a pending event's brief in place.
 *
 * A chief that researches while the queue drains finds better text than it queued. Retiring and
 * re-queueing would change the id and the `at`, which moves the event in the order — so an update
 * would silently re-rank the queue. Amending keeps id and time, and only the words move.
 */
export const amendEvent = (input: {
  readonly id: string
  readonly eventId: string
  readonly text: string
  readonly by: string
  readonly home?: string | undefined
}): Promise<void> =>
  withEventLock(input, async () => {
    const events = await readEvents(input)
    const index = events.findIndex((event) => event.id === input.eventId)
    if (index < 0)
      throw new EventDecodeError({
        path: eventFile(input),
        detail: "EventNotFound: " + input.eventId,
      })
    const event = events[index]
    if (event === undefined) return
    if (event.status !== "pending")
      throw new EventDecodeError({
        path: eventFile(input),
        detail: "EventNotPending: " + input.eventId + " is " + event.status,
      })
    const payload =
      typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload)
        ? { ...(event.payload as Record<string, unknown>) }
        : {}
    const amended: Event = {
      ...event,
      payload: {
        ...payload,
        task: input.text,
        amendedAt: new Date().toISOString(),
        amendedBy: input.by,
      },
    }
    const next = events.map((entry, position) => (position === index ? amended : entry))
    const path = eventFile(input)
    const temporary = path + ".tmp-" + process.pid
    await writeFile(temporary, next.map((entry) => JSON.stringify(entry)).join("\n") + "\n")
    await rename(temporary, path)
  })
export const consumeEvents = (
  input: Parameters<typeof consumeEventsLocked>[0],
): ReturnType<typeof consumeEventsLocked> => withEventLock(input, () => consumeEventsLocked(input))

export const reopenEvents = (
  input: Parameters<typeof reopenEventsLocked>[0],
): ReturnType<typeof reopenEventsLocked> => withEventLock(input, () => reopenEventsLocked(input))
