/* oxlint-disable plumb/prefer-property-tests -- retire is one command-boundary fixture. */
import { expect, test } from "vitest"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { testClock } from "./clock.ts"

const clock = testClock()

import { appendEvent } from "../src/factory/events.ts"

const cli = fileURLToPath(new URL("../src/factory/cli.ts", import.meta.url))

const record = {
  version: 1,
  id: "permissions-1862",
  project: "P-AUT-128",
  label: "permissions-overhaul",
  repo: "Shakti-Reforestation/forestbuilder",
  path: "/tmp/perms",
  branch: "feature/permissions-overhaul",
  head: "0".repeat(40),
  delivery: "pr",
  pr: 1862,
  base: "develop",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
  diverged: false,
  phase: "build",
  deps: [],
  lease: { holder: "test", generation: 1 },
  cursors: { github: "", linear: "" },
  budgets: { passesPerPhase: 5, wallMinutesPerPass: 30, tokensPerDay: 0, roundsOfChanges: 2 },
  autonomy: [],
  desk: [],
  checkpoint: {
    sha: "0".repeat(40),
    ref: "refs/bench/x",
    at: clock.iso(),
    pushed: false,
  },
  createdAt: clock.iso(),
  updatedAt: clock.iso(),
}

test("fleet --json reads the slots, the queue and the meters without scheduling", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-fleet-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const env: NodeJS.ProcessEnv = { ...process.env, FACTORY_HOME: home }
    // No usage endpoint in a test: the view must render "unknown", not reach the network.
    delete env.FACTORY_USAGE_URL
    const out = execFileSync(
      process.execPath,
      ["--conditions=development", cli, "fleet", "--json"],
      {
        encoding: "utf8",
        env,
      },
    )
    const view = JSON.parse(out) as Record<string, unknown>
    // The shape is stable even on an empty home: empty lists, a slot ceiling, no 429s.
    expect(view.active).toEqual([])
    expect(view.queued).toEqual([])
    expect(view.lastRateLimit).toEqual({})
    expect((view.slots as { limit: number }).limit).toBeGreaterThan(0)
    expect(view.meters).toBeTruthy()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("adopt-commits queues a provenance-bearing task event", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-adopt-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    writeFileSync(
      join(home, "workstreams", record.id + ".json"),
      JSON.stringify(record, null, 2) + "\n",
    )
    execFileSync(
      process.execPath,
      [
        "--conditions=development",
        cli,
        "adopt-commits",
        "--id",
        record.id,
        "--from",
        "refs/pull/1693/head",
        "--commits",
        "4bb912a,42d9240",
        "--policy",
        "keep-parent",
        "--expected-head",
        record.head,
      ],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    const lines = readFileSync(join(home, "workstreams", record.id + ".events.jsonl"), "utf8")
      .trim()
      .split("\n")
    const event = JSON.parse(lines[0]!)
    expect(event.kind).toBe("adopt-commits")
    expect(event.payload).toEqual({
      source: "refs/pull/1693/head",
      commits: ["4bb912a", "42d9240"],
      policy: "keep-parent",
      expectedHead: record.head,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the phase gate accepts the gate card's resume answer", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-gate-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify({ ...record, phase: "blocked" }, null, 2) + "\n")
    const answer = join(root, "answer.json")
    writeFileSync(answer, JSON.stringify({ choice: "resume" }))

    const output = execFileSync(
      process.execPath,
      [
        "--conditions=development",
        cli,
        "phase",
        "--id",
        record.id,
        "--set",
        "build",
        "--answer",
        answer,
      ],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    expect(output).toContain("phase build")
    expect(JSON.parse(readFileSync(file, "utf8")).phase).toBe("build")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a phase card raised with custom choices advances on its own acceptance word", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-gate-card-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify({ ...record, phase: "reconcile" }, null, 2) + "\n")
    const item = "desk-" + record.id + "-go"
    const run = (...args: ReadonlyArray<string>): string =>
      execFileSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })

    run(
      "desk",
      "raise",
      "--workstream",
      record.id,
      "--id",
      item,
      "--title",
      "Advance?",
      "--choices",
      "go,hold",
    )
    run("desk", "answer", "--item", item, "--choice", "go")
    // The phase command reads the stored answer by item id: no hand-written answer file.
    const output = run("phase", "--id", record.id, "--set", "build", "--answer", item)
    expect(output).toContain("phase build")
    expect(JSON.parse(readFileSync(file, "utf8")).phase).toBe("build")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** Run `factory queue` against a scratch home and return its stdout. */
const runQueue = (home: string, args: ReadonlyArray<string>): string =>
  execFileSync(
    process.execPath,
    ["--conditions=development", cli, "queue", "--id", record.id, ...args],
    { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
  )

const queuedIds = (home: string): ReadonlyArray<string> =>
  readFileSync(join(home, "workstreams", record.id + ".events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { readonly id: string })
    .map((event) => event.id)

test("queue takes a bulleted brief as one event and re-runs clean", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-queue-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    // A brief usually starts with "- "; effect/cli reads a leading dash as an option
    // unless the value is attached with `=`. Its bullets are the brief's prose, not eight
    // jobs: one ticket queued as eight events was eight passes of wall clock.
    const brief = "--text=- halve the slow query\n- fix the retry backoff\n"
    expect(runQueue(home, [brief])).toContain("queued 1 of 1 item(s)")
    expect(runQueue(home, [brief])).toContain("already queued")
    expect(queuedIds(home)).toEqual(["chat:halve-the-slow-query-fix-the-retry-backoff"])
    const events = readFileSync(join(home, "workstreams", record.id + ".events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(events[0].kind).toBe("task")
    expect(events[0].provenance.source).toBe("chat")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("--split is the explicit way back to one event per bullet", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-split-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const output = runQueue(home, [
      "--split",
      "--text=- halve the slow query\n- fix the retry backoff\n",
    ])
    expect(output).toContain("queued 2 of 2 item(s)")
    expect(queuedIds(home)).toEqual(["chat:halve-the-slow-query", "chat:fix-the-retry-backoff"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("ignore records why a kind is suppressed, and --off clears it", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-ignore-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
    const run = (args: ReadonlyArray<string>) =>
      execFileSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })
    expect(
      run([
        "ignore",
        "--id",
        record.id,
        "--kind",
        "linear:issue:*",
        "--reason",
        "a third of the queue was ours",
        "--by",
        "permissions-1862",
      ]),
    ).toContain("suppresses linear:issue:*")
    const set = JSON.parse(readFileSync(file, "utf8"))
    expect(set.ignore).toMatchObject({
      kind: "linear:issue:*",
      reason: "a third of the queue was ours",
      by: "permissions-1862",
    })
    expect(typeof set.ignore.at).toBe("string")
    expect(run(["ignore", "--id", record.id, "--off"])).toContain("ignore cleared")
    expect(JSON.parse(readFileSync(file, "utf8")).ignore).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an ignored kind is not runnable, and says so instead of running", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-ignore-run-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
    const cliAt = (args: ReadonlyArray<string>) =>
      spawnSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })
    cliAt([
      "event",
      "--id",
      record.id,
      "--kind",
      "task",
      "--source",
      "linear",
      "--ref",
      "AUT-900",
      "--title",
      "a linear echo",
    ])
    cliAt(["ignore", "--id", record.id, "--kind", "linear:issue:*"])
    // The queued event is a task with a linear provenance, not a linear:issue id — so the
    // ignore does not match it and the run proceeds. The matching case is asserted below.
    const ignored = cliAt([
      "ignore",
      "--id",
      record.id,
      "--kind",
      "task-*",
      "--reason",
      "testing the dispatch filter",
    ])
    expect(ignored.status).toBe(0)
    const run = cliAt(["run", "--id", record.id, "--worker", "/bin/true"])
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain("Ignored:")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a brief naming two tickets is refused before it becomes two passes", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-brief-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const result = spawnSync(
      process.execPath,
      [
        "--conditions=development",
        cli,
        "queue",
        "--id",
        record.id,
        "--text",
        "Close AUT-524 and decide AUT-531 in the same sweep: both ceilings.",
      ],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      "A brief names one ticket. This one names AUT-524, AUT-531; split it before queueing.",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("retiring a Linear event advances that cursor, so the poll cannot re-emit it", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-retire-event-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
    const at = "2026-11-29T06:00:00.000Z"
    await appendEvent({
      id: record.id,
      home,
      event: {
        id: "linear:issue:uuid-a",
        kind: "issue",
        at,
        payload: { identifier: "AUT-545", title: "AUT-545 export the ceiling" },
        status: "pending",
      },
    })
    const output = execFileSync(
      process.execPath,
      [
        "--conditions=development",
        cli,
        "event",
        "retire",
        "--id",
        record.id,
        "--event",
        "linear:issue:uuid-a",
        "--reason",
        "echo of our own write",
      ],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    expect(output).toContain("linear cursor at " + at)
    const after = JSON.parse(readFileSync(file, "utf8"))
    expect(after.cursors.linear).toBe(at)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("retire turns a workstream off without deleting its record", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-retire-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")

    const output = execFileSync(
      process.execPath,
      ["--conditions=development", cli, "retire", "--id", record.id],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    expect(output).toContain("retired")
    const after = JSON.parse(readFileSync(file, "utf8"))
    expect(after.phase).toBe("done")
    expect(after.id).toBe(record.id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("attention sends one factory-side status with --once", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-attention-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(
      file,
      JSON.stringify(
        { ...record, notify: { session: "chief", outcomes: ["done", "blocked"] } },
        null,
        2,
      ) + "\n",
    )
    const log = join(root, "intercom.log")
    const intercom = join(root, "intercom.mjs")
    writeFileSync(
      intercom,
      [
        'import { appendFileSync } from "node:fs"',
        "appendFileSync(" + JSON.stringify(log) + ', process.argv.slice(2).join(" ") + "\\n")',
      ].join("\n"),
    )
    const output = execFileSync(
      process.execPath,
      ["--conditions=development", cli, "attention", "--id", record.id, "--once"],
      {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home, PI_INTERCOM_CLI: intercom },
      },
    )
    expect(output).toContain("attention sent")
    expect(readFileSync(log, "utf8")).toContain("send --to chief")
    expect(readFileSync(log, "utf8")).toContain("factory permissions-1862 attention")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("notify installs and clears the return edge on an adopted workstream", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-notify-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
    const run = (...args: ReadonlyArray<string>): string =>
      execFileSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })

    const installed = run(
      "notify",
      "--id",
      record.id,
      "--session",
      "chief",
      "--outcomes",
      "blocked,gate",
    )
    expect(installed).toContain("notify chief blocked,gate")
    expect(JSON.parse(readFileSync(file, "utf8")).notify).toEqual({
      session: "chief",
      outcomes: ["blocked", "gate"],
    })

    const cleared = run("notify", "--id", record.id, "--clear")
    expect(cleared).toContain("notify cleared")
    expect(JSON.parse(readFileSync(file, "utf8")).notify).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * The truth a chief-of-staff loop needs, on the surface it already reads.
 *
 * The record alone says `blocked`; that is not enough to tell a parked workstream from one
 * with a live pass, a queued event, and an unanswered question.
 */
test("status serves a running pass, the queue, and the open question beside the record", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-status-"))
  try {
    const home = join(root, "home")
    const workstreams = join(home, "workstreams")
    const receipts = join(workstreams, record.id + ".receipts")
    const startedAt = new Date(Date.now() - 60_000).toISOString()
    mkdirSync(receipts, { recursive: true })
    mkdirSync(join(home, "desk"), { recursive: true })
    writeFileSync(
      join(workstreams, record.id + ".json"),
      JSON.stringify({ ...record, phase: "blocked" }, null, 2) + "\n",
    )
    writeFileSync(
      join(receipts, "0001.json"),
      JSON.stringify({
        workstream: record.id,
        pass: 1,
        at: startedAt,
        status: "running",
        phase: "blocked",
        events: ["task-1"],
        // The test process is alive, so the child's liveness check answers yes.
        pid: process.pid,
      }) + "\n",
    )
    writeFileSync(
      join(workstreams, record.id + ".events.jsonl"),
      JSON.stringify({
        id: "task-1",
        kind: "task",
        at: clock.iso(3540000),
        payload: { task: "one small ticket" },
        status: "pending",
      }) + "\n",
    )
    writeFileSync(
      join(home, "desk", "desk-" + record.id + "-ready-1.json"),
      JSON.stringify({
        id: "desk-" + record.id + "-ready-1",
        workstream: record.id,
        kind: "decision",
        title: "Ready for review PR 1862",
        body: "",
        choices: ["done", "continue"],
        route: "live",
        at: clock.iso(3660000),
      }) + "\n",
    )
    const run = (...args: ReadonlyArray<string>): string =>
      execFileSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })

    const served = JSON.parse(run("status", "--json"))
    // The array is the contract: one record per workstream, with truth as added fields.
    expect(Array.isArray(served)).toBe(true)
    const truth = served[0]
    expect(truth.id).toBe(record.id)
    expect(truth.running).toEqual({
      pass: 1,
      pid: process.pid,
      startedAt,
    })
    expect(truth.pendingEvents).toBe(1)
    expect(truth.nextEvent).toEqual({
      id: "task-1",
      kind: "task",
      at: clock.iso(3540000),
    })
    expect(truth.openDesk).toEqual({
      id: "desk-" + record.id + "-ready-1",
      title: "Ready for review PR 1862",
      choices: ["done", "continue"],
    })
    expect(truth.held).toEqual({
      reason: "awaiting-answer",
      deskId: "desk-" + record.id + "-ready-1",
    })
    expect(truth.lastReceipt).toEqual({
      pass: 1,
      status: "running",
      at: startedAt,
      checkpoint: null,
      commit: null,
      filesTouched: [],
      testsShipped: [],
    })

    // Text has no fact the JSON lacks: a blocked record cannot read as idle here.
    const text = run("status")
    expect(text).toContain("running pass 1 pid " + process.pid)
    expect(text).toContain("pending 1")
    expect(text).toContain("next task task-1")
    expect(text).toContain("held: awaiting-answer")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a receipt left saying running with no process reads as interrupted", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-interrupted-"))
  try {
    const home = join(root, "home")
    const workstreams = join(home, "workstreams")
    const receipts = join(workstreams, record.id + ".receipts")
    const startedAt = new Date(Date.now() - 60_000).toISOString()
    mkdirSync(receipts, { recursive: true })
    writeFileSync(join(workstreams, record.id + ".json"), JSON.stringify(record, null, 2) + "\n")
    // No pid: the writer is not askable, so nothing confirms the pass is live.
    writeFileSync(
      join(receipts, "0001.json"),
      JSON.stringify({
        workstream: record.id,
        pass: 1,
        at: startedAt,
        status: "running",
        phase: "build",
        events: [],
      }) + "\n",
    )
    const text = execFileSync(process.execPath, ["--conditions=development", cli, "status"], {
      encoding: "utf8",
      env: { ...process.env, FACTORY_HOME: home },
    })
    expect(text).toContain("pass 1 interrupted")
    expect(text).not.toContain("running pass")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("desk list marks the workstream a question actually holds", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-desk-held-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    mkdirSync(join(home, "desk"), { recursive: true })
    const file = join(home, "workstreams", record.id + ".json")
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
    writeFileSync(
      join(home, "desk", "desk-" + record.id + "-ask.json"),
      JSON.stringify({
        id: "desk-" + record.id + "-ask",
        workstream: record.id,
        kind: "decision",
        title: "Merge or keep going?",
        body: "",
        choices: ["done", "continue"],
        route: "live",
        at: clock.iso(3660000),
      }) + "\n",
    )
    const run = (...args: ReadonlyArray<string>): string =>
      execFileSync(process.execPath, ["--conditions=development", cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_HOME: home },
      })

    // A build-phase workstream with a queued question is not held: it can still take events.
    expect(run("desk", "list")).not.toContain("held")
    expect(JSON.parse(run("desk", "list", "--json"))[0].held).toBe(false)

    writeFileSync(file, JSON.stringify({ ...record, phase: "blocked" }, null, 2) + "\n")
    expect(run("desk", "list")).toContain("Merge or keep going?  held")
    expect(JSON.parse(run("desk", "list", "--json"))[0].held).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("status --wait refuses a JSON reader instead of printing two documents", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-wait-json-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    writeFileSync(join(home, "workstreams", record.id + ".json"), JSON.stringify(record))
    const result = spawnSync(
      process.execPath,
      ["--conditions=development", cli, "status", "--wait", "60", "--json"],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("--wait")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("status --wait is bounded: it prints the truth, waits once, and says nothing changed", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-wait-bounded-"))
  try {
    const home = join(root, "home")
    mkdirSync(join(home, "workstreams"), { recursive: true })
    writeFileSync(join(home, "workstreams", record.id + ".json"), JSON.stringify(record))
    const text = execFileSync(
      process.execPath,
      ["--conditions=development", cli, "status", "--wait", "1"],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    // The record itself is still printed before the wait, so the chief sees the state it left.
    expect(text).toContain(record.id)
    expect(text).toContain("attention unchanged after 1s")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
