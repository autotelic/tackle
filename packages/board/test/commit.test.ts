import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  selectShipPaths,
  subjectFor,
  subjectForDetailed,
  testFilesOf,
  unexplainedPaths,
} from "../src/factory/commit.ts"
import { appendEvent } from "../src/factory/events.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

test("a Linear-sourced task is attributed by the ticket its text names", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-source-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-1796244490030",
        kind: "task",
        at: "2026-11-29T00:00:00.000Z",
        payload: {
          task: "AUT-613 (2.1a) claimed and closed in one pass: listFiles filters ready rows",
          source: "linear",
          ref: "AUT-613",
        },
        status: "pending",
      },
    })
    const subject = await subjectFor({
      id: "ws",
      home,
      changed: ["packages/domain/src/documentation/project-files/queries.ts"],
      pass: 4,
      events: ["task-1796244490030"],
    })
    expect(subject).toBe("AUT-613")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a task naming two tickets has no subject to give, and says so", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-two-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-two",
        kind: "task",
        at: "2026-11-29T00:00:00.000Z",
        payload: { task: "Close AUT-524 and decide AUT-531: both ceilings." },
        status: "pending",
      },
    })
    const subject = await subjectFor({
      id: "ws",
      home,
      changed: ["packages/board/src/factory/limit.ts"],
      pass: 5,
      events: ["task-two"],
    })
    expect(subject).toBe("ws worktree (pass 5)")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("dirty paths are explained by the previous pass or they are refused", () => {
  expect(unexplainedPaths(["a.ts", "b.ts"], ["a.ts"])).toEqual(["b.ts"])
  expect(unexplainedPaths(["a.ts"], ["a.ts", "b.ts"])).toEqual([])
  expect(unexplainedPaths([], [])).toEqual([])
})

test("the receipt names the test files a pass shipped, without claiming they ran", () => {
  expect(
    testFilesOf([
      "services/rest/test/specXAuth.test.js",
      "packages/domain/src/documentation/scan.ts",
      "packages/domain/test/documentation/scan.test.ts",
      "ui/__tests__/frame.tsx",
      "docs/scan.md",
    ]),
  ).toEqual([
    "services/rest/test/specXAuth.test.js",
    "packages/domain/test/documentation/scan.test.ts",
    "ui/__tests__/frame.tsx",
  ])
})

