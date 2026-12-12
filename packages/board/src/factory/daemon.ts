import { Data } from "effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { spawn, spawnSync } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { factoryHome, listWorkstreams, schedulingPriorityOf, workstreamDir } from "./store.ts"
import { consumeEvents, readEvents, type Event } from "./events.ts"
import { latestUsage, ledgerHolds, readLedger } from "./ledger.ts"
import { fleetLimit, fleetUsage } from "./limit.ts"
import {
  choosePass,
  cooldownMs,
  readScheduleState,
  recordPassStart,
  type SchedulerWorkstream,
} from "./scheduler.ts"
import { alive } from "@autotelic/room/run"
import { runningPass } from "./kernel.ts"
import { sweepDirty } from "./sweep.ts"
import { claimedLive, readClaims } from "./events.ts"
import { latestLinearWrites, receiptsDir } from "./kernel.ts"
import { ignoredBy } from "./watch.ts"
import { queueOpenSet, watchOnce } from "./watch.ts"

/** A daemon start that cannot proceed. */
class DaemonError extends Data.TaggedError("DaemonError")<{ readonly detail: string }> {}

/** The one-owner lock for a factory daemon on this machine. */
export const daemonLock = (home: string = factoryHome()): string => join(home, "shop.lock")

/**
 * Every live `factory daemon run` on this machine, found by examining processes.
 *
 * The lock names ONE daemon, and it names it from the moment a start wrote it — so a second
 * daemon started while the lock was stale keeps running while the lock names the dead one. Twice
 * in one morning a hub concluded the fleet was down while two passes ran. The lock is a claim;
 * the process table is the check.
 */
export const daemonPids = (): ReadonlyArray<number> => {
  const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
  if (ps.status !== 0) return []
  const found: Array<number> = []
  for (const line of (ps.stdout ?? "").split("\n")) {
    if (!/\bdaemon run\b/u.test(line)) continue
    if (!/factory/u.test(line)) continue
    const pid = Number(line.trim().split(/\s+/u)[0])
    if (Number.isFinite(pid) && pid !== process.pid) found.push(pid)
  }
  return found
}

/** Start the daemon detached; one per FACTORY_HOME. */
export const startDaemon = async (input: {
  readonly worker: string
  readonly intervalMs: number
  readonly home?: string | undefined
}): Promise<number> => {
  await mkdir(input.home ?? factoryHome(), { recursive: true })
  // The process table, not the lock: a stale lock let a second daemon start and then named the
  // wrong one for hours.
  const [running] = daemonPids()
  if (running !== undefined)
    throw new DaemonError({ detail: "factory daemon already running: " + running })
  const log = openSync(join(input.home ?? factoryHome(), "daemon.log"), "a")
  const child = spawn(
    process.execPath,
    [
      "--conditions=development",
      process.argv[1] ?? "",
      "daemon",
      "run",
      "--worker",
      input.worker,
      "--interval",
      String(input.intervalMs),
    ],
    {
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, FACTORY_HOME: input.home ?? factoryHome() },
    },
  )
  closeSync(log)
  child.unref()
  await writeFile(
    daemonLock(input.home),
    JSON.stringify(
      { pid: child.pid, at: Date.now(), worker: input.worker, limit: fleetLimit() },
      null,
      2,
    ) + "\n",
  )
  return child.pid ?? -1
}

/**
 * Close a receipt whose pass process is gone.
 *
 * A pass that dies between its commit and its terminal write leaves `status: running` forever:
 * the slot is released, the work landed, and the file still says the pass is going. That is the
 * same family as `done` without a commit — a status that outlives its truth — and it is invisible
 * to the no-work cap, which counts receipts. The newest receipt is the only one that can be
 * running, so one read per workstream per tick is enough.
 */
