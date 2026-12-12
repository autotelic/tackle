import { spawnSync } from "node:child_process"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { alive } from "@autotelic/room/run"
import { selectShipPaths, stageShipPaths, stagedConflict } from "./commit.ts"
import { passesUsed, priorReceipt, runningPass } from "./kernel.ts"
import { readWorkstream, workstreamDir, writeWorkstream } from "./store.ts"

/**
 * Ship a dirty worktree even when no pass can end normally.
 *
 * A pass that spends the room's V8 bucket before it exits leaves the work on disk and nothing in
 * the receipt. The daemon sweeps that tree while no pass owns it, so the branch, not the receipt,
 * is the durable record of what happened. Build-phase commits skip hooks; landing still runs its
 * gates. The pending events stay pending: a sweep ships evidence, it does not claim a ticket.
 */
/**
 * Whether the sweeper may commit this tree, and why not.
 *
 * A sweep exists to rescue work after a pass crashed, not to ship a human's mid-edit. It used to
 * commit a blocked workstream's tree with the subject '<id> worktree (pass N)' — no receipt, no
 * ticket, and a pass number invented. 'Blocked' now stops it, a strict workstream refuses
 * unexplained paths, and the subject says sweep because a sweep is not a pass.
 */
export const sweepRefusal = (input: {
  readonly phase: string
  readonly strict: boolean
  readonly allowDirty: boolean
  readonly unexplained: ReadonlyArray<string>
  /** The receipt the explanation came from, named in the reason so a false refusal is checkable. */
  readonly prior?: number | undefined
}): string | undefined => {
  if (input.phase === "done" || input.phase === "reconcile") return "no work"
  if (input.phase === "blocked")
    return "blocked: a held workstream's tree is someone's decision, not sweepable evidence"
  if (input.unexplained.length === 0) return undefined
  if (input.strict || !input.allowDirty)
    return (
      "unexplained: " +
      input.unexplained.join(", ") +
      (input.prior === undefined
        ? " (no receipt names them)"
        : " (unexplained relative to receipt " +
          String(input.prior).padStart(4, "0") +
          ", which names none of them)")
    )
  return undefined
}

/** A sweep may not claim a pass it never had: no receipt, no pass number. */
export const sweepSubject = (input: { readonly id: string; readonly named: string }): string =>
  input.named.startsWith(input.id + " worktree (pass ") ? input.id + " sweep" : input.named

/** Where a refused sweep is written, so `status` can show that a guard fired. */
export const sweepFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(workstreamDir(input.home), input.id + ".sweep.json")

export interface SweepRefusalRecord {
  readonly at: string
  readonly reason: string
}

