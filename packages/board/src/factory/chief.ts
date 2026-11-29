/**
 * The chief: the decisions a durable attention task makes, and the handoff that moves a Pi
 * session into one.
 *
 * `packages/board/extensions/factory.ts` is the shell. It opens a Pi Durable Harness over
 * `~/.factory/chief/<session-id>`, installs the attention task, and lets the task sleep with
 * `runtime.sleepUntil` and wake through `onWake`. Everything the task *decides* is here: what
 * attention prints, whether that line is new, how much of the Pi transcript the chief
 * conversation already holds, and whether a handoff was planned and confirmed before it is
 * applied. A decision that needs a Harness, a live Pi session and a filesystem watch to be
 * tested is a decision nobody tests; these need none of the three.
 *
 * One store, not two. The chief journal holds the *session's* position — what was printed, what
 * was imported, which handoff was applied — and the factory's own truth (workstreams, receipts,
 * events, desk) is read through `factory status`, never copied here. See
 * `docs/adr/0016-the-chief-is-a-durable-session.md`.
 *
 * It imports node builtins and nothing else: the Pi extension loads it inside a Pi process, which
 * has neither this workspace's `node_modules` nor the factory's Effect store.
 *
 * The boundary this module states and does not cross: the chief conversation is durable as a
 * *record*. The transcript the handoff imported, the attention checkpoints and the handoff record
 * all survive a restart in the chief's journal, and the same Pi session id always addresses the
 * same journal. The chief's model turns are still the Pi session's: generation does not run on
 * this Harness. A chief that runs its own turns is the next cut, and it needs a model catalog on
 * the harness, not a wider this.
 */
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"

/**
 * The factory home, spelled here rather than imported from `store.ts`.
 *
 * `store.ts` says the same thing in one line. The duplication buys the extension its import
 * graph: node builtins only, so the module loads in a Pi process where this workspace's packages
 * are not installed.
 */
const factoryHome = (): string =>
  process.env.FACTORY_HOME === undefined || process.env.FACTORY_HOME === ""
    ? join(homedir(), ".factory")
    : process.env.FACTORY_HOME

/**
 * One workstream row as `factory status --json` serves it.
 *
 * Every field but `id` and `phase` is optional: a row for a workstream adopted a minute ago has
 * no receipt, no checkpoint and no desk item yet, and the printer reads an absent field as
 * "none" rather than refusing the row.
 */
export interface Row {
  readonly id: string
  readonly phase: string
  readonly head?: string
  readonly checkpoint?: { readonly sha?: string }
  readonly notify?: { readonly session?: string; readonly transport?: string } | undefined
  readonly running?: { readonly pass?: number } | null
  readonly pendingEvents?: number
  readonly nextEvent?: { readonly id?: string } | null
  readonly openDesk?: { readonly id?: string } | null
  readonly held?: { readonly reason?: string } | null
  readonly lastReceipt?: { readonly pass?: number; readonly status?: string } | null
}

/**
 * The one line a chief is told about a workstream, and the line it is *not* told twice.
 *
 * It is the same document `factory status` prints, narrowed to what a chief acts on. `head` is
 * deliberately absent: a pushed checkpoint moves it every pass, and a chief that woke for that
 * would be woken by its own progress. It changes when the line changes, and the line is what the
 * message says — a dedupe on anything else would let the message and its key disagree.
 */
export const attentionLine = (row: Row): string =>
  [
    "factory " + row.id + " attention",
    "phase " + row.phase,
    "running " + (row.running?.pass === undefined ? "none" : "pass #" + row.running.pass),
    "pending " + String(row.pendingEvents ?? 0),
    "next " + (row.nextEvent?.id ?? "none"),
    "desk " + (row.openDesk?.id ?? "none"),
    "held " + (row.held?.reason ?? "none"),
    "checkpoint " + (row.checkpoint?.sha === undefined ? "none" : row.checkpoint.sha.slice(0, 8)),
    "last " + (row.lastReceipt?.pass === undefined ? "none" : "pass #" + row.lastReceipt.pass),
  ].join(" · ")

