import { Data } from "effect"
import { join } from "node:path"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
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

/** One observed change the kernel has not consumed yet. */
export const Event = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  at: Schema.String,
  payload: Schema.Unknown,
  headSha: Schema.optional(Schema.String),
  actor: Schema.optional(Schema.String),
  status: Schema.Literals(["pending", "consumed"]),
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
  const key = input.event.provenance?.key
  const existing = await readEvents(input)
  if (
    existing.some(
      (event) =>
        event.id === input.event.id || (key !== undefined && event.provenance?.key === key),
    )
  )
    return false
  await mkdir(workstreamDir(input.home), { recursive: true })
  await appendFile(eventFile(input), JSON.stringify(input.event) + "\n")
  return true
}

/** Append many events with one read and one write; a producer that queues a list does not reread per item. */
export const appendEvents = async (input: {
  readonly id: string
  readonly events: ReadonlyArray<Event>
  readonly home?: string | undefined
}): Promise<ReadonlyArray<string>> => {
  const existing = await readEvents(input)
  const seen = new Set(existing.map((event) => event.id))
  const keys = new Set(
    existing.flatMap((event) => (event.provenance === undefined ? [] : [event.provenance.key])),
  )
  const fresh = input.events.filter(
    (event) => !seen.has(event.id) && !keys.has(event.provenance?.key ?? ""),
  )
  if (fresh.length === 0) return []
  await mkdir(workstreamDir(input.home), { recursive: true })
  await appendFile(eventFile(input), fresh.map((event) => JSON.stringify(event)).join("\n") + "\n")
  return fresh.map((event) => event.id)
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
export const reopenEvents = async (input: {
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
export const consumeEvents = async (input: {
  readonly id: string
  readonly ids: ReadonlyArray<string>
  readonly home?: string | undefined
}): Promise<void> => {
  const consumed = new Set(input.ids)
  const events = await readEvents(input)
  const text = events
    .map((event) =>
      JSON.stringify(consumed.has(event.id) ? { ...event, status: "consumed" } : event),
    )
    .join("\n")
  const path = eventFile(input)
  const temporary = path + ".tmp"
  await writeFile(temporary, text + (text === "" ? "" : "\n"))
  await rename(temporary, path)
}
