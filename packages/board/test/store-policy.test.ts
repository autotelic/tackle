import { expect, test } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  OPERATOR_OWNED,
  PASS_OWNED,
  readWorkstream,
  writeWorkstream,
} from "../src/factory/store.ts"

const record = (over: Record<string, unknown> = {}) => ({
  version: 1 as const,
  id: "ws",
  project: "P",
  label: "l",
  repo: "o/r",
  path: "/tmp/ws",
  branch: "b",
  head: "0".repeat(40),
  base: "develop",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
  diverged: false,
  phase: "build" as const,
  deps: [],
  lease: { holder: "h", generation: 1 },
  cursors: { github: "", linear: "" },
  budgets: { passesPerPhase: 5, wallMinutesPerPass: 25, tokensPerDay: 0, roundsOfChanges: 2 },
  autonomy: [],
  desk: [],
  checkpoint: { sha: "0".repeat(40), ref: "r", at: "2026-12-02T00:00:00.000Z", pushed: false },
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  ...over,
})

/** A valid value for each operator control, so the loop can set it mid-pass and look for it. */
const FIXTURES: Record<string, unknown> = {
  budgets: { passesPerPhase: 9, wallMinutesPerPass: 40, tokensPerDay: 1, roundsOfChanges: 4 },
  room: { id: "r1", root: "/tmp/room" },
  bench: { id: "b1", backend: "local", arch: "arm64", hostPort: 21000 },
  generation: "gen-1",
  fixture: { port: 3000, probe: "true" },
  ports: { ui: 21004, rest: 21005, db: 21006, proxy: 21007 },
  desk: [],
  notify: { session: "01a223e2", outcomes: ["done", "blocked"], transport: "intercom" },
  phase: "land",
  cursors: { github: "2026-12-02T00:00:00.000Z", linear: "2026-12-02T00:00:00.000Z" },
  conventions: { path: "AGENTS.md", sha: "1".repeat(40), at: "2026-12-02T00:00:00.000Z" },
  autonomy: ["land"],
  schedulingPriority: "high",
  protectedPaths: ["secrets/**"],
  ignore: { kind: "linear:issue:*", reason: "echo", by: "chief", at: "2026-12-02T00:00:00.000Z" },
  strictDirty: true,
  worker: "/host/worker.sh",
  linearProjectId: "P-AUT-128",
  linearUrl: "https://linear.app/x",
  deps: ["other"],
}

/** Controls whose schema shape belongs to another decoder; the list covers them, not the loop. */
const NOT_EXERCISED = new Set(["gates", "readiness"])

test("a writer that can erase a policy it never read: every operator key has a fixture", () => {
  // The bug was a list, not a mechanism: `ignore`, `strictDirty`, `worker`, the Linear link and
  // `deps` were simply absent from the merge. A field added to OPERATOR_OWNED without a fixture
  // fails this test instead of vanishing during a pass.
  const covered = new Set([...Object.keys(FIXTURES), ...NOT_EXERCISED])
  const owned: ReadonlyArray<string> = [...OPERATOR_OWNED, ...PASS_OWNED]
  expect(owned.filter((key) => !covered.has(key))).toEqual([])
  expect([...covered].filter((key) => !owned.includes(key))).toEqual([])
})

test("a pass cannot write its stale copy over any operator control", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-store-"))
  try {
    for (const [key, value] of Object.entries(FIXTURES)) {
      await writeWorkstream({ record: record(), home })
      // The operator sets the control while a pass runs.
      await writeWorkstream({
        record: record({
          [key]: value,
          updatedAt: "2026-12-02T00:06:00.000Z",
        }),
        home,
        control: true,
      })
      // The pass finishes with a copy read BEFORE the policy was set, and stamps a NEWER clock:
      // the exact shape that un-set strictDirty 90 seconds after it was armed.
      const passCopy = record({ head: "1".repeat(40), updatedAt: "2026-12-02T00:09:00.000Z" })
      await writeWorkstream({ record: passCopy, home })
      const after = await readWorkstream({ id: "ws", home })
      const passOwned = (PASS_OWNED as ReadonlyArray<string>).includes(key)
      if (passOwned && key !== "ports")
        // A pass owns these: a copy with a newer clock wins (it blocks, it unblocks). `ports` is the
        // exception inside the list — allocated once, never erased by a pass.
        expect(after?.[key as keyof typeof after], key).toEqual(
          passCopy[key as keyof typeof passCopy],
        )
      else expect(after?.[key as keyof typeof after], key).toEqual(value)
      expect(after?.head, key).toBe("1".repeat(40))
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