test("a chat task is attributed to the workstream, never to its prompt", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-task-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "chat:limiter",
        kind: "task",
        at: "2026-11-29T00:00:00.000Z",
        payload: {
          task: "AUT-545 completion, one pass, mechanical sweep: 72 of the 76\nand the rest",
        },
        status: "pending",
      },
    })
    const subject = await subjectFor({
      id: "ws",
      home,
      changed: ["packages/board/src/factory/limit.ts"],
      pass: 3,
    })
    expect(subject).toBe("ws worktree (pass 3)")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the subject says where it came from, so a hub can tell an inference from a fact", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-source-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "linear:issue:uuid-291",
        kind: "issue",
        at: "2026-12-02T00:00:00.000Z",
        payload: { identifier: "AUT-291", title: "t", description: "touches packages/a.ts" },
        status: "pending",
      },
    })
    const own = await subjectForDetailed({
      id: "ws",
      home,
      changed: ["packages/a.ts"],
      pass: 9,
      events: ["linear:issue:uuid-291"],
    })
    expect(own.subject).toBe("AUT-291")
    expect(own.source).toBe("own-event")
    expect(own.eventTickets).toEqual(["AUT-291"])
    // A brief carries no identifier, so the pass names the brief rather than borrowing a ticket
    // from a path in the tree — the path-match defect one level earlier.
    const brief = await subjectForDetailed({
      id: "ws",
      home,
      changed: ["packages/a.ts"],
      pass: 10,
      events: ["chat:no-ticket"],
    })
    expect(brief.source).toBe("fallback")
    expect(brief.subjectTicket).toBeUndefined()
    expect(brief.subject).toBe("ws worktree (pass 10)")
    // With no events supplied at all — a sweep or a resumed ship — path matching is still the only
    // evidence there is, and the receipt says it was an inference.
    const inferred = await subjectForDetailed({
      id: "ws",
      home,
      changed: ["packages/a.ts"],
      pass: 11,
    })
    expect(inferred.source).toBe("path-match")
    expect(inferred.subjectTicket).toBe("AUT-291")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the pass's own ticket outranks a path that appears nowhere in it", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-own-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "linear:issue:uuid-439",
        kind: "issue",
        at: "2026-11-29T00:00:00.000Z",
        payload: {
          identifier: "AUT-439",
          title: "Files get provenance from the link",
          description: "No path is named here at all.",
        },
        status: "pending",
      },
    })
    const subject = await subjectFor({
      id: "ws",
      home,
      changed: ["packages/domain/src/documentation/scan.ts"],
      pass: 1,
      events: ["linear:issue:uuid-439"],
    })
    expect(subject).toBe("AUT-439")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a matched ticket is named by its identifier, not by its title", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-subject-issue-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "linear:issue:uuid",
        kind: "issue",
        at: "2026-11-29T00:00:00.000Z",
        payload: {
          identifier: "AUT-545",
          title: "AUT-545 completion, one pass, mechanical sweep: 72 of the 76",
          description: "Touch packages/board/src/factory/limit.ts",
        },
        status: "pending",
      },
    })
    const subject = await subjectFor({
      id: "ws",
      home,
      changed: ["packages/board/src/factory/limit.ts"],
      pass: 4,
    })
    expect(subject).toBe("AUT-545")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a sweep ships tracked and contract-named paths, and leaves unnamed scratch", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-paths-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-1",
        kind: "task",
        at: clock.iso(),
        payload: { task: "write services/ui/app/parts.tsx" },
        status: "pending",
      },
    })
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status:
        "?? services/ui/app/parts.tsx\n?? __probe.mjs\n M README.md\nR  old/place.ts -> new/place.ts\n",
    })
    expect(selected.paths).toEqual([
      "services/ui/app/parts.tsx",
      "README.md",
      "old/place.ts",
      "new/place.ts",
    ])
    expect(selected.scratch).toEqual(["__probe.mjs"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a pass never ships workspace machinery it wrote, but may remove one", async () => {
  // `.factory/continuity.md` reached a feature branch: an untracked file created during a pass
  // ships with that pass, and the note belongs outside the repo. A removal is a repair.
  const home = mkdtempSync(join(tmpdir(), "factory-ship-workspace-"))
  try {
    const status =
      "?? .factory/continuity.md\n?? .factory-continuity.md\n?? node_modules/a.js\n?? .gitignore\n"
    const selected = await selectShipPaths({ id: "ws", home, status, preexisting: [] })
    // The family, not the directory spelling: `.factory-continuity.md` at repo root leaked three
    // times while the classifier only knew `.factory/`. `.gitignore` is source and still ships.
    expect(selected.paths).toEqual([".gitignore"])
    expect(selected.scratch).toContain(".factory/continuity.md")
    expect(selected.scratch).toContain(".factory-continuity.md")
    const removal = await selectShipPaths({
      id: "ws",
      home,
      status: "D  .factory-continuity.md\n",
      preexisting: [],
    })
    expect(removal.paths).toEqual([".factory-continuity.md"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a pass ships the file it created, and leaves a file that was already there", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-own-"))
  try {
    const status = "?? packages/domain/src/project-form/name.ts\n"
    const own = await selectShipPaths({ id: "ws", home, status, preexisting: [] })
    expect(own.paths).toEqual(["packages/domain/src/project-form/name.ts"])
    // The same file was on disk before the pass started: it is not this pass's work.
    const before = await selectShipPaths({
      id: "ws",
      home,
      status,
      preexisting: ["packages/domain/src/project-form/name.ts"],
    })
    expect(before.paths).toEqual([])
    expect(before.scratch).toEqual(["packages/domain/src/project-form/name.ts"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a new source resolver beside a tracked edit ships with it", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-sibling-"))
  try {
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status:
        " M services/ui/app/routes/projects/components/route.tsx\n?? services/ui/app/routes/projects/components/index.ts\n",
    })
    expect(selected.paths).toEqual([
      "services/ui/app/routes/projects/components/route.tsx",
      "services/ui/app/routes/projects/components/index.ts",
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a contract's directory and brace shorthand cover implied sibling files", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-implied-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-2",
        kind: "task",
        at: clock.iso(),
        payload: {
          task: "WRITE CONTRACT: `services/ui/app/components/StatusPill/{index,parts}.tsx`",
        },
        status: "pending",
      },
    })
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status:
        "?? services/ui/app/components/StatusPill/index.tsx\n?? services/ui/app/components/StatusPill/parts.test.tsx\n?? services/ui/app/components/StatusPill/context.tsx\n?? __probe.mjs\n",
    })
    expect(selected.paths).toEqual([
      "services/ui/app/components/StatusPill/index.tsx",
      "services/ui/app/components/StatusPill/parts.test.tsx",
      "services/ui/app/components/StatusPill/context.tsx",
    ])
    expect(selected.scratch).toEqual(["__probe.mjs"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a test in the package test directory ships for a named source file", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-test-dir-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-3",
        kind: "task",
        at: clock.iso(),
        payload: { task: "Write packages/board/src/factory/limit.ts" },
        status: "pending",
      },
    })
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status: "?? packages/board/src/factory/limit.ts\n?? packages/board/test/limit.test.ts\n",
    })
    expect(selected.paths).toEqual([
      "packages/board/src/factory/limit.ts",
      "packages/board/test/limit.test.ts",
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a test ships when its tracked source exists even if the contract did not name it", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-ship-tracked-test-"))
  const home = join(root, "home")
  const repo = join(root, "repo")
  try {
    mkdirSync(join(repo, "packages/board/src/factory"), { recursive: true })
    mkdirSync(join(repo, "packages/board/test"), { recursive: true })
    writeFileSync(join(repo, "packages/board/src/factory/limit.ts"), "export {}\n")
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo })
    execFileSync("git", ["-C", repo, "add", "."], { encoding: "utf8" })
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-qm", "init"],
      { encoding: "utf8" },
    )
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-4",
        kind: "task",
        at: clock.iso(),
        payload: { task: "implement the limiter" },
        status: "pending",
      },
    })
    const selected = await selectShipPaths({
      id: "ws",
      home,
      repository: repo,
      status: "?? packages/board/test/limit.test.ts\n",
    })
    expect(selected.paths).toEqual(["packages/board/test/limit.test.ts"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a new test ships even when no event names it and nothing beside it is tracked", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-test-"))
  try {
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status:
        "?? packages/board/test/factory-routes.tear.ts\n?? packages/protocol/src/factory-formats.pbt.ts\n?? __probe.mjs\n",
    })
    expect(selected.paths).toEqual([
      "packages/board/test/factory-routes.tear.ts",
      "packages/protocol/src/factory-formats.pbt.ts",
    ])
    expect(selected.scratch).toEqual(["__probe.mjs"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
