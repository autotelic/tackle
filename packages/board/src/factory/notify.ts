import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { listDesk } from "./desk.ts"
import {
  defaultNotifyOutcomes,
  factoryHome,
  readWorkstream,
  type NotifyOutcome,
  type Workstream,
} from "./store.ts"
import { newestDesk } from "./truth.ts"

/*
 * The return edge: a pass that ended tells the session that started it.
 *
 * `factory status` is the truth, and it is pull: the chief learned that a pass finished, a gate
 * parked the workstream, or the worker died, by asking every ten minutes. This module is the
 * one push. It sends exactly one message per finished pass, through the intercom CLI the host
 * already has, and it changes nothing about the pass: a missing binary or an unreachable
 * session is recorded on the receipt, never turned into a pass failure.
 *
 * There is no notification store. The receipt is the record of what was told and whether it
 * arrived, so `factory status` keeps reading one receipt per pass and no second log can drift
 * from it.
 */

/** What one pass's receipt keeps about its notification attempt. */
export interface Notice {
  readonly session: string
  readonly outcome: NotifyOutcome
  /** Whether the CLI accepted it; a refusal is a fact about delivery, not about the pass. */
  readonly sent: boolean
  readonly detail?: string | undefined
  readonly at: string
}

/**
 * The part of a finished pass a notice is built from.
 *
 * Structural rather than the kernel's `PassOutcome`, so this module need not import the kernel
 * that imports it.
 */
export interface FinishedPass {
  readonly ok: boolean
  readonly reason?: string | undefined
  readonly receipt?:
    | {
        readonly workstream: string
        readonly pass: number
        readonly phase: Workstream["phase"]
        readonly checkpoint?: string | undefined
        readonly commit?: string | undefined
      }
    | undefined
}

/**
 * Which of the four things this pass is, or undefined when nothing reached a reader.
 *
 * A refusal before the receipt exists — a lock held by another pass, a workstream already
 * retired — is not an outcome: nobody worked, so nobody is told. The room's own refusals are
 * gates: its declaration is what was missing, and no retry of the same pass changes that.
 */
export const outcomeOf = (pass: FinishedPass): NotifyOutcome | undefined => {
  if (pass.receipt === undefined) return undefined
  if (pass.ok) return "done"
  const reason = pass.reason ?? ""
  if (reason === "blocked-on-human") return "blocked"
  if (
    reason.startsWith("gate-protected") ||
    reason === "quality-regressed" ||
    reason.startsWith("RoomVmWorkerGap") ||
    reason.startsWith("RoomVmUnavailable")
  )
    return "gate"
  return "failed"
}

/**
 * The message: the fields the chief would have read out of `factory status`, in one line, and
 * the command that answers the rest.
 */
export const noticeText = (input: {
  readonly workstream: string
  readonly pass: number
  readonly outcome: NotifyOutcome
  readonly phase: string
  readonly checkpoint: string | null
  readonly commit: string | null
  readonly desk: string | null
  readonly reason: string | null
}): string =>
  [
    "factory " + input.workstream + " pass #" + input.pass + " " + input.outcome,
    "phase " + input.phase,
    "checkpoint " + (input.checkpoint === null ? "none" : input.checkpoint.slice(0, 8)),
    "commit " + (input.commit === null ? "none" : input.commit.slice(0, 8)),
    "desk " + (input.desk ?? "none"),
    ...(input.reason === null ? [] : ["reason " + input.reason]),
    "next: factory status --json",
  ].join(" \u00b7 ")

/** The intercom CLI installed beside Pi; the same override a worker asks through. */
const intercomCli = (): string =>
  process.env.PI_INTERCOM_CLI ??
  join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-intercom", "cli.mjs")

/** Long enough for a local intercom, short enough that a hung one cannot hold a pass. */
const SEND_TIMEOUT_MS = 15_000

/** A notice the board carries, and the file its client writes when the session woke. */
export interface BoardNotice {
  readonly id: string
  readonly session: string
  readonly text: string
  readonly at: string
}

/** The directory one session's board notices and acknowledgements live in. */
export const boardNoticeDir = (input: {
  readonly session: string
  readonly home?: string | undefined
}): string =>
  join(input.home ?? factoryHome(), "board", "notices", encodeURIComponent(input.session))

