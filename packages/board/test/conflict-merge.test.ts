import { expect, test } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { committedConflict, stagedConflict } from "../src/factory/commit.ts"

/** A repo where `main` and `feature` both change f.ts, merged and left mid-conflict. */
const conflicted = () => {
  const repo = mkdtempSync(join(tmpdir(), "factory-conflict-merge-"))
  const git = (args: ReadonlyArray<string>) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" })
  const commit = (message: string) => {
    git(["add", "-A"])
    git(["-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-qm", message])
  }
  git(["init", "-q", "-b", "main"])
  writeFileSync(join(repo, "f.ts"), "export const a = 1\n")
  commit("base")
  git(["checkout", "-qb", "feature"])
  writeFileSync(join(repo, "f.ts"), "export const a = 2\n")
  commit("feature")
  git(["checkout", "-q", "main"])
  writeFileSync(join(repo, "f.ts"), "export const a = 3\n")
  commit("main")
  try {
    git(["merge", "feature"])
  } catch (error) {
    void error
  }
  return repo
}

test("a merge mid-conflict is a staged conflict, though git diff shows nothing", () => {
  // The guard fired on a resolved-with-markers file and stayed silent on the likelier case.
  const repo = conflicted()
  try {
    expect(stagedConflict(repo)).toEqual(["f.ts"])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("markers committed at HEAD are found, so a pass refuses to build on them", () => {
  const repo = mkdtempSync(join(tmpdir(), "factory-conflict-committed-"))
  try {
    const git = (args: ReadonlyArray<string>) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" })
    git(["init", "-q", "-b", "main"])
    writeFileSync(
      join(repo, "f.ts"),
      "<<<<<<< HEAD\nconst a = 1\n=======\nconst a = 2\n>>>>>>> feature\n",
    )
    git(["add", "-A"])
    git(["-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-qm", "unfinished merge"])
    expect(committedConflict(repo)).toEqual(["f.ts"])
    // Once the file is fixed on disk, the marker is history; the pass that repairs it must run.
    writeFileSync(join(repo, "f.ts"), "const a = 1\n")
    expect(committedConflict(repo)).toEqual([])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