/**
 * Where one session's chief journal lives.
 *
 * The session id *is* the address: a handoff, an extension reload and a second process all
 * derive the same directory from the same id, so the conversation a chief is handed is the
 * conversation it finds after a restart. Nothing else is needed to "keep the session
 * addressable", which is why there is no second index file to fall out of step with this one.
 *
 * @param input - the factory home (default `FACTORY_HOME`) and the Pi session id.
 * @returns the JSONL directory the Harness opens for this chief.
 */
export const chiefDir = (input: {
  readonly session: string
  readonly home?: string | undefined
}): string => join(input.home ?? factoryHome(), "chief", encodeURIComponent(input.session))

/** The file one chief's handoff record is written to: the mandate, and where it came from. */
export const handoffFile = (input: {
  readonly session: string
  readonly home?: string | undefined
}): string => join(chiefDir(input), "handoff.json")

/**
 * What the attention task carries across a sleep.
 *
 * This is the whole of the chief's memory of attention, and it is committed with the sleep
 * itself: a process that dies between two passes loses nothing but the time it was asleep, and
 * the next process reads the printed lines back rather than starting from a blank map and
 * re-announcing everything it can see.
 */
export interface ChiefCheckpoint {
  /** The exact line last delivered for each workstream, keyed by workstream id. */
  readonly printed: Readonly<Record<string, string>>
  /** How many lines of the Pi transcript the chief conversation already holds. */
  readonly imported: number
  /** How many messages this chief has delivered; the handoff record cites it. */
  readonly announcements: number
  /**
   * Envelope refs this chief already woke for, oldest first.
   *
   * It lives in the checkpoint, not in the process, because the mailbox is at-least-once and
   * a restarted session sees the same delivery again. A ref is `senderDid\0messageId`; the
   * list is bounded so a long-lived chief's journal cannot grow without limit.
   */
  readonly seen: ReadonlyArray<string>
  /** When this checkpoint was committed, as the task's own clock wrote it. */
  readonly at: string
}

/** The checkpoint of a chief that has never woken: nothing printed, nothing imported. */
export const emptyChiefCheckpoint = (at: string): ChiefCheckpoint => ({
  printed: {},
  imported: 0,
  announcements: 0,
  seen: [],
  at,
})

const object = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** How many envelope refs a checkpoint remembers; older refs fall out of the window. */
export const MAX_SEEN_ENVELOPES = 64

/**
 * Read a checkpoint back from the task's journal.
 *
 * Read defensively, as the house style requires: a journal written by an older shape, or one a
 * partial write left half-decoded, degrades to "this chief has printed nothing yet" — which costs
 * one repeated message, never a wrong one.
 *
 * @param value - whatever the journal held.
 * @returns a checkpoint, never `undefined`.
 */
export const decodeChiefCheckpoint = (value: unknown): ChiefCheckpoint => {
  if (!object(value)) return emptyChiefCheckpoint("")
  const printed: Record<string, string> = {}
  if (object(value["printed"]))
    for (const [id, line] of Object.entries(value["printed"]))
      if (typeof line === "string") printed[id] = line
  const count = (candidate: unknown): number =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
      ? Math.floor(candidate)
      : 0
  const seen: Array<string> = []
  if (Array.isArray(value["seen"]))
    for (const ref of value["seen"]) if (typeof ref === "string") seen.push(ref)
  return {
    printed,
    imported: count(value["imported"]),
    announcements: count(value["announcements"]),
    seen: seen.slice(-MAX_SEEN_ENVELOPES),
    at: typeof value["at"] === "string" ? value["at"] : "",
  }
}

/** What one wake does: the checkpoint to commit, and the message to deliver or not. */
export interface ChiefWake {
  readonly checkpoint: ChiefCheckpoint
  /** The message text, or `null` when every line this session hears about is one it already has. */
  readonly announce: string | null
}

