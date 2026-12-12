import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { adopt } from "../src/factory/adopt.ts"
import { answerDesk, listDesk, raiseDesk } from "../src/factory/desk.ts"
import { appendEvent, readEvents, type Event } from "../src/factory/events.ts"
import {
  followUpEvent,
  passesUsed,
  producedDecision,
  promptOf,
  readyForHuman,
  reportHolds,
  runPass,
  type Receipt,
} from "../src/factory/kernel.ts"
import { readWorkstream, writeWorkstream } from "../src/factory/store.ts"
import { writeReport } from "../src/factory/report.ts"
import { appendSteer } from "../src/factory/steer.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/* oxlint-disable plumb/prefer-property-tests, plumb/no-known-value-widening -- fixed scratch repo and fixture builder. */

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "factory-kernel-"))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "factory@example.test")
  git(repo, "config", "user.name", "Factory Test")
  writeFileSync(join(repo, "README.md"), "base\n")
  git(repo, "add", "README.md")
  git(repo, "commit", "-q", "-m", "init")
  // Shipping pushes at every pass end. Keep the GitHub URL that adopt derives the repo from,
  // but rewrite it to a local bare origin so the push is real and offline.
  const origin = join(root, "origin.git")
  git(root, "init", "--bare", "-q", origin)
  git(repo, "remote", "add", "origin", "https://github.com/acme/app.git")
  git(repo, "config", "url." + origin + ".pushInsteadOf", "https://github.com/acme/app.git")

  const gh = join(root, "gh")
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      "head=$(git rev-parse HEAD)",
      "branch=$(git rev-parse --abbrev-ref HEAD)",
      "pr=$3",
      'printf \'{"number":%s,"headRefName":"%s","headRefOid":"%s","baseRefName":"main","baseRefOid":"%s","url":"https://github.com/acme/app/pull/%s"}\' "$pr" "$branch" "$head" "$(git rev-parse main)" "$pr"',
      "",
    ].join("\n"),
  )
  chmodSync(gh, 0o755)
  process.env.GH_BIN = gh
  return { root, repo, home: join(root, "home") }
}

const adoptIt = async (f: ReturnType<typeof fixture>) => {
  const result = await adopt({
    path: f.repo,
    project: "P-AUT-128",
    delivery: "pr",
    label: "permissions-overhaul",
    pr: 1862,
    id: "permissions-1862",
    phase: "reconcile",
    at: clock.iso(),
    home: f.home,
  })
  expect(result.ok).toBe(true)
}

/** A build workstream: a task event is work here, unlike the reconcile fixture above. */
const adoptBuild = async (f: ReturnType<typeof fixture>) => {
  const result = await adopt({
    path: f.repo,
    project: "P-AUT-128",
    delivery: "pr",
    label: "permissions-overhaul",
    pr: 1862,
    id: "permissions-1862",
    phase: "build",
    at: clock.iso(),
    home: f.home,
  })
  expect(result.ok).toBe(true)
}

const buildTask = (f: ReturnType<typeof fixture>) =>
  appendEvent({
    id: "permissions-1862",
    home: f.home,
    event: {
      id: "ticket-1",
      kind: "task",
      at: clock.iso(60000),
      payload: { task: "do the thing" },
      status: "pending",
    },
  })

