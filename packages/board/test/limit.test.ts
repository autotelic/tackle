import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { adopt } from "../src/factory/adopt.ts"
import { appendEvent, readEvents } from "../src/factory/events.ts"
import { passesUsed, runPass } from "../src/factory/kernel.ts"
import {
  acquireFleetSlot,
  DEFAULT_FLEET_LIMIT,
  fleetLimit,
  fleetUsage,
  meterExhausted,
  rateLimitFrom,
  rateLimitOf,
  releaseFleetSlot,
} from "../src/factory/limit.ts"
import type { Usage, UsageResult } from "../src/factory/usage.ts"

/* oxlint-disable plumb/prefer-property-tests -- fixed scratch fleet and meter fixtures. */

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const scratch = (): string => mkdtempSync(join(tmpdir(), "factory-limit-"))

const emptyMeters: Usage = { rolling: null, weekly: null, monthly: null }

test("one fleet limit blocks the third pass and reopens on release", async () => {
  const home = scratch()
  const first = await acquireFleetSlot({ home, limit: 2, pid: process.pid })
  const second = await acquireFleetSlot({ home, limit: 2, pid: process.pid })
  expect(first).not.toBeNull()
  expect(second).not.toBeNull()
  expect(await acquireFleetSlot({ home, limit: 2, pid: process.pid })).toBeNull()
  expect(await fleetUsage({ home, limit: 2 })).toEqual({ held: 2, limit: 2 })

  await releaseFleetSlot(first as NonNullable<typeof first>)
  const third = await acquireFleetSlot({ home, limit: 2, pid: process.pid })
  expect(third).not.toBeNull()
  await releaseFleetSlot(second as NonNullable<typeof second>)
  await releaseFleetSlot(third as NonNullable<typeof third>)
  expect(await fleetUsage({ home, limit: 2 })).toEqual({ held: 0, limit: 2 })
})

test("a dead holder's slot is reclaimed, not waited out", async () => {
  const home = scratch()
  const dead = await acquireFleetSlot({ home, limit: 1, pid: 999_999 })
  expect(dead).not.toBeNull()
  const reclaimed = await acquireFleetSlot({ home, limit: 1, pid: process.pid })
  expect(reclaimed).not.toBeNull()
  await releaseFleetSlot(reclaimed as NonNullable<typeof reclaimed>)
})

test("the fleet limit is configurable and a malformed value is the default", () => {
  expect(fleetLimit({})).toBe(DEFAULT_FLEET_LIMIT)
  expect(fleetLimit({ FACTORY_FLEET_LIMIT: "4" })).toBe(4)
  expect(fleetLimit({ FACTORY_FLEET_LIMIT: "0" })).toBe(DEFAULT_FLEET_LIMIT)
  expect(fleetLimit({ FACTORY_FLEET_LIMIT: "many" })).toBe(DEFAULT_FLEET_LIMIT)
})

test("an exhausted meter names its reset; an undated one backs off", () => {
  const reset = "2026-11-29T00:00:00.000Z"
  const now = Date.parse("2026-11-28T00:00:00.000Z")
  expect(
    rateLimitOf({
      usage: {
        ...emptyMeters,
        monthly: { status: "rate_limited", percent: 100, resetsAt: reset },
      },
      now,
    }),
  ).toEqual({ until: reset, window: "monthly", status: "rate_limited", percent: 100 })

  const backoff = rateLimitOf({
    usage: { ...emptyMeters, rolling: { status: "ok", percent: 100, resetsAt: "" } },
    now,
    backoffMs: 60_000,
  })
  expect(backoff).not.toBeNull()
  const wait = Date.parse((backoff as NonNullable<typeof backoff>).until) - now
  expect(wait).toBeGreaterThanOrEqual(30_000)
  expect(wait).toBeLessThanOrEqual(90_000)

  expect(meterExhausted(null)).toBe(false)
  expect(rateLimitOf({ usage: emptyMeters, now })).toBeNull()
})

test("an exhausted meter keeps the event pending and charges no pass", async () => {
  const root = scratch()
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "factory@example.test")
  git(repo, "config", "user.name", "Factory Test")
  writeFileSync(join(repo, "README.md"), "base\n")
  git(repo, "add", "README.md")
  git(repo, "commit", "-q", "-m", "init")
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
      'printf \'{"number":%s,"headRefName":"%s","headRefOid":"%s","baseRefName":"main","baseRefOid":"%s","url":"https://github.com/acme/app/pull/%s"}\' "$3" "$branch" "$head" "$(git rev-parse main)" "$3"',
      "",
    ].join("\n"),
  )
  chmodSync(gh, 0o755)
  process.env.GH_BIN = gh

  const home = join(root, "home")
  const adopted = await adopt({
    path: repo,
    project: "FLEET",
    delivery: "pr",
    label: "fleet-limiter",
    pr: 7,
    id: "fleet-limiter",
    phase: "build",
    at: "2026-11-29T00:00:00.000Z",
    home,
  })
  expect(adopted.ok).toBe(true)
  await appendEvent({
    id: "fleet-limiter",
    home,
    event: {
      id: "task-1",
      kind: "task",
      at: "2026-11-29T00:00:01.000Z",
      payload: { task: "one small ticket" },
      status: "pending",
    },
  })

  let reads = 0
  const exhausted: UsageResult = {
    usage: {
      ...emptyMeters,
      weekly: { status: "exhausted", percent: 100, resetsAt: "2026-12-02T00:00:00.000Z" },
    },
    error: null,
  }
  const readMeter = async (): Promise<UsageResult> => {
    reads += 1
    return exhausted
  }
  expect(
    rateLimitFrom({ result: exhausted, now: Date.parse("2026-11-29T00:00:02.000Z") }),
  ).not.toBeNull()

  const first = await runPass({
    id: "fleet-limiter",
    worker: "true",
    at: "2026-11-29T00:00:02.000Z",
    home,
    readUsage: readMeter,
  })
  expect(first.ok).toBe(false)
  if (first.ok) throw new Error("an exhausted meter must refuse the pass")
  expect(first.reason).toContain("RateLimited")
  expect(first.receipt?.status).toBe("rate-limited")

  // The event is not consumed and no pass is charged.
  const events = await readEvents({ id: "fleet-limiter", home })
  expect(events.map((event) => event.status)).toEqual(["pending"])
  expect(await passesUsed({ id: "fleet-limiter", home })).toBe(0)

  // Before `until`, the persisted receipt answers: the meters are not read again.
  const second = await runPass({
    id: "fleet-limiter",
    worker: "true",
    at: "2026-11-29T01:00:00.000Z",
    home,
    readUsage: readMeter,
  })
  expect(second.ok).toBe(false)
  expect(reads).toBe(1)
  expect(existsSync(join(home, "fleet"))).toBe(true)
})
