import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Result from "effect/Result"
import { expect, test } from "vitest"
import { answerDesk, listDesk, raiseDesk } from "../src/factory/desk.ts"
import { readEvents, appendEvent } from "../src/factory/events.ts"
import { readWorkstream, recordOf, writeWorkstream, type Workstream } from "../src/factory/store.ts"
import {
  baseEvents,
  deskEvents,
  githubEvents,
  linearEvents,
  linearIssueClosed,
  queueOpenSet,
  reopenFor,
  resumesHold,
  shouldWake,
  watchOnce,
  type WatchEvent,
} from "../src/factory/watch.ts"
import { relativeDates, testClock } from "./clock.ts"

const clock = testClock()

/* oxlint-disable plumb/prefer-property-tests, no-reinterpret-cast, require-safety-comment-for-type-assertion -- the fixtures are trusted local JSON and the test shape is the assertion. */

const fixture = <A>(name: string): A =>
  relativeDates(
    JSON.parse(
      readFileSync(fileURLToPath(new URL("./factory-fixtures/" + name, import.meta.url)), "utf8"),
    ) as A,
    clock,
  )

const base = (): Workstream =>
  recordOf({
    id: "perms-1862",
    facts: {
      project: "P-AUT-128",
      delivery: "pr",
      label: "permissions-overhaul",
      repo: "Shakti-Reforestation/forestbuilder",
      path: "/tmp/perms",
      branch: "feature/permissions-overhaul",
      head: "55aa5293a4b9d0f7f0e1c1b6a1f0d3c8e7b6a5d4",
      pr: 1862,
      base: "develop",
      baseSha: "6e4f4ffc8",
      prHead: "55aa5293a4b9d0f7f0e1c1b6a1f0d3c8e7b6a5d4",
      phase: "build",
      at: clock.iso(57600000),
      checkpoint: { sha: "55aa5293a", ref: "refs/bench/perms-1862", at: "…", pushed: true },
    },
  })

type WakeFixture = {
  readonly cases: ReadonlyArray<{
    readonly name: string
    readonly given: {
      readonly workstream?: {
        readonly phase?: "blocked"
        readonly budget?: { readonly passes?: { readonly used: number; readonly of: number } }
      }
      readonly event: {
        readonly id: string
        readonly kind: string
        readonly at: string
        readonly headSha?: string
        readonly actor?: string
      }
    }
    readonly expected: { readonly wake: boolean }
  }>
}

test("a trunk workstream watches its base branch, not a PR", () => {
  const record = {
    ...base(),
    delivery: "trunk" as const,
    pr: undefined,
    base: "main",
    cursors: { ...base().cursors, github: clock.iso(61200000) },
  }
  const sha = "ab12cd34"
  const at = clock.iso(63000000)
  const runGit = (args: ReadonlyArray<string>) =>
    args[0] === "merge-base"
      ? Result.fail("not an ancestor")
      : args[0] === "rev-parse"
        ? Result.succeed(sha)
        : args[0] === "log"
          ? Result.succeed(sha + "\u0000" + at + "\u0000base moved")
          : Result.succeed("")
  const events = baseEvents({ record, runGit })
  expect(events).toHaveLength(1)
  expect(events[0]?.id).toBe("base:commit:" + sha)
  expect(events[0]?.headSha).toBe(sha)
  expect(
    baseEvents({
      record: { ...record, cursors: { ...record.cursors, github: at } },
      runGit,
    }),
  ).toEqual([])
})

const githubChecks = (checks: ReadonlyArray<unknown>) => {
  const sha = base().head
  return (args: ReadonlyArray<string>) => {
    expect(args.join(" ")).toContain("statusCheckRollup")
    return Result.succeed(
      JSON.stringify({
        headRefOid: sha,
        reviews: [],
        comments: [],
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: checks,
      }),
    )
  }
}