test("a bench pass is told /repo and carries the continuity note", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    const record = (await readWorkstream({ id: "permissions-1862", home: f.home }))!
    const host = promptOf({ record, events: [] })
    expect(host).toContain("Worktree: " + record.path)
    expect(host).toContain("You run on the host")

    // The bench has no mount of the host worktree; a prompt naming it sent a live pass
    // hunting /Users/... inside the sandbox for several turns.
    const bench = promptOf({ record, events: [], bench: true, continuity: "note from last pass" })
    expect(bench).toContain("Worktree: /repo")
    expect(bench).toContain("You run inside the bench")
    expect(bench).toContain("note from last pass")
    expect(bench).not.toContain(record.path)
    expect(bench).not.toContain("Read `$FACTORY_CONTINUITY` first")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("a pass consumes its events, checkpoints the worktree, and survives worker exit", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    await appendEvent({
      id: "permissions-1862",
      home: f.home,
      event: {
        id: "review-1",
        kind: "review",
        at: clock.iso(60000),
        payload: { body: "fix this" },
        status: "pending",
      },
    })
    const worker = join(f.root, "worker.sh")
    writeFileSync(
      worker,
      '#!/bin/sh\nprintf "%s" "$FACTORY_PROMPT" > "$FACTORY_WITNESS"\nprintf "%s" "$FACTORY_THINKING" > "$FACTORY_THINKING_WITNESS"\nprintf "%s" "$FACTORY_DURABLE_JOURNAL" > "$FACTORY_JOURNAL_WITNESS"\necho handled > handled.txt\n',
    )
    chmodSync(worker, 0o755)
    process.env.FACTORY_WITNESS = join(f.root, "prompt.txt")
    process.env.FACTORY_THINKING_WITNESS = join(f.root, "thinking.txt")
    process.env.FACTORY_JOURNAL_WITNESS = join(f.root, "journal.txt")

    const result = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.receipt.status).toBe("done")
    // One conversation per workstream: the pass appends to the same durable journal.
    expect(readFileSync(join(f.root, "journal.txt"), "utf8")).toBe("permissions-1862")
    expect(readFileSync(join(f.root, "prompt.txt"), "utf8")).toContain("review-1")
    expect(readFileSync(join(f.root, "thinking.txt"), "utf8")).toBe("low")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("consumed")
    expect((await readWorkstream({ id: "permissions-1862", home: f.home }))?.checkpoint.sha).toBe(
      result.checkpoint,
    )
    expect(
      execFileSync("git", ["-C", f.repo, "show", result.checkpoint + ":handled.txt"], {
        encoding: "utf8",
      }),
    ).toBe("handled\n")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a reconcile pass leaves a task queued for build", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    await appendEvent({
      id: "permissions-1862",
      home: f.home,
      event: {
        id: "task-for-build",
        kind: "task",
        at: clock.iso(60000),
        payload: { task: "do this after reconcile" },
        status: "pending",
      },
    })
    const worker = join(f.root, "worker.sh")
    writeFileSync(worker, "#!/bin/sh\necho should-not-run > ran.txt\n")
    chmodSync(worker, 0o755)

    const result = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result).toEqual({ ok: false, reason: "NoPendingEvents" })
    expect(existsSync(join(f.repo, "ran.txt"))).toBe(false)
    const events = await readEvents({ id: "permissions-1862", home: f.home })
    expect(events.find((event) => event.id === "task-for-build")?.status).toBe("pending")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

const receiptWith = (input: {
  readonly record: Awaited<ReturnType<typeof readWorkstream>>
  readonly before: number
  readonly after: number
  readonly events?: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>
}): {
  readonly receipt: Receipt
  readonly events: ReadonlyArray<Event>
} => {
  if (input.record === undefined) throw new Error("workstream missing")
  const quality = (errors: number) => ({
    available: true,
    errors,
    warnings: 0,
    note: "jig check",
  })
  return {
    events: (input.events ?? []).map((event, index) => ({
      id: "event-" + index,
      kind: event.kind,
      at: clock.iso(60000),
      payload: event.payload,
      status: "consumed" as const,
    })),
    receipt: {
      workstream: input.record.id,
      pass: 2,
      at: clock.iso(120000),
      status: "done",
      phase: input.record.phase,
      events: [],
      checkpoint: input.record.head,
      exit: 0,
      quality: {
        before: quality(input.before),
        after: quality(input.after),
        regressed: false,
      },
    },
  }
}