/**
 * Read the truth, and say whether this session needs to be told about it.
 *
 * The comparison is against the checkpoint, not against anything held in memory: that is what
 * makes a reload, a restart and a second process behave like the first one. A workstream whose
 * printed line is unchanged is skipped even when its row moved in a field the line does not
 * show, so a running pass's own bookkeeping cannot wake the chief it is already being watched by.
 *
 * @param input - the rows `factory status` served, this session, the last checkpoint, and now.
 * @returns the checkpoint to commit and the message to send (or `null`).
 */
export const chiefWake = (input: {
  readonly rows: ReadonlyArray<Row>
  readonly session: string
  readonly checkpoint: ChiefCheckpoint
  readonly at: string
}): ChiefWake => {
  const printed: Record<string, string> = { ...input.checkpoint.printed }
  const lines: Array<string> = []
  for (const row of input.rows) {
    const notify = row.notify
    if (notify?.session !== input.session) continue
    // The board is the transport this extension delivers; an intercom-bound workstream has its
    // own client and would be told twice if this one spoke for it.
    if ((notify.transport ?? "intercom") !== "board") continue
    const line = attentionLine(row)
    if (printed[row.id] === line) continue
    printed[row.id] = line
    lines.push(line)
  }
  return {
    checkpoint: {
      printed,
      imported: input.checkpoint.imported,
      announcements: input.checkpoint.announcements + (lines.length === 0 ? 0 : 1),
      seen: input.checkpoint.seen,
      at: input.at,
    },
    announce: lines.length === 0 ? null : lines.join("\n"),
  }
}

/**
 * The one wake a mailbox delivery is allowed, across restarts.
 *
 * The board client's in-memory `WakeLedger` is enough for one process. A durable task restarts,
 * so its memory is the checkpoint: a delivery replayed after a restart is acknowledged without
 * starting a second turn because the ref was committed with the previous sleep.
 */
export interface EnvelopeArrival {
  readonly receipt?: {
    readonly message?: { readonly senderDid?: string; readonly messageId?: string }
    readonly state?: string
  }
}

/** The key a delivery is deduped by: the mailbox's own identity for one message. */
export const envelopeRef = (input: {
  readonly senderDid: string
  readonly messageId: string
}): string => input.senderDid + "\u0000" + input.messageId

const arrivalRef = (arrival: EnvelopeArrival): string | undefined => {
  const message = arrival.receipt?.message
  if (message === undefined) return undefined
  if (typeof message.senderDid !== "string" || typeof message.messageId !== "string")
    return undefined
  return envelopeRef({ senderDid: message.senderDid, messageId: message.messageId })
}

/** What a mail read decides: the checkpoint to commit and the envelopes that are news. */
export interface ChiefMailWake {
  readonly checkpoint: ChiefCheckpoint
  readonly woke: ReadonlyArray<string>
}

/**
 * Wake once per envelope, not once per delivery.
 *
 * A duplicate inside one page is deduped by the same set as one from the previous process, so
 * the batch and the journal share one rule. An already-acked delivery is history and is never
 * news, which is the one case the journal does not have to remember.
 *
 * @param input - the page's arrivals and the checkpoint the previous wake committed.
 * @returns the checkpoint to commit and the refs this wake is for.
 */
export const chiefMailWake = (input: {
  readonly arrivals: ReadonlyArray<EnvelopeArrival>
  readonly checkpoint: ChiefCheckpoint
}): ChiefMailWake => {
  const seen = [...input.checkpoint.seen]
  const known = new Set(seen)
  const woke: Array<string> = []
  for (const arrival of input.arrivals) {
    const ref = arrivalRef(arrival)
    if (ref === undefined) continue
    if (arrival.receipt?.state === "acked") continue
    if (known.has(ref)) continue
    known.add(ref)
    seen.push(ref)
    woke.push(ref)
  }
  return {
    checkpoint: { ...input.checkpoint, seen: seen.slice(-MAX_SEEN_ENVELOPES) },
    woke,
  }
}

