import { spawnSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { alive } from "@autotelic/room/run"
import { selectShipPaths, subjectFor } from "./commit.ts"
import { passesUsed, runningPass } from "./kernel.ts"
import { readWorkstream, workstreamDir, writeWorkstream } from "./store.ts"

/**
 * Ship a dirty worktree even when no pass can end normally.
 *
 * A pass that spends the room's V8 bucket before it exits leaves the work on disk and nothing in
 * the receipt. The daemon sweeps that tree while no pass owns it, so the branch, not the receipt,
 * is the durable record of what happened. Build-phase commits skip hooks; landing still runs its
 * gates. The pending events stay pending: a sweep ships evidence, it does not claim a ticket.
 */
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
  if (record === undefined || record.phase === "done" || record.phase === "reconcile") {
    return { ok: true }
  }
  const running = await runningPass({ id: input.id, home: input.home })
  if (running !== undefined) return { ok: true }
  const lock = join(workstreamDir(input.home), input.id + ".pass.lock")
  const lockPid = Number(await readFile(lock, "utf8").catch(() => ""))
  if (lockPid > 0 && alive(lockPid)) return { ok: true }
  const status = git(record.path, ["status", "--porcelain"])
  if (status.status !== 0)
    return { ok: false, reason: "SweepStatusFailed: " + (status.stderr ?? "").trim() }
  if ((status.stdout ?? "").trim() === "") return { ok: true }
  const selection = await selectShipPaths({
    id: input.id,
    status: status.stdout ?? "",
    repository: record.path,
    home: input.home,
  })
  const scratchFile = join(workstreamDir(input.home), input.id + ".scratch.json")
  const previousScratch = await readFile(scratchFile, "utf8").catch(() => undefined)
  const currentScratch = JSON.stringify([...selection.scratch].sort())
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
  const used = await passesUsed({ id: input.id, home: input.home })
  const subject = await subjectFor({
    id: input.id,
    changed: selection.paths,
    pass: used + 1,
    home: input.home,
  })
  const added = git(record.path, ["add", "-A", "--ignore-errors", "--", ...selection.paths])
  if (added.status !== 0)
    return { ok: false, reason: "SweepAddFailed: " + (added.stderr ?? "").trim() }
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
  await writeWorkstream({
    record: { ...record, head: commit, updatedAt: input.at },
    home: input.home,
  })
  return { ok: true, commit }
}