/**
 * Resolve a short session id to the full id the extension uses.
 *
 * Intercom addresses a session by its short label; the extension writes its heartbeat under the
 * full session id. A board notice posted to the short id lands in a directory no extension
 * watches, so the ack never arrives. The heartbeat is the authority; a miss stays a miss.
 */
export const BOARD_HEARTBEAT_TTL_MS = 60_000

const resolveBoardSession = async (input: {
  readonly session: string
  readonly home?: string | undefined
  readonly now?: number | undefined
}): Promise<string> => {
  const directory = join(input.home ?? factoryHome(), "extensions")
  const names = await readdir(directory).catch(() => [] as string[])
  const now = input.now ?? Date.now()
  let exact: string | undefined
  const prefixes = new Set<string>()
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const file = join(directory, name)
    const text = await readFile(file, "utf8").catch(() => undefined)
    if (text === undefined) continue
    // A dead heartbeat must not capture a notice: the sender would write where no extension
    // watches, wait the full ack window, and fall back to intercom every time. The heartbeat
    // itself carries its time; mtime is the fallback for an older heartbeat shape.
    const age = await stat(file)
      .then((info) => info.mtimeMs)
      .catch(() => 0)
    try {
      const beat = JSON.parse(text) as { readonly session?: unknown; readonly at?: unknown }
      if (typeof beat.session !== "string") continue
      const beatAt = typeof beat.at === "string" ? Date.parse(beat.at) : age
      const observed = Number.isFinite(beatAt) && beatAt > 0 ? beatAt : age
      if (now - observed > BOARD_HEARTBEAT_TTL_MS) continue
      if (beat.session === input.session) exact = beat.session
      else if (beat.session.startsWith(input.session + "-")) prefixes.add(beat.session)
    } catch {
      continue
    }
  }
  if (exact !== undefined) return exact
  // Guessing between two full ids that share the short prefix sends the notice where nobody
  // watches and turns a real delivery into a timeout + intercom fallback. One match or none.
  if (prefixes.size === 1) return [...prefixes][0]!
  return input.session
}

export const boardNoticeFile = (input: {
  readonly id: string
  readonly session: string
  readonly home?: string | undefined
}): string => join(boardNoticeDir(input), input.id + ".json")

export const boardAckFile = (input: {
  readonly id: string
  readonly session: string
  readonly home?: string | undefined
}): string => join(boardNoticeDir(input), input.id + ".ack")

/** Temp + rename: a notice is either absent or complete, never half a JSON document. */
const writeNoticeFile = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + ".tmp-" + process.pid
  await writeFile(temporary, text)
  await rename(temporary, path)
}

/** Post one notice for the board client to wake on. */
export const postBoardNotice = async (
  notice: BoardNotice,
  home?: string | undefined,
): Promise<void> => {
  const session = await resolveBoardSession({ session: notice.session, home })
  return writeNoticeFile(
    boardNoticeFile({ id: notice.id, session, home }),
    JSON.stringify({ ...notice, session }) + "\n",
  )
}

/** The client's acknowledgement: this session woke for this notice. */
export const acknowledgeBoardNotice = async (input: {
  readonly id: string
  readonly session: string
  readonly home?: string | undefined
}): Promise<void> => {
  const path = boardAckFile(input)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, new Date().toISOString() + "\n")
}

const boardNoticeAcked = async (input: {
  readonly id: string
  readonly session: string
  readonly home?: string | undefined
}): Promise<boolean> =>
  (await readFile(boardAckFile(input), "utf8").catch(() => undefined)) !== undefined

/** The default wait: long enough for a live watcher, short enough not to hold a pass. */
export const BOARD_ACK_TIMEOUT_MS = 5_000

const boardAckTimeoutMs = (): number => {
  const raw = process.env.FACTORY_BOARD_ACK_TIMEOUT_MS?.trim()
  // An unset variable is not zero: Number("") === 0, and a zero window would fall back every
  // time while looking like a configured choice. Empty means the default.
  if (raw === undefined || raw === "") return BOARD_ACK_TIMEOUT_MS
  const configured = Number(raw)
  return Number.isFinite(configured) && configured >= 0 ? configured : BOARD_ACK_TIMEOUT_MS
}

