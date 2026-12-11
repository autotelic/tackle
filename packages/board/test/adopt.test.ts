import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { adopt, ensurePullRequestLabel } from "../src/factory/adopt.ts"
import { listWorkstreams } from "../src/factory/store.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/* oxlint-disable plumb/prefer-property-tests -- fixed scratch repositories and one fake gh. */

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const repository = (root: string): string => {
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "factory@example.test")
  git(repo, "config", "user.name", "Factory Test")
  writeFileSync(join(repo, "README.md"), "base\n")
  git(repo, "add", "README.md")
  git(repo, "commit", "-q", "-m", "init")
  git(repo, "remote", "add", "origin", "https://github.com/acme/app.git")
  return repo
}

const fakeGh = (root: string): string => {
  const path = join(root, "gh")
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      "head=$(git rev-parse HEAD)",
      "branch=$(git rev-parse --abbrev-ref HEAD)",
      "pr=$3",
      'printf \'{"number":%s,"headRefName":"%s","headRefOid":"%s","baseRefName":"main","baseRefOid":"%s","url":"https://github.com/acme/app/pull/%s"}\' "$pr" "$branch" "$head" "$(git rev-parse main)" "$pr"',
      "",
    ].join("\n"),
  )
  chmodSync(path, 0o755)
  return path
}

type Overrides = {
  readonly id?: string
  readonly phase?: "reconcile" | "build" | "land"
  readonly delivery?: "pr" | "trunk"
  readonly pr?: number | undefined
  readonly repo?: string
  readonly label?: string
}

const adoptInput = (root: string, path: string, overrides: Overrides = {}) => ({
  path,
  project: "P-AUT-128",
  label: "permissions-overhaul",
  pr: 1862,
  id: "permissions-1862",
  phase: "reconcile" as const,
  at: clock.iso(),
  home: join(root, "home"),
  ...overrides,
})

test("a missing PR label is applied from the workstream record", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-label-"))
  try {
    const repo = repository(root)
    const gh = join(root, "gh-label")
    const log = join(root, "gh-label.log")
    writeFileSync(
      gh,
      [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >> "$GH_LABEL_LOG"',
        'if [ "$1 $2" = "pr view" ]; then',
        'printf \'%s\' \'{"number":1862,"headRefName":"main","headRefOid":"abc","baseRefName":"main","baseRefOid":"abc","url":"https://github.com/acme/app/pull/1862","labels":[]}\'',
        "fi",
      ].join("\n"),
    )
    chmodSync(gh, 0o755)
    process.env.GH_BIN = gh
    process.env.GH_LABEL_LOG = log
    const result = ensurePullRequestLabel({
      repo: "acme/app",
      pr: 1862,
      label: "permissions-overhaul",
      cwd: repo,
    })
    expect(result).toEqual({ ok: true })
    expect(readFileSync(log, "utf8")).toContain(
      "pr edit 1862 --repo acme/app --add-label permissions-overhaul",
    )
  } finally {
    delete process.env.GH_LABEL_LOG
    rmSync(root, { recursive: true, force: true })
  }
})

test("adopts an existing worktree in place and checkpoints dirty work", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    process.env.GH_BIN = fakeGh(root)
    const repo = repository(root)
    writeFileSync(join(repo, "WIP.md"), "uncommitted\n")

    const result = await adopt(adoptInput(root, repo))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.path).toBe(realpathSync(repo))
    expect(result.value.branch).toBe("main")
    expect(result.value.checkpoint.sha).not.toBe(result.value.head)
    expect(existsSync(join(root, "home", "workstreams", "permissions-1862.json"))).toBe(true)
    expect(
      execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }),
    ).toContain("WIP.md")
    expect(
      execFileSync("git", ["-C", repo, "show", result.value.checkpoint.ref + ":WIP.md"], {
        encoding: "utf8",
      }),
    ).toBe("uncommitted\n")
    expect((await listWorkstreams({ home: join(root, "home") }))[0]?.id).toBe("permissions-1862")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("adopts a trunk worktree with no origin remote", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    const repo = repository(root)
    git(repo, "remote", "remove", "origin")
    const result = await adopt(
      adoptInput(root, repo, {
        id: "tackle-factory",
        label: "factory-feedback",
        pr: undefined,
        delivery: "trunk",
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.delivery).toBe("trunk")
    expect(result.value.pr).toBeUndefined()
    expect(result.value.repo).toBe("local/repo")
    expect(result.value.checkpoint.pushed).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("refuses the same path twice and names the owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    process.env.GH_BIN = fakeGh(root)
    const repo = repository(root)
    expect((await adopt(adoptInput(root, repo))).ok).toBe(true)
    const again = await adopt(adoptInput(root, repo, { id: "other" }))
    expect(again.ok).toBe(false)
    if (!again.ok) {
      expect(again.error.step).toBe("collision")
      expect(again.error.detail).toContain("permissions-1862")
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("refuses a second workstream for the same PR", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    process.env.GH_BIN = fakeGh(root)
    const repo = repository(root)
    expect((await adopt(adoptInput(root, repo))).ok).toBe(true)
    const second = join(root, "repo-2")
    git(repo, "worktree", "add", "-b", "feature/other", second, "HEAD")
    const again = await adopt(adoptInput(root, second, { id: "other" }))
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.error.detail).toContain("permissions-1862")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("a checkpoint does not capture a node_modules symlink", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    process.env.GH_BIN = fakeGh(root)
    const repo = repository(root)
    writeFileSync(join(repo, ".gitignore"), "node_modules\n")
    symlinkSync("/tmp/dependency-tree", join(repo, "node_modules"))
    const result = await adopt(adoptInput(root, repo))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const files = execFileSync(
      "git",
      ["-C", repo, "ls-tree", "-r", "--name-only", result.value.checkpoint.sha],
      { encoding: "utf8" },
    )
    expect(files).toContain(".gitignore")
    expect(files).not.toContain("node_modules")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("the record lives outside the governed repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-"))
  try {
    process.env.GH_BIN = fakeGh(root)
    const repo = repository(root)
    const result = await adopt(adoptInput(root, repo))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.path.startsWith(join(root, "home"))).toBe(false)
    expect(
      readFileSync(join(root, "home", "workstreams", "permissions-1862.json"), "utf8"),
    ).toContain('"project": "P-AUT-128"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