/** The Rat King NSID a session's presence is published under. */
export const ATTENTION_STATUS = "sh.mschf.ratking.attention.status" as const

/**
 * The presence record one durable task publishes for the workstreams it speaks for.
 *
 * The protocol's decoder reads `host`, `actor` and `ttl`; `workstreams` and `at` are carried
 * beside them, so a reader that only knows presence still decodes the heartbeat and a factory
 * reader can name what stopped without a second store.
 */
export interface AttentionHeartbeat {
  readonly $type: typeof ATTENTION_STATUS
  readonly host: string
  readonly actor: string
  readonly ttl: number
  readonly workstreams: ReadonlyArray<string>
  readonly at: string
}

/**
 * Build the record a session publishes on every attention wake.
 *
 * @param input - the host, the session's actor, its workstreams and the ttl in seconds.
 * @returns the `sh.mschf.ratking.attention.status` record.
 */
export const attentionHeartbeat = (input: {
  readonly host: string
  readonly actor: string
  readonly workstreams: ReadonlyArray<string>
  readonly ttl: number
  readonly at: string
}): AttentionHeartbeat => ({
  $type: ATTENTION_STATUS,
  host: input.host,
  actor: input.actor,
  ttl: input.ttl,
  workstreams: input.workstreams,
  at: input.at,
})

/** Why a heartbeat is or is not evidence that a session is awake. */
export type HeartbeatState = "alive" | "stale" | "stopped"

/** The explicit answer a reader gets instead of a silent absence. */
export interface HeartbeatReport {
  readonly state: HeartbeatState
  readonly at: string | null
  readonly ageMs: number | null
  /** One line naming the state and what produced it; never empty. */
  readonly reason: string
}

/**
 * Classify a heartbeat file.
 *
 * There is no fourth answer. A missing file is `stopped` (the task never ran or its state was
 * removed), a stopped marker is `stopped`, an unreadable time or an age beyond the ttl is
 * `stale`, and everything else is `alive`. Returning `false` for all of these is how a dead
 * chief became silent; the caller now has a reason to print.
 *
 * @param input - the decoded heartbeat (or anything), now, and the ttl to assume when absent.
 * @returns the state, its age, and the reason in words.
 */
export const heartbeatReport = (input: {
  readonly heartbeat: unknown
  readonly now: number
  readonly defaultTtlSeconds?: number | undefined
}): HeartbeatReport => {
  if (!object(input.heartbeat))
    return {
      state: "stopped",
      at: null,
      ageMs: null,
      reason: "no heartbeat: the attention task is not running",
    }
  const value = input.heartbeat
  const at = typeof value["at"] === "string" ? value["at"] : null
  if (value["stopped"] === true)
    return { state: "stopped", at, ageMs: null, reason: "the attention task reported stopped" }
  if (at === null)
    return { state: "stale", at, ageMs: null, reason: "the heartbeat has no readable time" }
  const beat = Date.parse(at)
  if (!Number.isFinite(beat))
    return { state: "stale", at, ageMs: null, reason: "the heartbeat time does not parse" }
  const ttl =
    typeof value["ttl"] === "number" && Number.isFinite(value["ttl"]) && value["ttl"] > 0
      ? value["ttl"]
      : (input.defaultTtlSeconds ?? 60)
  const ageMs = Math.max(0, input.now - beat)
  if (ageMs > ttl * 1000)
    return {
      state: "stale",
      at,
      ageMs,
      reason:
        "the heartbeat is " +
        String(Math.round(ageMs / 1000)) +
        "s old, beyond its " +
        String(ttl) +
        "s ttl",
    }
  return { state: "alive", at, ageMs, reason: "the heartbeat is fresh" }
}