const reconcileReceipt = async (input: {
  readonly id: string
  readonly path: string
  readonly head: string
  readonly home?: string | undefined
}): Promise<void> => {
  const dir = receiptsDir({ id: input.id, home: input.home })
  const names = (await readdir(dir).catch(() => [] as Array<string>))
    .filter((name) => name.endsWith(".json"))
    .sort((left, right) => left.localeCompare(right))
  const last = names.at(-1)
  if (last === undefined) return
  const path = join(dir, last)
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return
  // oxlint-disable-next-line plumb-effect/no-try-catch -- a malformed receipt is not a pass
  try {
    const receipt: unknown = JSON.parse(text)
    if (typeof receipt !== "object" || receipt === null) return
    const value = receipt as {
      readonly status?: unknown
      readonly pid?: unknown
      readonly pass?: unknown
    }
    if (value.status !== "running") return
    if (typeof value.pid === "number" && alive(value.pid)) return
    // A commit that landed before the crash is work, and the receipt names its events. Consume
    // them so the dispatcher cannot hand the same ticket out twice: without this a stuck receipt
    // costs a duplicated pass, not just a wrong line in `status`.
    const names = receipt as {
      readonly events?: unknown
      readonly commit?: unknown
    }
    const events = Array.isArray(names.events)
      ? names.events.filter((event): event is string => typeof event === "string")
      : []
    const head = spawnSync("git", ["-C", input.path, "rev-parse", "HEAD"], { encoding: "utf8" })
    const current = (head.stdout ?? "").trim()
    const landed = typeof names.commit === "string" || (current !== "" && current !== input.head)
    await writeFile(
      path,
      JSON.stringify(
        {
          ...(receipt as object),
          status: "failed",
          exit: -1,
          interrupted: true,
          ...(landed && current !== "" ? { commit: current } : {}),
        },
        null,
        2,
      ) + "\n",
    )
    if (landed && events.length > 0)
      await consumeEvents({ id: input.id, ids: events, home: input.home })
    say(
      "factory daemon: " +
        input.id +
        " closed interrupted receipt pass " +
        (typeof value.pass === "number" ? value.pass : last),
    )
  } catch {
    return
  }
}

