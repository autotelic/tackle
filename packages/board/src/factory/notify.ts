import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { heartbeatReport, type HeartbeatReport } from "./chief.ts"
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
}

/** The board client's heartbeat, classified so a dead client is named rather than assumed. */
const boardClientHeartbeat = async (input: {
  readonly session: string
  readonly home?: string | undefined
}): Promise<HeartbeatReport> => {
  const text = await readFile(boardHeartbeatFile(input), "utf8").catch(() => undefined)
  if (text === undefined) return heartbeatReport({ heartbeat: undefined, now: Date.now() })
  // SAFETY: a malformed heartbeat is a dead client, not a reason to lose the notice; the
  // report says which kind of dead rather than collapsing it into a silent boolean.
  try {
    return heartbeatReport({ heartbeat: JSON.parse(text), now: Date.now() })
  } catch {
    return heartbeatReport({ heartbeat: undefined, now: Date.now() })
  }
}

/**
 * One status line for the chief. Unlike a pass notice, this is the pump's heartbeat: it says
 * what the workstream looks like now, including the case where nothing moved.
 */
export const attentionText = (input: AttentionFields): string =>
  [
    "factory " + input.id + " attention",
    "phase " + input.phase,
    "running " + (input.runningPass === null ? "none" : "pass #" + input.runningPass),
    "pending " + input.pendingEvents,
    "next " + (input.nextEvent ?? "none"),
    "desk " + (input.desk ?? "none"),
    "held " + (input.held ?? "none"),
    "checkpoint " + (input.checkpoint === null ? "none" : input.checkpoint.slice(0, 8)),
    "commit " + (input.commit === null ? "none" : input.commit.slice(0, 8)),
    "last " + (input.lastPass === null ? "none" : "pass #" + input.lastPass),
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
}): Promise<Notice | undefined> => {
  const receipt = input.outcome.receipt
  const outcome = outcomeOf(input.outcome)
  if (receipt === undefined || outcome === undefined) return undefined
  const record = await readWorkstream({ id: receipt.workstream, home: input.home })
  const notify = record?.notify
  if (notify === undefined) return undefined
  // A board heartbeat is not a delivery acknowledgement. Until the board extension can prove
  // that a peer woke from a pass notice, suppressing intercom creates a receipt that says
  // sent:true for a channel nobody received. The report names whether the heartbeat was stale
  // or stopped, so the receipt carries the fact rather than a bare boolean.
  const boardReport =
    (notify.transport ?? "intercom") === "board"
      ? await boardClientHeartbeat({ session: notify.session, home: input.home })
      : undefined
  const boardWakeUnconfirmed = boardReport !== undefined && boardReport.state !== "alive"
  if (!(notify.outcomes ?? defaultNotifyOutcomes).includes(outcome)) return undefined
  const desk = newestDesk(
    (await listDesk({ home: input.home })).filter((item) => item.workstream === receipt.workstream),
  )
  const answer = sendSession({
    session: notify.session,
    text: noticeText({
      workstream: receipt.workstream,
      pass: receipt.pass,
      outcome,
      phase: receipt.phase,
      checkpoint: receipt.checkpoint ?? null,
      commit: receipt.commit ?? null,
      desk: desk === null ? null : desk.id,
      reason: input.outcome.reason ?? null,
    }),
  })
  return {
    session: notify.session,
    outcome,
    sent: answer.sent,
    ...(boardWakeUnconfirmed
      ? {
          detail:
            "board-wake-unconfirmed (" +
            String(boardReport?.state) +
            ": " +
            String(boardReport?.reason) +
            "); sent intercom",
        }
      : answer.detail === undefined
        ? {}
        : { detail: answer.detail }),
    at: input.at,
  }
}