test("a failed check becomes a check event for the head", () => {
  const sha = base().head
  const events = githubEvents({
    record: base(),
    at: clock.iso(63000000),
    runGh: githubChecks([
      {
        __typename: "CheckRun",
        name: "check",
        status: "COMPLETED",
        conclusion: "FAILURE",
        completedAt: clock.iso(62940000),
      },
      {
        __typename: "CheckRun",
        name: "test",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        completedAt: clock.iso(62880000),
      },
    ]),
  })
  expect(events).toHaveLength(1)
  expect(events[0]?.kind).toBe("check")
  expect(events[0]?.headSha).toBe(sha)
  expect(events[0]?.id).toContain(":failed:")
  expect(events[0]?.payload).toMatchObject({ state: "failed", failed: ["check"] })
})

test("a fully green check rollup becomes one check event", () => {
  const events = githubEvents({
    record: base(),
    at: clock.iso(63000000),
    runGh: githubChecks([
      {
        __typename: "CheckRun",
        name: "check",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        completedAt: clock.iso(62940000),
      },
      { __typename: "StatusContext", context: "vercel", state: "SUCCESS" },
    ]),
  })
  expect(events).toHaveLength(1)
  expect(events[0]?.kind).toBe("check")
  expect(events[0]?.id).toContain(":passed:")
  expect(events[0]?.payload).toMatchObject({ state: "passed", failed: [] })
})

test("a merged PR becomes a retirement event and nothing else", () => {
  const sha = base().head
  const events = githubEvents({
    record: base(),
    at: clock.iso(63000000),
    runGh: () =>
      Result.succeed(
        JSON.stringify({
          headRefOid: sha,
          reviews: [],
          comments: [],
          state: "MERGED",
          mergedAt: clock.iso(62940000),
          mergeCommit: { oid: "abc123" },
        }),
      ),
  })
  expect(events).toHaveLength(1)
  expect(events[0]?.kind).toBe("merged")
  expect(events[0]?.id).toBe("github:merged:1862:abc123")
})