/** Poll every workstream until stopped; this is the always-on shop, not a session. */
const say = (line: string): void => console.log(new Date().toISOString() + " " + line)
const sayError = (line: string): void => console.error(new Date().toISOString() + " " + line)
export const runDaemon = async (input: {
  readonly worker: string
  readonly intervalMs: number
  readonly home?: string | undefined
  readonly once?: boolean
}): Promise<void> => {
  // A manually launched `daemon run` (for example under `doppler run`) must publish the same
  // one-owner lock as `daemon start`; otherwise a second start sees no owner and can duplicate
  // the generation. The wrapper parent is allowed because it is the process that holds the
  // outer command, not a second daemon.
  if (input.once !== true) {
    const existing = await readFile(daemonLock(input.home), "utf8").catch(() => undefined)
    if (existing !== undefined) {
      const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(existing)
      const pid =
        Result.isSuccess(decoded) && typeof decoded.success === "object" && decoded.success !== null
          ? Number((decoded.success as { readonly pid?: unknown }).pid)
          : NaN
      if (Number.isFinite(pid) && pid !== process.pid && pid !== process.ppid && alive(pid))
        throw new DaemonError({ detail: "factory daemon already running: " + pid })
    }
    await mkdir(input.home ?? factoryHome(), { recursive: true })
    // The child publishes the same lock shape as `start`, limit included: it overwrote the
    // parent's lock once without it, and a plain reader then saw the default two.
    await writeFile(
      daemonLock(input.home),
      JSON.stringify(
        { pid: process.pid, at: Date.now(), worker: input.worker, limit: fleetLimit() },
        null,
        2,
      ) + "\n",
    )
  }
  const watch = async (record: { readonly id: string }): Promise<void> => {
    for (;;) {
      // SAFETY: the daemon is a process boundary and the loop is its retry: one failed pass is
      // printed and the next poll still runs. The cause is reported, not dropped.
      try {
        const outcome = await watchOnce({
          id: record.id,
          worker: input.worker,
          at: new Date().toISOString(),
          home: input.home,
          // The dispatcher, not this loop, decides which workstream starts a pass.
          startPass: false,
        })
        if (outcome.appended.length > 0)
          say(
            "factory daemon: " +
              record.id +
              " appended " +
              outcome.appended.length +
              ", passes " +
              outcome.passes.length,
          )
      } catch (cause: unknown) {
        sayError("factory daemon: " + record.id + " " + String(cause))
      }
      await new Promise((resolve) => setTimeout(resolve, input.intervalMs))
    }
  }

  const records = await listWorkstreams({ home: input.home })
  if (input.once === true) {
    await Promise.all(
      records.map(async (record) => {
        // SAFETY: same boundary in one-shot mode — a failed pass is printed, and the other
        // workstreams' passes still run to completion.
        try {
          const outcome = await watchOnce({
            id: record.id,
            worker: input.worker,
            at: new Date().toISOString(),
            home: input.home,
          })
          if (outcome.appended.length > 0)
            say(
              "factory daemon: " +
                record.id +
                " appended " +
                outcome.appended.length +
                ", passes " +
                outcome.passes.length,
            )
        } catch (cause: unknown) {
          sayError("factory daemon: " + record.id + " " + String(cause))
        }
      }),
    )
    return
  }

  // The open-set driver runs independently of the per-workstream pass loops. A loop that is
  // inside a pass, asleep, or waiting on a source must not be the only thing that can notice
  // there is open work: that was the empty-queue deadlock (pass 140, pending 0, AUT-412 open).
  const driving = new Set<string>()
  const drive = async (): Promise<void> => {
    for (const record of await listWorkstreams({ home: input.home })) {
      if (driving.has(record.id)) continue
      driving.add(record.id)
      await reconcileReceipt({
        id: record.id,
        path: record.path,
        head: record.head,
        home: input.home,
      }).catch(() => undefined)
      const lock = join(workstreamDir(input.home), record.id + ".pass.lock")
      const lockPid = Number(await readFile(lock, "utf8").catch(() => ""))
      if (lockPid > 0) {
        const running = await runningPass({ id: record.id, home: input.home })
        // The daemon is long-lived and is never a pass. A lock naming its own pid with no
        // running receipt is an interrupted pass — but only after a startup grace period.
        // The receipt is written after the worker/lock setup; clearing during that window
        // allowed two passes on one worktree.
        const lockAge = await stat(lock)
          .then((info) => Date.now() - info.mtimeMs)
          .catch(() => 0)
        const orphaned = lockPid === process.pid && running === undefined && lockAge > 120_000
        if (!alive(lockPid) || orphaned) {
          await rm(lock, { force: true })
          say(
            "factory daemon: " +
              record.id +
              (orphaned
                ? " cleared orphaned pass lock from its own pid "
                : " cleared stale pass lock from pid ") +
              lockPid,
          )
        }
      }
      const at = new Date().toISOString()
      void sweepDirty({ id: record.id, at, home: input.home })
        .then((swept) => {
          if (swept.commit !== undefined)
            say("factory daemon: " + record.id + " swept " + swept.commit)
          else if (!swept.ok)
            sayError("factory daemon: " + record.id + " sweep " + (swept.reason ?? "failed"))
        })
        .then(() => queueOpenSet({ id: record.id, at, home: input.home }))
        .then((result) => {
          if (result.queued.length > 0)
            say("factory daemon: " + record.id + " open-set queued " + result.queued.length)
          // Printed, never stored: the count is read once, by whoever is watching the log.
          if (result.suppressed > 0)
            say(
              "factory daemon: " +
                record.id +
                " suppressed " +
                result.suppressed +
                " linear events (kind=" +
                (result.kind ?? "") +
                ")",
            )
        })
        .catch((cause: unknown) => {
          sayError("factory daemon: " + record.id + " open-set " + String(cause))
        })
        .finally(() => driving.delete(record.id))
    }
  }
  const driveTimer = setInterval(
    () => {
      void drive()
    },
    Math.min(input.intervalMs, 15_000),
  )
  driveTimer.unref()

  // One dispatcher: every workstream's pending events are read and ranked together, so the
  // fleet limit and the per-workstream cooldown apply to the shop rather than to whichever
  // loop happened to poll first. A pass is started through the same `watchOnce` the CLI uses,
  // with the chosen event supplied, so the cursor/head bookkeeping after a pass is shared.
  const dispatching = new Set<string>()
  let scanning = false
  let lastNoPick: string | null = null
  const dispatch = async (): Promise<void> => {
    // A drained shop takes no new work but keeps supervising live passes; the restart then waits
    // for a lull that a saturated fleet never gives on its own.
    const drained = await stat(join(input.home ?? factoryHome(), "drain")).then(
      () => true,
      () => false,
    )
    if (drained) return
    if (scanning) return
    scanning = true
    try {
      const home = input.home
      const records = await listWorkstreams({ home })
      const workstreams: Array<SchedulerWorkstream> = []
      const events = new Map<string, Event>()
      for (const record of records) {
        const log = await readEvents({ id: record.id, home }).catch(() => [] as Array<Event>)
        const claims = await readClaims({ id: record.id, home })
        // The queue filter closed the emit side; this closes dispatch, which is where the 934
        // dispatches happened: an event already in the list never passes the queue again.
        // A read that fails returns [] and therefore dispatches — a lost pass is cheaper than a
        // silently dropped ticket — and a drop prints the two timestamps a reader can check.
        const writes = await latestLinearWrites({ id: record.id, home })
        const dropped: Array<{ identifier: string; at: string; writeAt: string }> = []
        const ourEcho = (event: Event): boolean => {
          if (event.kind !== "issue") return false
          const payload = event.payload as
            | { readonly identifier?: unknown; readonly updatedAt?: unknown }
            | undefined
          const identifier = typeof payload?.identifier === "string" ? payload.identifier : ""
          if (identifier === "") return false
          // The timestamp the event was emitted FOR, not the issue re-read now: a skip about this
          // event stays checkable against its payload and the write list alone.
          const emitted = typeof payload?.updatedAt === "string" ? payload.updatedAt : event.at
          const write = writes.find(
            (entry) => entry.issue === identifier && Date.parse(emitted) <= Date.parse(entry.at),
          )
          if (write === undefined) return false
          dropped.push({ identifier, at: emitted, writeAt: write.at })
          say(
            "factory daemon: " +
              record.id +
              " dropped " +
              identifier +
              ": event at " +
              emitted +
              " <= our write " +
              write.at +
              (write.pass === undefined ? "" : " (pass " + write.pass + ")"),
          )
          return true
        }
        for (const event of log) events.set(record.id + "\u0000" + event.id, event)
        // A log line is lost on restart; the note is not. `status --json` serves it as `dropped`.
        const droppedNote = join(workstreamDir(home), record.id + ".dropped.json")
        if (dropped.length === 0) await rm(droppedNote, { force: true }).catch(() => undefined)
        else
          await writeFile(
            droppedNote,
            JSON.stringify({ at: new Date().toISOString(), dropped }) + "\n",
          )
        workstreams.push({
          id: record.id,
          priority: schedulingPriorityOf(record),
          phase: record.phase,
          // A running pass must not be chosen again: its lock refuses the pass, and choosing it
          // on every tick starves the other workstreams while a fleet slot sits idle.
          running:
            dispatching.has(record.id) ||
            (await runningPass({ id: record.id, home })) !== undefined,
          // A claim is a manual runner's window: skipping it here is what stops the daemon
          // stealing the event a human queued for themselves a second earlier.
          // Oldest first, the same order `status --json` shows. The log is in append order and a
          // re-armed row keeps its position while its `at` moves, so file order pinned one event at
          // the head of the dispatch queue for 934 dispatches while the list showed another as oldest.
          pending: log
            .filter(
              (event) =>
                event.status === "pending" &&
                claimedLive(claims, event.id, Date.now()) === undefined &&
                !ignoredBy(record, event.id) &&
                !ourEcho(event),
            )
            .sort(
              (left, right) =>
                Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id),
            ),
        })
      }
      const state = await readScheduleState({ home })
      const now = Date.now()
      // Dispatch reads the central ledger, not the endpoint: the fleet-wide Go meter is one
      // fact, and fourteen workstreams must not each spend a request to learn it every tick.
      const ledger = await readLedger({ home })
      const usage = latestUsage(ledger)
      const slotsSeen = await fleetUsage({ home: home ?? factoryHome() })
      const choice = choosePass({
        workstreams,
        now,
        lastStarted: state.lastStarted,
        cooldownMs: cooldownMs(),
        slots: slotsSeen,
        holds: ledgerHolds({ ledger, now }),
        ...(usage === null ? {} : { usage }),
      })
      // When the shop has work and nothing was picked, say why — once per distinct reason.
      // Three dormancy reports tonight cost a manual simulation each; this line is the same
      // answer from the log, and it names the predicate instead of the symptom.
      if (choice === null) {
        const waiting = workstreams.filter(
          (workstream) =>
            workstream.pending.length > 0 &&
            workstream.phase !== "done" &&
            workstream.phase !== "blocked",
        )
        if (waiting.length > 0) {
          const cooldown = cooldownMs()
          const why = waiting.map((workstream) => {
            const started = Date.parse(state.lastStarted[workstream.id] ?? "")
            const left = Number.isFinite(started) ? cooldown - (now - started) : 0
            return (
              workstream.id +
              ":" +
              String(workstream.pending.length) +
              "p" +
              (left > 0 ? ",cooldown " + Math.ceil(left / 1000) + "s" : "")
            )
          })
          const line =
            "factory daemon: no pick — slots " +
            String(slotsSeen.held) +
            "/" +
            String(slotsSeen.limit) +
            ", waiting " +
            why.join(" ")
          if (line !== lastNoPick) {
            lastNoPick = line
            say(line)
          }
        }
      }
      // The decision, at the moment it is made: what was chosen, out of what, with the slots the
      // scheduler saw. Without this the only evidence is that no pass started, which is the same
      // from a wrong decision, a skipped stream, and a dead tick.
      if (choice !== null)
        say(
          "factory daemon: pick " +
            choice.workstream +
            " event=" +
            choice.event.id.slice(0, 48) +
            " candidates=" +
            String(
              workstreams.filter(
                (workstream) => workstream.pending.length > 0 && workstream.phase !== "done",
              ).length,
            ) +
            " slots=" +
            String(slotsSeen.held) +
            "/" +
            String(slotsSeen.limit),
        )
      if (choice === null || dispatching.has(choice.workstream)) return
      const event = events.get(choice.workstream + "\u0000" + choice.event.id)
      if (event === undefined) return
      const at = new Date().toISOString()
      dispatching.add(choice.workstream)
      // Do not await the pass: one running pass must not keep the second fleet slot idle.
      void watchOnce({
        id: choice.workstream,
        worker: input.worker,
        at,
        home,
        events: [event],
        poll: false,
      })
        .then(async (outcome) => {
          if (outcome.passes.length > 0) {
            await recordPassStart({ id: choice.workstream, at, home })
            say(
              "factory daemon: dispatched " +
                choice.workstream +
                " " +
                choice.event.id +
                " (" +
                choice.priority +
                ")",
            )
          }
        })
        .catch((cause: unknown) => {
          sayError("factory daemon: dispatch " + String(cause))
        })
        .finally(() => dispatching.delete(choice.workstream))
    } catch (cause: unknown) {
      sayError("factory daemon: dispatch " + String(cause))
    } finally {
      scanning = false
    }
  }
  const dispatchTimer = setInterval(
    () => {
      void dispatch()
    },
    Math.min(input.intervalMs, 15_000),
  )
  dispatchTimer.unref()

  // One loop per workstream: a 30-minute pass in one repo must not stop another
  // repo from polling, appending events, or starting its own pass.
  const started = new Set<string>()
  for (;;) {
    for (const record of await listWorkstreams({ home: input.home })) {
      if (started.has(record.id)) continue
      started.add(record.id)
      void watch(record)
    }
    await new Promise((resolve) => setTimeout(resolve, input.intervalMs))
  }
}

/** Stop the daemon if its pid is alive. */
export const stopDaemon = async (input?: {
  readonly home?: string | undefined
}): Promise<string> => {
  const pids = daemonPids()
  for (const pid of pids) process.kill(pid, "SIGTERM")
  await rm(daemonLock(input?.home), { force: true })
  return pids.length === 0 ? "not running" : "stopped " + pids.join(", ")
}
