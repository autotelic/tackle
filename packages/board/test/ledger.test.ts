import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  coalesceNotice,
  humanLaneHold,
  latestUsage,
  ledgerHolds,
  observeUsage,
  passCostFrom,
  readLedger,
  recordObservation,
  type RateLimitObservation,
} from "../src/factory/ledger.ts"
import { choosePass, type SchedulerWorkstream } from "../src/factory/scheduler.ts"
import type { Usage, UsageResult } from "../src/factory/usage.ts"

/* oxlint-disable plumb/prefer-property-tests -- fixed ledger fixtures and scratch clocks. */

const scratch = (): string => mkdtempSync(join(tmpdir(), "factory-ledger-"))

const fixture = (percent: number, resetsAt = "2026-03-02T04:00:00.000Z"): UsageResult => ({
  usage: {
    rolling: { status: "ok", percent, resetsAt },
    weekly: { status: "ok", percent: 10, resetsAt: "2026-03-08T00:00:00.000Z" },
    monthly: { status: "ok", percent: 5, resetsAt: "2026-04-01T00:00:00.000Z" },
  },
  error: null,
})

const observation = (input: {
  readonly at: string
  readonly workstream?: string
  readonly percent: number
  readonly resetsAt?: string
  readonly source?: "429" | "usage"
}): RateLimitObservation =>
  observeUsage({
    at: input.at,
    workstream: input.workstream ?? "fleet-a",
    result: fixture(input.percent, input.resetsAt),
    source: input.source ?? "usage",
  })

const noMeters: Usage = { rolling: null, weekly: null, monthly: null }

const stream = (id: string): SchedulerWorkstream => ({
  id,
  priority: "normal",
  phase: "build",
  pending: [
    {
      id: id + "-0",
      at: "2026-03-02T00:00:00.000Z",
      kind: "task",
      payload: { task: "work" },
    },
  ],
})

test("an observation keeps the windows, the reset, and its source", () => {
  const observed = observation({ at: "2026-03-02T01:00:00.000Z", percent: 100 })
  expect(observed.rolling).toBe(100)
  expect(observed.provider).toBe("opencode-go")
  expect(observed.resetsAt).toBe("2026-03-02T04:00:00.000Z")
  expect(observed.source).toBe("usage")
  expect(passCostFrom({ OPENCODE_ALLOWANCE: "0.42" })).toBe(0.42)
  expect(passCostFrom({ OPENCODE_ALLOWANCE: "nope" })).toBeNull()
  expect(
    observeUsage({
      at: "2026-03-02T01:00:00.000Z",
      workstream: "fleet-a",
      result: { usage: noMeters, error: "usage request failed: 429" },
      source: "429",
      retryAfter: "2026-03-02T05:00:00.000Z",
    }).resetsAt,
  ).toBe("2026-03-02T05:00:00.000Z")
})

test("the ledger writes centrally and survives a malformed file", async () => {
  const home = scratch()
  await recordObservation({
    home,
    observation: observation({ at: "2026-03-02T01:00:00.000Z", percent: 100, source: "429" }),
  })
  const ledger = await readLedger({ home })
  expect(ledger.observations).toHaveLength(1)
  expect(latestUsage(ledger)?.rolling?.percent).toBe(100)
  expect(await readLedger({ home: join(home, "missing") })).toEqual({ observations: [] })
})

test("a rate-limited workstream is not dispatched before resetsAt", () => {
  const holds = ledgerHolds({
    ledger: {
      observations: [
        observation({
          at: "2026-03-02T01:00:00.000Z",
          percent: 100,
          source: "429",
          resetsAt: "2026-03-02T04:00:00.000Z",
        }),
      ],
    },
    now: Date.parse("2026-03-02T02:00:00.000Z"),
  })
  expect(holds).toHaveLength(1)
  const choice = choosePass({
    workstreams: [stream("fleet-a")],
    now: Date.parse("2026-03-02T02:00:00.000Z"),
    lastStarted: {},
    cooldownMs: 0,
    holds,
  })
  expect(choice).toBeNull()
})

test("the same workstream resumes after resetsAt", () => {
  const ledger = {
    observations: [
      observation({
        at: "2026-03-02T01:00:00.000Z",
        percent: 100,
        source: "429",
        resetsAt: "2026-03-02T04:00:00.000Z",
      }),
    ],
  }
  const now = Date.parse("2026-03-02T04:00:01.000Z")
  expect(ledgerHolds({ ledger, now })).toEqual([])
  const choice = choosePass({
    workstreams: [stream("fleet-a")],
    now,
    lastStarted: {},
    cooldownMs: 0,
    holds: ledgerHolds({ ledger, now }),
  })
  expect(choice?.workstream).toBe("fleet-a")
})

test("the human-chat reservation holds the last 20% of the rolling window", () => {
  const usage: Usage = {
    rolling: { status: "ok", percent: 80, resetsAt: "2026-03-02T04:00:00.000Z" },
    weekly: { status: "ok", percent: 10, resetsAt: "2026-03-08T00:00:00.000Z" },
    monthly: null,
  }
  expect(humanLaneHold(usage)?.window).toBe("rolling")
  expect(
    choosePass({
      workstreams: [stream("fleet-a")],
      now: Date.parse("2026-03-02T02:00:00.000Z"),
      lastStarted: {},
      cooldownMs: 0,
      usage,
    }),
  ).toBeNull()
  // Below both ceilings the same queue dispatches: the reservation is a floor, not a stop.
  expect(
    choosePass({
      workstreams: [stream("fleet-a")],
      now: Date.parse("2026-03-02T02:00:00.000Z"),
      lastStarted: {},
      cooldownMs: 0,
      usage: {
        ...usage,
        rolling: { status: "ok", percent: 69, resetsAt: "2026-03-02T04:00:00.000Z" },
      },
    })?.workstream,
  ).toBe("fleet-a")
})

test("one notice per outcome and window", () => {
  const first = observation({ at: "2026-03-02T01:00:00.000Z", percent: 100 })
  const decision = coalesceNotice({ observation: first, notice: { sent: {} } })
  expect(decision.send).toBe(true)
  const repeat = coalesceNotice({
    observation: { ...first, at: "2026-03-02T01:01:00.000Z" },
    notice: { sent: { [decision.key]: first.at } },
  })
  expect(repeat.send).toBe(false)
})