test("a passed check at the current checkpoint is consumed without a pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-check-head-"))
  try {
    const record = { ...base(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const seeded: ReadonlyArray<WatchEvent> = [
      {
        id: "check-1",
        kind: "check",
        at: clock.iso(237600000),
        payload: { state: "passed", headRefOid: record.checkpoint.sha },
      },
    ]
    for (const event of seeded)
      await appendEvent({ id: record.id, home: root, event: { ...event, status: "pending" } })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(237600000),
      events: seeded,
      runGh: githubChecks([]),
    })
    expect(outcome.passes).toEqual([])
    expect((await readEvents({ id: record.id, home: root }))[0]?.status).toBe("consumed")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a failed check at the current head queues a CI-fix task in landing", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-check-advisory-"))
  try {
    const record = { ...base(), phase: "land" as const }
    await writeWorkstream({ record, home: root })
    const seeded: ReadonlyArray<WatchEvent> = [
      {
        id: "check-failed-1",
        kind: "check",
        at: clock.iso(237600000),
        payload: { state: "failed", headRefOid: record.head },
      },
    ]
    for (const event of seeded)
      await appendEvent({ id: record.id, home: root, event: { ...event, status: "pending" } })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(237600000),
      events: seeded,
      runGh: githubChecks([]),
    })
    expect(outcome.passes).toHaveLength(1)
    const events = await readEvents({ id: record.id, home: root })
    expect(
      events.some((event) => event.kind === "check-failed" && event.status === "pending"),
    ).toBe(true)
    expect(events.find((event) => event.kind === "check")?.status).toBe("consumed")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a build pass ignores CI checks and retires a stale check-failed task", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-check-build-ignore-"))
  try {
    const record = { ...base(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const seeded: ReadonlyArray<WatchEvent> = [
      {
        id: "check-1",
        kind: "check",
        at: clock.iso(237600000),
        payload: { state: "failed", headRefOid: record.head },
      },
      {
        id: "check-failed-stale",
        kind: "check-failed",
        at: clock.iso(237600000),
        payload: { task: "fix CI" },
      },
    ]
    for (const event of seeded)
      await appendEvent({ id: record.id, home: root, event: { ...event, status: "pending" } })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(237600000),
      events: seeded,
      runGh: githubChecks([]),
    })
    expect(outcome.passes).toHaveLength(0)
    const events = await readEvents({ id: record.id, home: root })
    expect(
      events.some((event) => event.kind === "check-failed" && event.status === "pending"),
    ).toBe(false)
    expect(events.find((event) => event.kind === "check")?.status).toBe("consumed")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an exhausted pass budget no longer stops a queued event or raises a cap card", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-cap-"))
  try {
    const record = {
      ...base(),
      phase: "build" as const,
      budgets: { ...base().budgets, passesPerPhase: 0 },
    }
    await writeWorkstream({ record, home: root })
    await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(237600000),
      events: [
        {
          id: "task-1",
          kind: "task",
          at: clock.iso(237600000),
          payload: {},
        },
      ],
      runGh: githubChecks([]),
    })
    const desks = await listDesk({ home: root })
    expect(desks.some((item) => item.title.startsWith("Pass budget reached"))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a merged PR closes the pending ready desk", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-merged-desk-"))
  try {
    const record = { ...base(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    await raiseDesk({
      home: root,
      item: {
        id: "ready-1",
        workstream: record.id,
        kind: "decision",
        title: "Ready to merge",
        body: "Land it?",
        choices: ["done", "continue"],
        route: "live",
        at: clock.iso(64800000),
      },
    })
    await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(65160000),
      runGh: () =>
        Result.succeed(
          JSON.stringify({
            headRefOid: record.head,
            reviews: [],
            comments: [],
            state: "MERGED",
            mergedAt: clock.iso(65100000),
            mergeCommit: { oid: "abc123" },
          }),
        ),
    })
    expect(await listDesk({ home: root })).toEqual([])
    expect((await readWorkstream({ id: record.id, home: root }))?.phase).toBe("done")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a done desk answer retires the workstream without a pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-done-"))
  try {
    const record = { ...base(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    await raiseDesk({
      home: root,
      item: {
        id: "ready-1",
        workstream: record.id,
        kind: "decision",
        title: "Ready to merge",
        body: "Land it?",
        choices: ["done", "continue"],
        route: "live",
        at: clock.iso(64800000),
      },
    })
    await answerDesk({
      home: root,
      answer: {
        item: "ready-1",
        choice: "done",
        by: "human",
        at: clock.iso(65100000),
      },
    })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(65160000),
      runGh: githubChecks([]),
    })
    expect(outcome.passes).toEqual([])
    expect((await readWorkstream({ id: record.id, home: root }))?.phase).toBe("done")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a moved parent branch becomes a parent wake", () => {
  const record = base()
  const events = githubEvents({
    record,
    at: clock.iso(237600000),
    runGh: () =>
      Result.succeed(
        JSON.stringify({
          headRefOid: record.head,
          baseRefOid: "new-parent-sha",
          reviews: [],
          comments: [],
          statusCheckRollup: [],
        }),
      ),
  })
  expect(events).toContainEqual(
    expect.objectContaining({
      id: "github:parent:new-parent-sha",
      kind: "parent",
      payload: expect.objectContaining({ baseRefOid: "new-parent-sha" }),
    }),
  )
})

test("a check rollup without timestamps keeps a stable event id", () => {
  const runGh = githubChecks([{ __typename: "StatusContext", context: "vercel", state: "SUCCESS" }])
  const first = githubEvents({ record: base(), at: clock.iso(63000000), runGh })
  const second = githubEvents({ record: base(), at: clock.iso(63060000), runGh })
  expect(first[0]?.id).toBe(second[0]?.id)
})

test("a pending check rollup stays silent until every check has finished", () => {
  const events = githubEvents({
    record: base(),
    at: clock.iso(63000000),
    runGh: githubChecks([
      {
        __typename: "CheckRun",
        name: "check",
        status: "IN_PROGRESS",
        conclusion: null,
        completedAt: null,
      },
    ]),
  })
  expect(events).toEqual([])
})

test("a failed check is still actionable while another check is pending", () => {
  const events = githubEvents({
    record: base(),
    at: clock.iso(63000000),
    runGh: githubChecks([
      {
        __typename: "CheckRun",
        name: "check",
        status: "COMPLETED",
        conclusion: "FAILURE",
        completedAt: clock.iso(62940000),
      },
      { __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null },
    ]),
  })
  expect(events).toHaveLength(1)
  expect(events[0]?.payload).toMatchObject({ state: "failed" })
})