test("an improving red pass queues one quality follow-up", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    const record = await readWorkstream({ id: "permissions-1862", home: f.home })
    const { receipt, events } = receiptWith({ record, before: 5, after: 2 })
    const [followUp] = followUpEvent({ record: record!, receipt, events })
    expect(followUp?.kind).toBe("quality")
    expect(followUp?.payload).toMatchObject({ pass: 2, errors: 2, warnings: 0 })
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a stalled red pass does not queue a follow-up", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    const record = await readWorkstream({ id: "permissions-1862", home: f.home })
    const { receipt, events } = receiptWith({ record, before: 2, after: 2 })
    expect(followUpEvent({ record: record!, receipt, events })).toEqual([])
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a clean check pass is ready for a human", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    const record = await readWorkstream({ id: "permissions-1862", home: f.home })
    const { receipt, events } = receiptWith({
      record,
      before: 1,
      after: 0,
      events: [{ kind: "check", payload: { state: "passed" } }],
    })
    expect(readyForHuman({ record: record!, receipt, events })).toBe(true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a worker exit 2 blocks the workstream and leaves the event pending", async () => {
  const f = fixture()
  try {
    const adopted = await adopt({
      path: f.repo,
      project: "P-AUT-128",
      delivery: "pr",
      label: "permissions-overhaul",
      pr: 1862,
      id: "permissions-1862",
      phase: "build",
      worker: "/bin/sh -c 'exit 2'",
      at: clock.iso(),
      home: f.home,
    })
    expect(adopted.ok).toBe(true)
    await appendEvent({
      id: "permissions-1862",
      home: f.home,
      event: {
        id: "ticket-1",
        kind: "ticket",
        at: clock.iso(60000),
        payload: {},
        status: "pending",
      },
    })
    const result = await runPass({
      id: "permissions-1862",
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe("blocked-on-human")
    expect(result.receipt?.exit).toBe(2)
    expect((await readWorkstream({ id: "permissions-1862", home: f.home }))?.phase).toBe("blocked")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a failed worker is charged, leaves events pending, and writes a failed receipt", async () => {
  const f = fixture()
  try {
    await adoptIt(f)
    await appendEvent({
      id: "permissions-1862",
      home: f.home,
      event: {
        id: "ticket-1",
        kind: "ticket",
        at: clock.iso(60000),
        payload: {},
        status: "pending",
      },
    })
    const result = await runPass({
      id: "permissions-1862",
      worker: "exit 7",
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.receipt?.status).toBe("failed")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a pass that touches nothing fails as no-work, keeps its event, and raises a desk item", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    const result = await runPass({
      id: "permissions-1862",
      worker: "true",
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe("no-work")
    expect(result.receipt?.status).toBe("failed")
    expect(result.receipt?.noWork).toBe(true)
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")
    const desk = await listDesk({ home: f.home })
    expect(desk.some((item) => item.id.includes("no-work"))).toBe(true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("two consecutive no-work passes raise a stall card and keep the workstream in build", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    const first = await runPass({
      id: "permissions-1862",
      worker: "true",
      at: clock.iso(120000),
      home: f.home,
    })
    expect(first.ok).toBe(false)
    const second = await runPass({
      id: "permissions-1862",
      worker: "true",
      at: clock.iso(180000),
      home: f.home,
    })
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.reason).toContain("two consecutive passes")
    // The workstream is not parked: only a desk answer or the pass ceiling stops it.
    expect((await readWorkstream({ id: "permissions-1862", home: f.home }))?.phase).toBe("build")
    const desk = await listDesk({ home: f.home })
    const stall = desk.find((item) => item.id === "desk-permissions-1862-no-work")
    expect(stall?.choices).toContain("done")
    expect(stall?.id).toBe("desk-permissions-1862-no-work")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a resumed gate retires the events its pass recorded instead of replaying them", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    const adopted = await readWorkstream({ id: "permissions-1862", home: f.home })
    expect(adopted).toBeDefined()
    if (adopted === undefined) return
    await writeWorkstream({
      record: { ...adopted, protectedPaths: ["docs/**"] },
      home: f.home,
      control: true,
    })
    const worker = join(f.root, "gated.sh")
    writeFileSync(
      worker,
      [
        "#!/bin/sh",
        "mkdir -p docs",
        'echo "note" > docs/note.md',
        'git add -A && git commit -q -m "gated change"',
        "",
      ].join("\n"),
    )
    chmodSync(worker, 0o755)

    const gated = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(gated.ok).toBe(false)
    if (gated.ok) return
    expect(gated.reason).toContain("gate-protected")
    // The pass failed, so the ticket is still pending: only a success consumes it.
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")

    // The owner keeps the change.
    await answerDesk({
      answer: {
        item: "desk-permissions-1862-gate-1",
        choice: "resume",
        by: "maintainer",
        at: clock.iso(180000),
      },
      home: f.home,
    })
    const blocked = await readWorkstream({ id: "permissions-1862", home: f.home })
    expect(blocked?.phase).toBe("blocked")
    if (blocked === undefined) return
    await writeWorkstream({ record: { ...blocked, phase: "build" }, home: f.home })

    const replay = await runPass({
      id: "permissions-1862",
      worker: "true",
      at: clock.iso(240000),
      home: f.home,
    })
    expect(replay.ok).toBe(false)
    if (replay.ok) return
    // The gated pass did the work, so its ticket retires with the resumed gate: there is no
    // second run to hand it to, and the worker that would have replayed the change never starts.
    expect(replay.reason).toBe("NoPendingEvents")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("consumed")
    expect(await passesUsed({ id: "permissions-1862", home: f.home })).toBe(1)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a deferred gate keeps the event pending", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    const adopted = await readWorkstream({ id: "permissions-1862", home: f.home })
    expect(adopted).toBeDefined()
    if (adopted === undefined) return
    await writeWorkstream({
      record: { ...adopted, protectedPaths: ["docs/**"] },
      home: f.home,
      control: true,
    })
    const worker = join(f.root, "gated.sh")
    writeFileSync(
      worker,
      [
        "#!/bin/sh",
        "mkdir -p docs",
        'echo "note" > docs/note.md',
        'git add -A && git commit -q -m "gated change"',
        "",
      ].join("\n"),
    )
    chmodSync(worker, 0o755)
    const gated = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(gated.ok).toBe(false)
    await answerDesk({
      answer: {
        item: "desk-permissions-1862-gate-1",
        choice: "defer",
        by: "maintainer",
        at: clock.iso(180000),
      },
      home: f.home,
    })
    const blocked = await readWorkstream({ id: "permissions-1862", home: f.home })
    expect(blocked?.phase).toBe("blocked")
    if (blocked === undefined) return
    await writeWorkstream({ record: { ...blocked, phase: "build" }, home: f.home })
    // `defer` keeps the workstream blocked in intent, so nothing retires: the ticket is still
    // pending work and the next pass is handed it.
    const next = await runPass({
      id: "permissions-1862",
      worker: "true",
      at: clock.iso(240000),
      home: f.home,
    })
    expect(next.ok).toBe(false)
    if (next.ok) return
    expect(next.reason).toBe("no-work")
    expect((await readEvents({ id: "permissions-1862", home: f.home }))[0]?.status).toBe("pending")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a pass quotes the steer notes it worked under, including one appended mid-pass", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    await appendSteer({
      id: "permissions-1862",
      home: f.home,
      note: { at: clock.iso(90000), by: "human", text: "try the refusal path first" },
    })
    const worker = join(f.root, "worker.sh")
    writeFileSync(
      worker,
      [
        "#!/bin/sh",
        // A human appending while the pass runs: the receipt must quote this too.
        'printf "\\n## ' +
          clock.iso(105000) +
          ' \u2014 human\\n\\nquote me mid pass\\n" >> "$FACTORY_STEER"',
        "echo handled > handled.txt",
        'git add -A && git commit -q -m "handled"',
        "",
      ].join("\n"),
    )
    chmodSync(worker, 0o755)

    const result = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.receipt.steer?.map((note) => note.text)).toEqual([
      "try the refusal path first",
      "quote me mid pass",
    ])
    expect(result.receipt.steer?.[1]?.by).toBe("human")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a desk item or report raised during the pass counts as work", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    expect(
      await producedDecision({
        id: "permissions-1862",
        since: clock.iso(60000),
        home: f.home,
      }),
    ).toBe(false)
    await raiseDesk({
      item: {
        id: "desk-decision",
        workstream: "permissions-1862",
        kind: "decision",
        title: "Which refusal?",
        body: "The pass stopped for a human.",
        choices: ["accept", "decline"],
        route: "live",
        at: clock.iso(120000),
      },
      home: f.home,
    })
    expect(
      await producedDecision({
        id: "permissions-1862",
        since: clock.iso(60000),
        home: f.home,
      }),
    ).toBe(true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a blocked report parks the workstream only when a desk card can answer it", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    const report = (input: {
      readonly id: string
      readonly at: string
      readonly blocked: boolean
    }) => ({
      id: input.id,
      workstream: "permissions-1862",
      kind: "blocker" as const,
      at: input.at,
      command: "linearis issues read AUT-218",
      expected: "the event is parked",
      actual: "the event re-dispatches",
      output: "no credential",
      blocked: input.blocked,
      fingerprint: "blocker:read:" + input.id,
    })
    const card = (id: string) => ({
      id,
      workstream: "permissions-1862",
      kind: "decision" as const,
      title: "Supply the read credential",
      body: "The loop cannot read staging without it.",
      choices: ["a:supply credential", "b:hand over windows"],
      route: "live" as const,
      at: clock.iso(180000),
    })
    // No report yet: the queue keeps moving.
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(false)
    // A report with no card: nothing could answer the hold, so it is not one.
    await writeReport({
      report: report({ id: "r-no-card", at: clock.iso(120000), blocked: true }),
      home: f.home,
    })
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(false)
    // A card alone (a question raised while the workstream still works) does not park it,
    // and the report before it is a superseded statement, not the current hold.
    await raiseDesk({ item: card("desk-hold"), home: f.home })
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(false)
    // A blocked report at or after the newest card: park.
    await writeReport({
      report: report({ id: "r-blocked", at: clock.iso(240000), blocked: true }),
      home: f.home,
    })
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(true)
    // A later card is a new question; the older blocked report does not answer it.
    await raiseDesk({
      item: { ...card("desk-later"), at: clock.iso(300000) },
      home: f.home,
    })
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(false)
    // A non-blocking report is not a hold, even with a card open.
    await writeReport({
      report: report({ id: "r-quality", at: clock.iso(360000), blocked: false }),
      home: f.home,
    })
    expect(await reportHolds({ id: "permissions-1862", home: f.home })).toBe(false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a card stamped with the poll's own instant is the harness's, not the pass's work", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    // The kernel stamps its own cards (no-work, gate) with the poll's `at`, which is the `at`
    // every pass in that poll begins at. One pass's card must not vouch for the next pass in
    // the same poll: that would make a no-op pass `ok` and never reach the auto-park count.
    await raiseDesk({
      item: {
        id: "desk-harness-card",
        workstream: "permissions-1862",
        kind: "decision",
        title: "Pass #1 produced no work",
        body: "Raised by the kernel at the poll's own instant.",
        choices: ["resume", "defer"],
        route: "live",
        at: clock.iso(120000),
      },
      home: f.home,
    })
    expect(
      await producedDecision({
        id: "permissions-1862",
        since: clock.iso(120000),
        home: f.home,
      }),
    ).toBe(false)
    expect(
      await producedDecision({
        id: "permissions-1862",
        since: clock.iso(119999),
        home: f.home,
      }),
    ).toBe(true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a pass seeds the continuity note from the event and the last commit", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    const worker = join(f.root, "worker.sh")
    writeFileSync(
      worker,
      '#!/bin/sh\ncp "$FACTORY_CONTINUITY" "$FACTORY_WITNESS"\necho handled > handled.txt\n',
    )
    chmodSync(worker, 0o755)
    process.env.FACTORY_WITNESS = join(f.root, "continuity.txt")
    const result = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(true)
    const note = readFileSync(join(f.root, "continuity.txt"), "utf8")
    expect(note).toContain("ticket-1")
    expect(note).toContain("do the thing")
    expect(note).toContain("## Last commit")
    expect(note).toContain("## Previous receipt")
  } finally {
    delete process.env.FACTORY_WITNESS
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)

test("a continuity note names this pass's event and keeps what the worker learned", async () => {
  const f = fixture()
  try {
    await adoptBuild(f)
    await buildTask(f)
    mkdirSync(join(f.home, "continuity"), { recursive: true })
    writeFileSync(
      join(f.home, "continuity", "permissions-1862.md"),
      '## THIS PASS — task-stale\n- task task-stale: {"task":"redo the canary"}\n\n## What I learned\n# what I learned\n',
    )
    const worker = join(f.root, "worker.sh")
    writeFileSync(worker, "#!/bin/sh\necho handled > handled.txt\n")
    chmodSync(worker, 0o755)
    const result = await runPass({
      id: "permissions-1862",
      worker,
      at: clock.iso(120000),
      home: f.home,
    })
    expect(result.ok).toBe(true)
    const note = readFileSync(join(f.home, "continuity", "permissions-1862.md"), "utf8")
    expect(note).toContain("## WRITE FIRST")
    expect(note).toContain("## THIS PASS — ticket-1")
    expect(note).toContain("do the thing")
    expect(note).toContain("# what I learned")
    expect(note).not.toContain("task-stale")
    expect(note).not.toContain("redo the canary")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
}, 20_000)