/** One thing that was said in the Pi session, and the transcript line it came from. */
export interface Turn {
  /** The zero-based index of this turn among the session file's non-empty lines. */
  readonly line: number
  readonly role: "user" | "assistant" | "tool"
  readonly text: string
}

/** A Pi session transcript, read the way the handoff imports it. */
export interface Transcript {
  readonly turns: ReadonlyArray<Turn>
  /** How many non-empty lines the file has, the cursor an import commits. */
  readonly lines: number
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part): part is { readonly type: string; readonly text: string } => {
      return object(part) && part["type"] === "text" && typeof part["text"] === "string"
    })
    .map((part) => part.text)
    .join("\n")
}

/**
 * Read a Pi session file into turns.
 *
 * A Pi session is line-delimited JSON with more than messages in it: session headers, model
 * changes, thinking-level changes, labels. Only `type: "message"` records are conversation, and
 * a line that does not decode is skipped rather than failing the import — a transcript is a log,
 * and half of one is better than none when the alternative is a chief that cannot be handed a
 * conversation because a byte is torn.
 *
 * @param jsonl - the session file's text.
 * @returns the turns and the line count a later import resumes from.
 */
export const readTranscript = (jsonl: string): Transcript => {
  const turns: Array<Turn> = []
  let line = 0
  for (const raw of jsonl.split("\n")) {
    if (raw.trim() === "") continue
    const at = line
    line += 1
    let record: unknown
    try {
      record = JSON.parse(raw)
    } catch {
      continue
    }
    if (!object(record) || record["type"] !== "message") continue
    const message = record["message"]
    if (!object(message)) continue
    const role = message["role"]
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue
    const text = textOf(message["content"])
    if (text.trim() === "") continue
    turns.push({ line: at, role: role === "toolResult" ? "tool" : role, text })
  }
  return { turns, lines: line }
}

/** What an import adds to the chief conversation: the new turns, and the cursor past them. */
export interface ChiefImport {
  readonly turns: ReadonlyArray<Turn>
  /** The line count to commit; unchanged when nothing new arrived. */
  readonly imported: number
  /** Whether anything is new at all, which is what decides between a commit and a no-op. */
  readonly fresh: boolean
}

/**
 * The turns an import has not already committed.
 *
 * The cursor is a line count, so an import is idempotent: importing the same file twice adds
 * nothing the second time, and a session that appended while the chief slept adds exactly the
 * new tail. That is the whole mechanism keeping the durable conversation equal to the Pi one
 * without a diff, a hash or a second index.
 *
 * @param input - the transcript read now, and the cursor the checkpoint holds.
 * @returns the new turns and the cursor to commit.
 */
export const chiefImport = (input: {
  readonly transcript: Transcript
  readonly imported: number
}): ChiefImport => {
  const cursor = Math.min(Math.max(input.imported, 0), input.transcript.lines)
  const turns = input.transcript.turns.filter((turn) => turn.line >= cursor)
  return {
    turns,
    imported: Math.max(cursor, input.transcript.lines),
    fresh: turns.length > 0,
  }
}

/**
 * The ticket a mandate names as the first piece of work, if it names one.
 *
 * The ticket does not invent a ticket id. A chief handed "task task-1795906953111" starts on
 * that task; a chief handed a conversation and no id starts on the mandate itself, which the
 * plan says in those words rather than guessing at a number the human never wrote.
 *
 * @param mandate - the human conversation the handoff carries.
 * @returns the id, or `null` when the mandate names none.
 */
export const firstTicket = (mandate: string): string | null => {
  for (const line of mandate.split("\n")) {
    const match = /^\s*(?:task|ticket)\s+([A-Za-z0-9][A-Za-z0-9._-]*)/i.exec(line)
    if (match?.[1] !== undefined) return match[1]
  }
  return null
}