test("a desk answer becomes an event for its own workstream", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-desk-event-"))
  try {
    const desk = join(root, "desk")
    mkdirSync(desk, { recursive: true })
    writeFileSync(
      join(desk, "d1.json"),
      JSON.stringify({
        id: "d1",
        workstream: "perms-1862",
        kind: "decision",
        title: "Choose",
        body: "Test",
        choices: ["yes"],
        route: "live",
        at: clock.iso(64800000),
      }),
    )
    writeFileSync(
      join(desk, "d1.answer.json"),
      JSON.stringify({
        item: "d1",
        choice: "yes",
        by: "human",
        at: clock.iso(65100000),
      }),
    )
    const events = await deskEvents({ record: base(), home: root })
    expect(events[0]?.kind).toBe("desk")
    expect(events[0]?.id).toContain("d1")
    expect(events[0]?.payload).toMatchObject({ choice: "yes", by: "human" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a done workstream reopens for a conflict or a moved parent, and only those", () => {
  const done = { ...base(), phase: "done" as const }
  const event = (kind: string): WatchEvent => ({
    id: "github:" + kind + ":1",
    kind,
    at: clock.iso(237600000),
    payload: {},
  })
  expect(reopenFor(done, event("merge-conflict"))?.phase).toBe("build")
  expect(reopenFor(done, event("parent"))?.phase).toBe("build")
  expect(reopenFor(done, event("review"))).toBeUndefined()
  expect(reopenFor({ ...base(), phase: "build" }, event("merge-conflict"))).toBeUndefined()
  expect(reopenFor({ ...base(), phase: "blocked" }, event("review"))?.phase).toBe("build")
  expect(reopenFor({ ...base(), phase: "blocked" }, event("review"), true)).toBeUndefined()
  expect(reopenFor({ ...base(), phase: "blocked" }, event("merge-conflict"))).toBeUndefined()
})

test("a blocked workstream resumes on a card's own answer, not only on the word resume", () => {
  expect(resumesHold({ phase: "blocked", kind: "desk", choice: "resume" })).toBe(true)
  expect(resumesHold({ phase: "blocked", kind: "desk", choice: "a:supply credential" })).toBe(true)
  expect(resumesHold({ phase: "blocked", kind: "desk", choice: "defer" })).toBe(false)
  expect(resumesHold({ phase: "blocked", kind: "desk" })).toBe(false)
  expect(resumesHold({ phase: "build", kind: "desk", choice: "resume" })).toBe(false)
  expect(resumesHold({ phase: "blocked", kind: "comment", choice: "resume" })).toBe(false)
})

test("the six wake cases agree with the decision", () => {
  const data = fixture<WakeFixture>("watch/wake-cases.json")
  for (const item of data.cases) {
    const record =
      item.given.workstream?.phase === undefined
        ? base()
        : { ...base(), phase: item.given.workstream.phase }
    const event: WatchEvent = { ...item.given.event, payload: {} }
    const decision = shouldWake({
      record,
      event,
      consumed: ["github:review-comment:2048113377"],
      passesUsed: item.given.workstream?.budget?.passes?.used ?? 0,
    })
    expect(decision.wake, item.name).toBe(item.expected.wake)
  }
})

test("Linear offsets normalize to instants, so the same cursor returns the same new events", () => {
  const data = fixture<{
    readonly events: ReadonlyArray<{ readonly id: string; readonly updatedAt: string }>
    readonly cases: ReadonlyArray<{
      readonly cursor: string
      readonly mustReturn: ReadonlyArray<string>
    }>
  }>("cursor/linear.offset-pair.json")
  const byId = new Map(data.events.map((event) => [event.id, event]))
  for (const item of data.cases) {
    const cursor = byId.get(item.cursor)
    expect(cursor, item.cursor).toBeDefined()
    if (cursor === undefined) continue
    const since = Date.parse(cursor.updatedAt)
    const after = data.events
      .filter((event) => Date.parse(event.updatedAt) > since)
      .map((e) => e.id)
    expect(after, item.cursor).toEqual(item.mustReturn)
  }
})

/**
 * Closing a Linear issue touches its `updatedAt`, so the cursor alone would wake a pass for a
 * ticket a human already finished. The poller queues open issues in the workstream's project and
 * nothing else; an issue whose state was not serialized stays open rather than being dropped.
 */
test("Linear polling queues the project's open issues, never a closed one", () => {
  const record: Workstream = {
    ...base(),
    linearProjectId: "proj-tackle",
    cursors: { ...base().cursors, linear: clock.iso(3600000) },
  }
  const issue = (id: string, identifier: string, extra: Record<string, unknown>) => ({
    id,
    identifier,
    title: "Issue " + identifier,
    updatedAt: clock.iso(7200000),
    project: { id: "proj-tackle", name: "Tackle" },
    ...extra,
  })
  const issues = [
    issue("i1", "AUT-1", { state: { name: "In Progress", type: "started" } }),
    issue("i2", "AUT-2", { state: { name: "Done", type: "completed" } }),
    issue("i3", "AUT-3", { state: { name: "Shipped", type: "completed" } }),
    issue("i4", "AUT-4", { state: "Canceled" }),
    issue("i5", "AUT-5", { state: { name: "Todo", type: "unstarted" } }),
    issue("i6", "AUT-6", { state: undefined }),
    issue("i7", "AUT-7", {
      project: { id: "proj-other", name: "Other" },
      state: { name: "Todo", type: "unstarted" },
    }),
    {
      ...issue("i8", "AUT-8", { state: { name: "Todo", type: "unstarted" } }),
      updatedAt: clock.iso(),
    },
  ]
  const events = linearEvents({
    record,
    runLinear: () => Result.succeed(JSON.stringify(issues)),
  })
  expect(events.map((event) => event.id)).toEqual([
    "linear:issue:i1",
    "linear:issue:i5",
    "linear:issue:i6",
  ])
  expect(events[0]?.payload).toEqual({
    identifier: "AUT-1",
    title: "Issue AUT-1",
    priority: 0,
    updatedAt: clock.iso(7200000),
  })
  // Every Linear issue carries where it came from, keyed by the issue id the event id uses.
  expect(events[0]?.provenance).toEqual({
    source: "linear",
    ref: "AUT-1",
    title: "Issue AUT-1",
    evidence: "Linear issue AUT-1 updated " + clock.iso(7200000),
    key: "linear:issue:i1",
  })
})

test("Linear priority orders the queue and a hold label parks an issue without closing it", () => {
  const record: Workstream = {
    ...base(),
    linearProjectId: "proj-tackle",
    cursors: { ...base().cursors, linear: clock.iso(3600000) },
  }
  const issue = (id: string, priority: number, labels: ReadonlyArray<{ name: string }> = []) => ({
    id,
    identifier: "AUT-" + id,
    title: "Issue " + id,
    updatedAt: clock.iso(7200000),
    priority,
    labels,
    project: { id: "proj-tackle", name: "Tackle" },
    state: { name: "Todo", type: "unstarted" },
  })
  const events = linearEvents({
    record,
    runLinear: () =>
      Result.succeed(
        JSON.stringify([
          issue("low", 4),
          issue("urgent", 1),
          issue("high", 2),
          issue("held", 1, [{ name: "hold" }]),
        ]),
      ),
  })
  expect(events.map((event) => event.id)).toEqual([
    "linear:issue:urgent",
    "linear:issue:high",
    "linear:issue:low",
  ])
})

/**
 * The pass boundary runs a project to Done: every open issue is work, even one the cursor already
 * walked past. A pending task is the exception -- queueing the open set beside it would start a
 * second pass on the same turn and split the effort, so the boundary waits for the task.
 */
const linearProjectRecord = (): Workstream => ({
  ...base(),
  linearProjectId: "proj-tackle",
  cursors: { ...base().cursors, linear: clock.iso(3600000) },
  updatedAt: clock.iso(7200000),
})

const openIssue = (id: string, identifier: string, updatedAt: string) => ({
  id,
  identifier,
  title: "Issue " + identifier,
  updatedAt,
  project: { id: "proj-tackle", name: "Tackle" },
  state: { name: "Todo", type: "unstarted" },
})

test("a consumed open issue is re-armed by the open-set driver", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-rearm-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const eventId = "linear:issue:i1"
    await appendEvent({
      id: record.id,
      home: root,
      event: {
        id: eventId,
        kind: "issue",
        at: clock.iso(7200000),
        payload: { identifier: "AUT-1", title: "Issue AUT-1" },
        status: "consumed",
      },
    })
    const appended = await queueOpenSet({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runLinear: () =>
        Result.succeed(
          JSON.stringify([
            {
              ...openIssue("i1", "AUT-1", clock.iso(7200000)),
              description: "write the context file",
            },
          ]),
        ),
    })
    expect(appended.queued).toEqual([eventId])
    expect(appended.suppressed).toBe(0)
    const [rearmed] = await readEvents({ id: record.id, home: root })
    expect(rearmed?.status).toBe("pending")
    expect(rearmed?.payload).toMatchObject({ description: "write the context file" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a duplicate is closed by name and by type, like done", () => {
  // Work that exists elsewhere: dispatching it either re-does it or rediscovers the original.
  expect(linearIssueClosed({ name: "Duplicate" })).toBe(true)
  expect(linearIssueClosed({ name: "Dup", type: "duplicate" })).toBe(true)
  expect(linearIssueClosed({ name: "In Review", type: "started" })).toBe(false)
})

test("an ignored kind is suppressed, counted, and named", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-ignore-"))
  try {
    const record = {
      ...linearProjectRecord(),
      phase: "build" as const,
      ignore: {
        kind: "linear:issue:*",
        reason: "the queue was a third our own writes",
        by: "permissions-1862",
        at: "2026-11-21T08:30:00.000Z",
      },
    }
    await writeWorkstream({ record, home: root })
    const outcome = await queueOpenSet({
      id: record.id,
      home: root,
      at: "2026-11-21T09:00:00.000Z",
      runLinear: () =>
        Result.succeed(
          JSON.stringify([
            openIssue("i1", "AUT-1", "2026-11-21T08:00:00.000Z"),
            openIssue("i2", "AUT-2", "2026-11-21T06:00:00.000Z"),
          ]),
        ),
    })
    expect(outcome.queued).toEqual([])
    expect(outcome.suppressed).toBe(2)
    expect(outcome.kind).toBe("linear:issue:*")
    // Suppressed is not deleted: the events were never written, so clearing the pattern
    // queues them on the next poll rather than losing them.
    expect(await readEvents({ id: record.id, home: root })).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the pass boundary queues every open project issue, past the cursor too", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-boundary-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const runLinear = () =>
      Result.succeed(
        JSON.stringify([
          openIssue("i1", "AUT-1", clock.iso(7200000)),
          openIssue("i2", "AUT-2", clock.iso()),
        ]),
      )
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runGh: githubChecks([]),
      runLinear,
    })
    expect(
      outcome.appended
        .filter((id) => id.startsWith("linear:"))
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(["linear:issue:i1", "linear:issue:i2"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a pending task keeps the pass boundary from queueing the open issues", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-boundary-task-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    await appendEvent({
      id: record.id,
      home: root,
      event: {
        id: "task-pending",
        kind: "task",
        at: clock.iso(5400000),
        payload: { task: "work" },
        status: "pending",
      },
    })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runGh: githubChecks([]),
      runLinear: () =>
        Result.succeed(JSON.stringify([openIssue("i1", "AUT-1", clock.iso(7200000))])),
    })
    expect(outcome.appended.filter((id) => id.startsWith("linear:"))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * All project issues Done is the one automatic stop. Nothing else notices it, so without this the
 * boundary would poll an empty open set forever and the pass ceiling would be the only stop. A
 * canceled issue is closed too, and an unreadable list is not proof of an empty one.
 */
test("a project whose issues are all Done retires the workstream without a pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-done-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runGh: githubChecks([]),
      runLinear: () =>
        Result.succeed(
          JSON.stringify([
            {
              ...openIssue("i1", "AUT-1", clock.iso(7200000)),
              state: { name: "Done", type: "completed" },
            },
            { ...openIssue("i2", "AUT-2", clock.iso(7200000)), state: "Canceled" },
          ]),
        ),
    })
    expect(outcome.appended.filter((id) => id.startsWith("linear:"))).toEqual([])
    expect(outcome.passes).toEqual([])
    expect((await readWorkstream({ id: record.id, home: root }))?.phase).toBe("done")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an unreadable issue list is not evidence that the project is Done", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-unreadable-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    const outcome = await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runGh: githubChecks([]),
      runLinear: () => Result.fail("linearis is unavailable"),
    })
    expect(outcome.appended.filter((id) => id.startsWith("linear:"))).toEqual([])
    expect((await readWorkstream({ id: record.id, home: root }))?.phase).toBe("build")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a pending task keeps an all-Done project from retiring the workstream", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-linear-done-task-"))
  try {
    const record = { ...linearProjectRecord(), phase: "build" as const }
    await writeWorkstream({ record, home: root })
    await appendEvent({
      id: record.id,
      home: root,
      event: {
        id: "task-pending",
        kind: "task",
        at: clock.iso(5400000),
        payload: { task: "work" },
        status: "pending",
      },
    })
    await watchOnce({
      id: record.id,
      home: root,
      at: clock.iso(10800000),
      runGh: githubChecks([]),
      runLinear: () =>
        Result.succeed(
          JSON.stringify([
            {
              ...openIssue("i1", "AUT-1", clock.iso(7200000)),
              state: { name: "Done", type: "completed" },
            },
          ]),
        ),
    })
    expect((await readWorkstream({ id: record.id, home: root }))?.phase).toBe("build")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * A report is an event, not an inbox -- and a report raised before this
 * workstream existed is not its work.
 *
 * tackle-underused-primitive consumed six reports from three days before it was
 * adopted, and committed them: docs/feedback.md grew and a 655-line document was
 * deleted. The cursor that prevents this is written at adoption and was read by
 * nothing until now.
 */
import { reportEvents } from "../src/factory/watch.ts"

const reportRecord = (reports: string) => {
  const base = recordOf({
    id: "tackle-underused",
    facts: {
      project: "tackle",
      label: "underused",
      repo: "autotelic/tackle",
      path: "/tmp/tackle",
      branch: "room/underused",
      head: "abc",
      delivery: "trunk",
      pr: undefined,
      base: "main",
      baseSha: "abc",
      prHead: "abc",
      phase: "build",
      at: clock.iso(478800000),
      checkpoint: {
        sha: "abc",
        ref: "refs/bench/tackle-underused",
        at: clock.iso(478800000),
        pushed: false,
      },
    },
  })
  return { ...base, cursors: { ...base.cursors, reports } }
}

const withReports = (at: string) => {
  const root = mkdtempSync(join(tmpdir(), "factory-reports-"))
  const dir = join(root, "reports")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "report-elsewhere.json"),
    JSON.stringify({
      id: "report-elsewhere",
      workstream: "permissions-1862",
      kind: "conformance",
      at,
      command: "pnpm test",
      expected: "the suite passes",
      actual: "a shard failed",
      output: "",
      blocked: false,
      fingerprint: "conformance:pnpm test:abc",
    }),
  )
  return { root, dir }
}

const eventsOf = async (at: string, cursor: string) => {
  const { root, dir } = withReports(at)
  try {
    const record = { ...reportRecord(cursor), sources: [{ kind: "reports" as const, dir }] }
    return await reportEvents({ record })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("a report raised before the cursor is not this workstream's event", async () => {
  expect(await eventsOf(clock.iso(61200000), clock.iso(478800000))).toEqual([])
})

test("a report raised after the cursor is an event", async () => {
  const events = await eventsOf(clock.iso(482400000), clock.iso(478800000))
  expect(events.length).toBe(1)
  expect(events[0]?.id).toBe("report:report-elsewhere")
})
