import { expect, test } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stagedConflict } from "../src/factory/commit.ts"

/** A repo with one file staged; `content` decides whether it is conflicted. */
const staged = (content: string) => {
  const root = mkdtempSync(join(tmpdir(), "factory-conflict-"))
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root })
  writeFileSync(join(root, "policy.test.ts"), content)
  execFileSync("git", ["-C", root, "add", "."])
  return root
}

test("a staged conflict marker is named, and a clean stage is not", () => {
  // The sweeper shipped these into a test file once; the false red CI cost a night.
  const conflicted = staged("<<<<<<< HEAD\nconst a = 1\n=======\nconst a = 2\n>>>>>>> feature\n")
  try {
    expect(stagedConflict(conflicted)).toEqual(["policy.test.ts"])
  } finally {
    rmSync(conflicted, { recursive: true, force: true })
  }
  const clean = staged("const a = 1\n")
  try {
    expect(stagedConflict(clean)).toEqual([])
  } finally {
    rmSync(clean, { recursive: true, force: true })
  }
})