export const readSweepRefusal = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<SweepRefusalRecord | undefined> => {
  const text = await readFile(sweepFile(input), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  // oxlint-disable-next-line plumb-effect/no-try-catch -- a corrupt note is not a refusal
  try {
    const decoded: unknown = JSON.parse(text)
    if (typeof decoded !== "object" || decoded === null) return undefined
    const value = decoded as { readonly at?: unknown; readonly reason?: unknown }
    return typeof value.at === "string" && typeof value.reason === "string"
      ? { at: value.at, reason: value.reason }
      : undefined
  } catch {
    return undefined
  }
}

export interface SweepResult {
  readonly ok: boolean
  readonly commit?: string | undefined
  readonly reason?: string | undefined
}

const git = (path: string, args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", path, ...args], { encoding: "utf8" })

export const sweepDirty = async (input: {
  readonly id: string
  readonly at: string
  readonly home?: string | undefined
}): Promise<SweepResult> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined) return { ok: true }
  // A retired workstream has nothing to sweep and nothing to explain.
  if (record.phase === "done" || record.phase === "reconcile") return { ok: true }
  const running = await runningPass({ id: input.id, home: input.home })
  if (running !== undefined) return { ok: true }
  const lock = join(workstreamDir(input.home), input.id + ".pass.lock")
  const lockPid = Number(await readFile(lock, "utf8").catch(() => ""))
  if (lockPid > 0 && alive(lockPid)) return { ok: true }
  const status = git(record.path, ["status", "--porcelain"])
  if (status.status !== 0)
    return { ok: false, reason: "SweepStatusFailed: " + (status.stderr ?? "").trim() }
  if ((status.stdout ?? "").trim() === "") {
    // A clean tree is the refusal resolved: leaving the note behind would keep telling a reader
    // that a guard fired long after it stopped having anything to guard.
    await rm(sweepFile(input), { force: true })
    return { ok: true }
  }
  // Dirt exists, so a sweep *would* run. If the phase refuses it, record why: a blocked
  // workstream with litter must not be indistinguishable from one that was never swept. The note
  // is written only when there is something to explain, which is what keeps it honest.
  const phaseRefusal = sweepRefusal({
    phase: record.phase,
    strict: record.strictDirty === true,
    allowDirty: process.env["FACTORY_ALLOW_DIRTY"] === "1",
    unexplained: [],
  })
  if (phaseRefusal !== undefined) {
    await writeFile(sweepFile(input), JSON.stringify({ at: input.at, reason: phaseRefusal }) + "\n")
    console.log("factory daemon: " + input.id + " not swept — " + phaseRefusal)
    return { ok: true }
  }
  const usedBefore = await passesUsed({ id: input.id, home: input.home })
  const selection = await selectShipPaths({
    id: input.id,
    status: status.stdout ?? "",
    repository: record.path,
    home: input.home,
  })
  const scratchFile = join(workstreamDir(input.home), input.id + ".scratch.json")
  const previousScratch = await readFile(scratchFile, "utf8").catch(() => undefined)
  const currentScratch = JSON.stringify(
    [...selection.scratch].sort((left, right) => left.localeCompare(right)),
  )
  if (currentScratch !== previousScratch) {
    await writeFile(scratchFile, currentScratch + "\n").catch(() => undefined)
    if (selection.scratch.length > 0)
      console.log(
        "factory daemon: " +
          input.id +
          " left " +
          selection.scratch.length +
          " untracked and unnamed: " +
          selection.scratch.slice(0, 8).join(", ") +
          (selection.scratch.length > 8 ? "…" : ""),
      )
  }
  if (selection.paths.length === 0) return { ok: true }
  // The same explanation the pass guard reads: the previous receipt's shipped files.
  // The newest receipt is numbered `usedBefore`, not `usedBefore + 1`: `passesUsed` counts the
  // files already written. Reading one past the end explained nothing and refused every leftover
  // as unexplained, including the pass's own test file that the receipt names.
  const prior =
    usedBefore > 0
      ? await priorReceipt({ id: input.id, pass: usedBefore, home: input.home })
      : undefined
  const explained = prior?.filesTouched ?? []
  const unexplained = selection.paths.filter((path) => !explained.includes(path))
  const refusal = sweepRefusal({
    phase: record.phase,
    strict: record.strictDirty === true,
    allowDirty: process.env["FACTORY_ALLOW_DIRTY"] === "1",
    unexplained,
    prior: prior?.pass,
  })
  if (refusal !== undefined) {
    // Visible where a reader looks: `status --json` serves this as `sweep`. A guard that fires
    // only in the daemon log is a guard nobody can tell fired.
    await writeFile(sweepFile(input), JSON.stringify({ at: input.at, reason: refusal }) + "\n")
    console.log("factory daemon: " + input.id + " not swept — " + refusal)
    return { ok: true }
  }
  const used = await passesUsed({ id: input.id, home: input.home })
  // A sweep has no consumed event, so any ticket it names is inferred from paths — and the
  // inference can name a ticket that is not the one this dirt belongs to (a mixed sweep was
  // labelled AUT-286). A sweep that names nothing is honest; `<id> sweep` is what it is.
  const subject = sweepSubject({ id: input.id, named: input.id + " sweep" })
  const added = stageShipPaths({ path: record.path, scratch: selection.scratch })
  // A sweeper once committed conflict markers and turned a merge into a red CI nobody could
  // explain. Refuse, and leave the note a human can read in `status`.
  const conflicts = stagedConflict(record.path)
  if (conflicts.length > 0) {
    await writeFile(
      sweepFile(input),
      JSON.stringify({ at: input.at, reason: "conflict markers: " + conflicts.join(", ") }) + "\n",
    )
    return { ok: false, reason: "ConflictMarkers: " + conflicts.join(", ") }
  }
  if (added.status !== 0) return { ok: false, reason: "SweepAddFailed: " + added.stderr }
  const committed = git(record.path, ["commit", "--no-verify", "-m", subject])
  if (committed.status !== 0)
    return { ok: false, reason: "SweepCommitFailed: " + (committed.stderr ?? "").trim() }
  const head = git(record.path, ["rev-parse", "HEAD"])
  const commit = head.status === 0 ? head.stdout.trim() : record.head
  const origin = git(record.path, ["remote", "get-url", "origin"])
  if (origin.status === 0) {
    const pushed = git(record.path, ["push", "origin", "HEAD:" + record.branch])
    if (pushed.status !== 0)
      return { ok: false, commit, reason: "SweepPushFailed: " + (pushed.stderr ?? "").trim() }
  }
  await rm(sweepFile(input), { force: true })
  await writeWorkstream({
    record: { ...record, head: commit, updatedAt: input.at },
    home: input.home,
  })
  return { ok: true, commit }
}
