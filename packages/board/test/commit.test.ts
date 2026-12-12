import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { selectShipPaths } from "../src/factory/commit.ts"
import { appendEvent } from "../src/factory/events.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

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