/** Wait for the acknowledgement, bounded by the deadline rather than by a retry count. */
export const waitForBoardAck = async (input: {
  readonly id: string
  readonly session: string
  readonly home?: string | undefined
  readonly timeoutMs?: number | undefined
}): Promise<boolean> => {
  const session = await resolveBoardSession({ session: input.session, home: input.home })
  const resolved = { id: input.id, session, home: input.home }
  const deadline = Date.now() + (input.timeoutMs ?? boardAckTimeoutMs())
  while (Date.now() < deadline) {
    if (await boardNoticeAcked(resolved)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return boardNoticeAcked(resolved)
}

/** The board edge notifyPass posts through, fakeable in a test without a watcher. */
export interface BoardDelivery {
  readonly post: (notice: BoardNotice) => Promise<void>
  readonly waitForAck: (notice: BoardNotice) => Promise<boolean>
}

/** The file-backed board client the factory extension watches and acknowledges. */
export const fileBoardDelivery = (input?: {
  readonly home?: string | undefined
  readonly timeoutMs?: number | undefined
}): BoardDelivery => ({
  post: async (notice) => postBoardNotice(notice, input?.home),
  waitForAck: async (notice) =>
    waitForBoardAck({
      id: notice.id,
      session: notice.session,
      home: input?.home,
      timeoutMs: input?.timeoutMs,
    }),
})

/**
 * Send one message with wake, and never throw.
 *
 * Synchronous and bounded on purpose: the receipt has to say whether the chief was told, and a
 * detached send would leave that field guessing. A failed send is delivery detail.
 */
export const sendSession = (input: {
  readonly session: string
  readonly text: string
}): { readonly sent: boolean; readonly detail?: string } => {
  // SAFETY: a missing or unreachable CLI is delivery detail, not a pass failure.
  try {
    const result = spawnSync(
      process.execPath,
      [intercomCli(), "send", "--to", input.session, "--text", input.text],
      { encoding: "utf8", timeout: SEND_TIMEOUT_MS },
    )
    if (result.error !== undefined) return { sent: false, detail: String(result.error) }
    if (result.status !== 0)
      return {
        sent: false,
        detail: (result.stderr || "intercom exited " + String(result.status)).trim().slice(0, 300),
      }
    return { sent: true }
  } catch (cause) {
    return { sent: false, detail: String(cause) }
  }
}

/** The file the board extension writes while it is alive and watching. */
export const boardHeartbeatFile = (input: {
  readonly session: string
  readonly home?: string | undefined
}): string =>
  join(input.home ?? factoryHome(), "extensions", encodeURIComponent(input.session) + ".json")

/** A heartbeat older than this is a dead client, and intercom is the fallback. */
/** The truth fields a heartbeat carries, in the shape the chief already reads. */
export interface AttentionFields {
  readonly id: string
  readonly phase: string
  readonly runningPass: number | null
  readonly pendingEvents: number
  readonly nextEvent: string | null
  readonly desk: string | null
  readonly held: string | null
  readonly checkpoint: string | null
  readonly commit: string | null
  readonly lastPass: number | null
  /** The branch head as the remote reports it now; undefined when the read failed. */
  readonly remote?: string | null | undefined
  /** Known reds: failing readiness checks plus pending check-failed events. */
  readonly reds?: number | undefined
  /** The instant this observation was taken; two heartbeats can otherwise disagree about running. */
  readonly observedAt?: string | undefined
}

/**
 * One status line for the chief. Unlike a pass notice, this is the pump's heartbeat: it says
 * what the workstream looks like now, including the case where nothing moved.
 */
export const attentionText = (input: AttentionFields): string =>
  [
    "factory " + input.id + " attention",
    ...(input.observedAt === undefined ? [] : ["observed " + input.observedAt]),
    "phase " + input.phase,
    "running " + (input.runningPass === null ? "none" : "pass #" + input.runningPass),
    "pending " + input.pendingEvents,
    "next " + (input.nextEvent ?? "none"),
    "desk " + (input.desk ?? "none"),
    "held " + (input.held ?? "none"),
    // `commit` is what the RECORD last saw at a ship, not what origin holds now. Named as an
    // observation, with the remote read beside it: an operator who read "commit 450002f6" as the
    // head concluded the work was five commits behind where it was.
    "checkpoint " + (input.checkpoint === null ? "none" : input.checkpoint.slice(0, 8)),
    "lastPassSha " + (input.commit === null ? "none" : input.commit.slice(0, 8)),
    "remote " +
      (input.remote === undefined
        ? "unknown"
        : input.remote === null
          ? "none"
          : input.remote.slice(0, 8)),
    "last " + (input.lastPass === null ? "none" : "pass #" + input.lastPass),
    "reds " + (input.reds ?? 0),
    "next: factory status --json",
  ].join(" · ")

/**
 * Tell the workstream's session how its pass ended.
 *
 * The desk id is the newest open item for this workstream, from the desk store: a gate that
 * waits for an answer is the thing the chief acts on, so it travels with the notice rather than
 * being fetched by a reader who was woken to fetch it.
 *
 * @param input - the finished pass, the instant the notice is attempted, and the factory home.
 * @returns the notice for the receipt, or undefined when there is no target or no ask for it.
 */
export const notifyPass = async (input: {
  readonly outcome: FinishedPass
  readonly at: string
  readonly home?: string | undefined
  /** A test's board edge; the file-backed one is the default. */
  readonly board?: BoardDelivery | undefined
}): Promise<Notice | undefined> => {
  const receipt = input.outcome.receipt
  const outcome = outcomeOf(input.outcome)
  if (receipt === undefined || outcome === undefined) return undefined
  // A receipt that already carries a notice was reported once. Re-entering notifyPass must not
  // post the same pass again; the frozen receipt is the first delivery's memory.
  const reported = (receipt as { readonly notify?: Notice }).notify
  if (reported !== undefined) return reported
  const record = await readWorkstream({ id: receipt.workstream, home: input.home })
  const notify = record?.notify
  if (notify === undefined) return undefined
  if (!(notify.outcomes ?? defaultNotifyOutcomes).includes(outcome)) return undefined
  const desk = newestDesk(
    (await listDesk({ home: input.home })).filter((item) => item.workstream === receipt.workstream),
  )
  const text = noticeText({
    workstream: receipt.workstream,
    pass: receipt.pass,
    outcome,
    phase: receipt.phase,
    checkpoint: receipt.checkpoint ?? null,
    commit: receipt.commit ?? null,
    desk: desk === null ? null : desk.id,
    reason: input.outcome.reason ?? null,
  })
  if ((notify.transport ?? "intercom") === "board") {
    // The board carries the notice and the session acknowledges it. A heartbeat is not an ack:
    // a receipt may only say sent:true for the channel that actually woke the session.
    const board = input.board ?? fileBoardDelivery({ home: input.home })
    const notice: BoardNotice = {
      id: randomUUID(),
      session: notify.session,
      text,
      at: input.at,
    }
    const posted = await board.post(notice).then(
      () => true,
      () => false,
    )
    const acknowledged = posted && (await board.waitForAck(notice).catch(() => false))
    if (acknowledged) return { session: notify.session, outcome, sent: true, at: input.at }
    const fallback = sendSession({ session: notify.session, text })
    // The fallback IS the delivery. Ack the board copy once intercom accepted it, so a reloaded
    // extension cannot replay a notice the session already received.
    if (fallback.sent)
      await acknowledgeBoardNotice({ id: notice.id, session: notice.session, home: input.home })
    return {
      session: notify.session,
      outcome,
      sent: fallback.sent,
      detail:
        "board-wake-unconfirmed; sent intercom" +
        (fallback.detail === undefined ? "" : " (" + fallback.detail + ")"),
      at: input.at,
    }
  }
  const answer = sendSession({ session: notify.session, text })
  return {
    session: notify.session,
    outcome,
    sent: answer.sent,
    ...(answer.detail === undefined ? {} : { detail: answer.detail }),
    at: input.at,
  }
}