/** What a handoff is planned from: the session the human is in, and what they asked for. */
export interface HandoffInput {
  /** The directory the human is working in. The room is created around it. */
  readonly cwd: string
  /** The Pi session that receives the factory's notices and owns the transcript. */
  readonly session: string
  /** The human conversation so far: what the new chief is handed. */
  readonly mandate: string
  /** `ctx.sessionManager.getSessionFile()`: where that conversation is on disk, if it is yet. */
  readonly transcript?: string | undefined
  /** The Linear project the workstream reports to. */
  readonly project: string
  /** The room-bound durable worker command the factory will run for a pass. */
  readonly worker: string
  /** Where rooms live; default `.room` beside the checkout. */
  readonly root?: string | undefined
  /** The repo, when the human named one; default the checkout's own origin-less name. */
  readonly repo?: string | undefined
}

/** An id the factory and the room both accept: lowercase, dash-joined, no leading or trailing dash. */
const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "work"

/**
 * A word as a shell will read it back.
 *
 * Every other step is an argv list, so nothing re-splits its arguments. The worker is a single
 * command string — the factory hands it to a shell — so a checkout under a path with a space
 * would otherwise arrive at `room run` as two args and fail there, one layer away from the plan
 * that named it.
 */
const shellWord = (value: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.split("'").join("'\\''") + "'"

/**
 * The plan a handoff reports before anything is created.
 *
 * It is a value, not a side effect: the plan is what the human reads and confirms, and every
 * command in it is derived here so the thing confirmed and the thing applied cannot drift. The
 * plan's `id` is what confirmation names, which is how "apply" refuses a plan the human never
 * saw — including one from an earlier session at the same path.
 *
 * @param input - the checkout, the session, the mandate, the transcript and the worker.
 * @returns the room, workstream, first ticket, transcript and notify target, and the commands.
 */
export const handoffPlan = (input: HandoffInput): HandoffPlan => {
  const checkout = resolve(input.cwd)
  const name = basename(checkout)
  const scope = name === "" ? "work" : name
  const root = resolve(checkout, input.root ?? ".room")
  const roomId = slug(scope)
  const label = scope
  const workstream = slug(label)
  const worktree = join(root, roomId, "worktree")
  const ticket = firstTicket(input.mandate)
  const transcript = input.transcript === undefined ? null : resolve(input.transcript)
  const notify = { session: input.session, transport: "board" as const }
  // The durable worker is room-bound, not merely room-adjacent: a pass that ran the worker
  // outside `room run` would have a journal no room can pause, move or snapshot. It names its root
  // because `room run` resolves the default `.room` against the *cwd* it is started in, which for a
  // pass is the room's own worktree — a directory whose `.room` is not the room root, so the
  // default would report RoomNotFound for the room the plan just created.
  const worker = "room run --id " + roomId + " --root " + shellWord(root) + " -- " + input.worker
  const record = JSON.stringify({
    session: input.session,
    transcript,
    mandate: input.mandate,
    ticket,
  })
  const commands: ReadonlyArray<ReadonlyArray<string>> = [
    ["room", "new", "--repo", checkout, "--scope", scope, "--id", roomId, "--root", root],
    [
      "factory",
      "adopt",
      "--path",
      worktree,
      "--project",
      input.project,
      "--label",
      label,
      "--room",
      roomId,
      "--room-root",
      root,
      "--notify",
      input.session,
      "--notify-transport",
      "board",
      "--worker",
      worker,
    ],
    ["factory", "worker", "--id", workstream, "--worker", worker],
    ["factory", "event", "--id", workstream, "--kind", "handoff", "--payload", record],
  ]
  return {
    id: slug(input.session + "-" + workstream).slice(0, 48),
    room: { id: roomId, root, scope, repo: input.repo ?? checkout },
    workstream: { id: workstream, label, project: input.project, path: worktree },
    ticket,
    transcript,
    notify,
    worker,
    mandate: input.mandate,
    commands,
  }
}

/** Everything a human confirms before a handoff creates anything. */
export interface HandoffPlan {
  /** What confirmation names; recomputed from the session and the workstream. */
  readonly id: string
  readonly room: {
    readonly id: string
    readonly root: string
    readonly scope: string
    readonly repo: string
  }
  readonly workstream: {
    readonly id: string
    readonly label: string
    readonly project: string
    readonly path: string
  }
  /** The first ticket the mandate names, or `null` when the mandate is itself the first piece. */
  readonly ticket: string | null
  /** The Pi session file the chief conversation was imported from, or `null` before it exists. */
  readonly transcript: string | null
  readonly notify: { readonly session: string; readonly transport: "board" }
  /** The room-bound worker command the workstream runs its passes with. */
  readonly worker: string
  readonly mandate: string
  /** The exact argv of every step apply takes, in order. */
  readonly commands: ReadonlyArray<ReadonlyArray<string>>
}

/** The plan this session holds and the confirmation the model asked for. */
export interface HandoffApplyInput {
  /** The plan this session reported, or `undefined` when it never reported one. */
  readonly plan: HandoffPlan | undefined
  /** The plan id the model says the human confirmed. */
  readonly planId?: string | undefined
  /** Whether the model is applying after a human read the plan and said yes. */
  readonly confirmed?: boolean | undefined
}

/** A handoff either applies the plan that was reported and confirmed, or says why not. */
export type HandoffApply =
  | { readonly ok: true; readonly plan: HandoffPlan }
  | { readonly ok: false; readonly reason: string }

/**
 * The plan/apply boundary.
 *
 * Three refusals, each naming what is missing rather than silently doing the safer thing:
 * no plan reported, a plan id that is not the one this session reported, and an apply with no
 * confirmation. The tool is model-callable, so "the model meant to" is not evidence a human
 * agreed to a room, a workstream and a worker command in their checkout.
 *
 * @param input - the reported plan and the confirmation.
 * @returns the plan to apply, or the refusal to report.
 */
export const handoffApply = (input: HandoffApplyInput): HandoffApply => {
  const plan = input.plan
  if (plan === undefined)
    return {
      ok: false,
      reason:
        "no plan: call factory_handoff without `confirmed` first, read the plan back to the human, then call it with that plan's id and `confirmed: true`",
    }
  if (input.planId === undefined || input.planId !== plan.id)
    return {
      ok: false,
      reason:
        "plan " +
        plan.id +
        " is not the plan this session reported (" +
        (input.planId ?? "none") +
        "): a plan the human did not read is not a plan they confirmed",
    }
  if (input.confirmed !== true)
    return {
      ok: false,
      reason:
        "handoff " +
        plan.id +
        " is planned and not applied: report it to the human and call again with `confirmed: true` once they agree",
    }
  return { ok: true, plan }
}

/**
 * What the handoff writes down: the mandate, where the conversation was, and what it created.
 *
 * The session file is recorded as a path, not copied. A transcript is the Pi session's own
 * record and it keeps growing after the handoff; the chief journal holds the import cursor, so
 * the durable conversation can catch up from the same file instead of carrying a stale copy that
 * looks authoritative.
 */
export interface HandoffRecord {
  readonly version: 1
  readonly id: string
  readonly at: string
  readonly session: string
  readonly transcript: string | null
  readonly mandate: string
  readonly room: HandoffPlan["room"]
  readonly workstream: HandoffPlan["workstream"]
  readonly ticket: string | null
  readonly notify: HandoffPlan["notify"]
}

/**
 * The record one applied handoff leaves behind.
 *
 * @param input - the applied plan and when it was applied.
 * @returns the JSON value written to `handoff.json` under the chief's own directory.
 */
export const handoffRecord = (input: {
  readonly plan: HandoffPlan
  readonly at: string
}): HandoffRecord => ({
  version: 1,
  id: input.plan.id,
  at: input.at,
  session: input.plan.notify.session,
  transcript: input.plan.transcript,
  mandate: input.plan.mandate,
  room: input.plan.room,
  workstream: input.plan.workstream,
  ticket: input.plan.ticket,
  notify: input.plan.notify,
})
