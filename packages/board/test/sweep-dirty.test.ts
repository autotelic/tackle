import { expect, test } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sweepDirty, sweepFile, sweepRefusal } from "../src/factory/sweep.ts"

/** A repo with one untracked file, a strict workstream, and the receipt that names (or does not). */
const fixture = (named: ReadonlyArray<string>) => {
  const root = mkdtempSync(join(tmpdir(), "factory-sweep-"))
  const home = join(root, "home")
  const repo = join(root, "repo")
  const file = "packages/domain/src/permissions/policy.ts"
  mkdirSync(join(home, "workstreams", "ws.receipts"), { recursive: true })
  mkdirSync(join(repo, "packages/domain/src/permissions"), { recursive: true })
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo })
  writeFileSync(join(repo, file), "export const a = 1\n")
  execFileSync("git", ["-C", repo, "add", "."])
  execFileSync(
    "git",
    ["-C", repo, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-qm", "init"],
    { encoding: "utf8" },
  )
  // A tracked modification: tracked paths always ship, so the refusal is reached and the
  // receipt is what decides whether it is explained.
  writeFileSync(join(repo, file), "export const a = 2\n")
  writeFileSync(
    join(home, "workstreams", "ws.json"),
    JSON.stringify({
      version: 1,
      id: "ws",
      project: "P",
      label: "l",
      repo: "o/r",
      path: repo,
      branch: "main",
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
      strictDirty: true,
      checkpoint: { sha: "0".repeat(40), ref: "r", at: "2026-12-02T00:00:00.000Z", pushed: false },
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    }) + "\n",
  )
  writeFileSync(
    join(home, "workstreams", "ws.receipts", "0001.json"),
    JSON.stringify({
      workstream: "ws",
      pass: 1,
      at: "2026-12-02T00:00:00.000Z",
      status: "done",
      phase: "build",
      events: [],
      filesTouched: named,
      checkpoint: "0".repeat(40),
      exit: 0,
    }) + "\n",
  )
  return { root, home, repo, file }
}

test("a blocked workstream with litter records why nothing was swept", async () => {
  // enterprise-1854's probe: the guard held, but `sweep` stayed null, so from outside the
  // daemon a blocked tree with litter looked like a tree nobody had looked at.
  const f = fixture([])
  try {
    const record = JSON.parse(readFileSync(join(f.home, "workstreams", "ws.json"), "utf8"))
    writeFileSync(
      join(f.home, "workstreams", "ws.json"),
      JSON.stringify({ ...record, phase: "blocked" }),
    )
    const result = await sweepDirty({ id: "ws", at: "2026-12-02T01:00:00.000Z", home: f.home })
    expect(result.ok).toBe(true)
    const note = JSON.parse(readFileSync(sweepFile({ id: "ws", home: f.home }), "utf8"))
    expect(note.reason).toContain("blocked")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("a file the newest receipt names is not refused", async () => {
  // The case that failed in production: the receipt named the path, the sweeper read one past it.
  const f = fixture(["packages/domain/src/permissions/policy.ts"])
  try {
    const result = await sweepDirty({ id: "ws", at: "2026-12-02T01:00:00.000Z", home: f.home })
    expect(result.ok).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(existsSync(sweepFile({ id: "ws", home: f.home }))).toBe(false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("a file no receipt names is refused, and the reason names the receipt it read", async () => {
  const f = fixture([])
  try {
    const result = await sweepDirty({ id: "ws", at: "2026-12-02T01:00:00.000Z", home: f.home })
    const note = JSON.parse(readFileSync(sweepFile({ id: "ws", home: f.home }), "utf8"))
    expect(note.reason).toContain("relative to receipt 0001")
    expect(result.ok).toBe(true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("the refusal names the receipt it read, so a false one is checkable", () => {
  const reason = sweepRefusal({
    phase: "build",
    strict: true,
    allowDirty: false,
    unexplained: ["a.ts"],
    prior: 473,
  })
  expect(reason).toContain("relative to receipt 0473")
})
