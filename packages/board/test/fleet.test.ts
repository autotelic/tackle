import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { fleetJson, fleetView, lastRateLimitOf, renderFleet } from "../src/factory/fleet.ts"
import { receiptsDir } from "../src/factory/kernel.ts"
import { workstreamDir } from "../src/factory/store.ts"
import type { Usage } from "../src/factory/usage.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/* oxlint-disable plumb/prefer-property-tests -- fixed scratch receipt fixtures. */

const scratch = (): string => mkdtempSync(join(tmpdir(), "factory-fleet-"))

const writeReceipt = (input: {
  readonly home: string
  readonly id: string
  readonly pass: number
  readonly body: unknown
}): void => {
  const dir = receiptsDir({ id: input.id, home: input.home })
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, String(input.pass).padStart(4, "0") + ".json"),
    JSON.stringify(input.body) + "\n",
  )
}

const emptyMeters: Usage = { rolling: null, weekly: null, monthly: null }

test("the last 429 is the newest rate-limited receipt, expired or not", async () => {
  const home = scratch()
  await mkdir(workstreamDir(home), { recursive: true })
  writeReceipt({
    home,
    id: "fleet-a",
    pass: 1,
    body: {
      workstream: "fleet-a",
      pass: 1,
      at: clock.iso(3600000),
      status: "rate-limited",
      rateLimited: {
        until: clock.iso(7200000),
        window: "rolling",
        status: "exhausted",
        percent: 100,
      },
    },
  })
  writeReceipt({
    home,
    id: "fleet-a",
    pass: 2,
    body: {
      workstream: "fleet-a",
      pass: 2,
      at: clock.iso(10800000),
      status: "rate-limited",
      rateLimited: {
        until: clock.iso(14400000),
        window: "weekly",
        status: "exhausted",
        percent: 100,
      },
    },
  })
  writeReceipt({
    home,
    id: "fleet-a",
    pass: 3,
    body: { workstream: "fleet-a", pass: 3, at: clock.iso(18000000), status: "done" },
  })
  const limit = await lastRateLimitOf({ id: "fleet-a", home })
  expect(limit?.window).toBe("weekly")
  expect(limit?.until).toBe(clock.iso(14400000))
})

test("a workstream never throttled has no 429 entry", async () => {
  const home = scratch()
  await mkdir(workstreamDir(home), { recursive: true })
  expect(await lastRateLimitOf({ id: "fleet-b", home })).toBeNull()
})

test("the view of an empty home is empty, not an error", async () => {
  const home = scratch()
  const view = await fleetView({
    home,
    readUsageImpl: async () => ({ usage: emptyMeters, error: "no key" }),
  })
  expect(view.active).toEqual([])
  expect(view.queued).toEqual([])
  expect(view.lastRateLimit).toEqual({})
  expect(view.slots).toEqual({ held: 0, limit: view.slots.limit })
  expect(view.metersError).toBe("no key")
})

test("the text view and the JSON document agree on the same reading", () => {
  const view = {
    active: [{ workstream: "fleet-a", pass: 4, since: clock.iso(3600000) }],
    slots: { held: 1, limit: 2 },
    queued: [{ workstream: "fleet-b", pending: 3, oldest: clock.iso() }],
    meters: {
      rolling: { status: "ok", percent: 42, resetsAt: clock.iso(21600000) },
      weekly: null,
      monthly: null,
    },
    metersError: null,
    lastRateLimit: {
      "fleet-b": {
        until: clock.iso(14400000),
        window: "weekly" as const,
        status: "exhausted",
        percent: 100,
      },
    },
    observations: [],
    holds: [],
    humanLane: null,
  }
  const text = renderFleet(view)
  expect(text).toContain("active 1 of 2 slots")
  expect(text).toContain("fleet-b")
  expect(text).toContain("42%")
  expect(text).toContain("weekly")
  const json = JSON.parse(fleetJson(view)) as Record<string, unknown>
  expect(json.active).toEqual(view.active)
  expect(json.queued).toEqual(view.queued)
  expect(json.lastRateLimit).toEqual(view.lastRateLimit)
  expect(json.meters).toEqual(view.meters)
})
