import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { runningPass } from "../src/factory/kernel.ts"

const record = {
  version: 1,
  id: "w",
  project: "P",
  label: "l",
  repo: "o/r",
  path: "/tmp",
  branch: "b",
  head: "0".repeat(40),
  base: "main",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
  diverged: false,
  phase: "build",
  deps: [],
  lease: { holder: "h", generation: 1 },
  cursors: { github: "", linear: "" },
  budgets: { passesPerPhase: 5, wallMinutesPerPass: 25, tokensPerDay: 0, roundsOfChanges: 2 },
  autonomy: [],
  desk: [],
  checkpoint: { sha: "0".repeat(40), ref: "r", at: "2026-12-09T00:00:00.000Z", pushed: false },
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
}

test("a running receipt older than the wall budget is not a running pass", async () => {
  const home = await mkdtemp(join(tmpdir(), "stale-pass-"))
  await mkdir(join(home, "workstreams", "w.receipts"), { recursive: true })
  await writeFile(join(home, "workstreams", "w.json"), JSON.stringify(record))
  const stale = new Date(Date.now() - 40 * 60_000).toISOString()
  // The pid is alive — it is this test's own process, exactly as the receipt names the runner.
  await writeFile(
    join(home, "workstreams", "w.receipts", "0001.json"),
    JSON.stringify({
      workstream: "w",
      pass: 1,
      at: stale,
      status: "running",
      phase: "build",
      events: [],
      pid: process.pid,
    }),
  )
  expect(await runningPass({ id: "w", home })).toBeUndefined()
  const fresh = new Date().toISOString()
  await writeFile(
    join(home, "workstreams", "w.receipts", "0002.json"),
    JSON.stringify({
      workstream: "w",
      pass: 2,
      at: fresh,
      status: "running",
      phase: "build",
      events: [],
      pid: process.pid,
    }),
  )
  expect(await runningPass({ id: "w", home })).toBe(2)
  await rm(home, { recursive: true, force: true })
})
