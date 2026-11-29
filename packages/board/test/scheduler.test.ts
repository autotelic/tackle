import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  choosePass,
  cooldownMs,
  DEFAULT_COOLDOWN_MS,
  recordPassStart,
  readScheduleState,
  type SchedulerWorkstream,
} from "../src/factory/scheduler.ts"
import { schedulingPriorityOf } from "../src/factory/store.ts"

/* oxlint-disable plumb/prefer-property-tests -- fixed scratch clocks and workstream fixtures. */

const scratch = (): string => mkdtempSync(join(tmpdir(), "factory-scheduler-"))

const at = (seconds: number): string => new Date(seconds * 1000).toISOString()

const stream = (input: {
  readonly id: string
  readonly priority: "normal" | "high"
  readonly events: ReadonlyArray<{
    readonly id: string
    readonly seconds: number
    readonly kind?: string
  }>
  readonly phase?: string
  readonly running?: boolean
}): SchedulerWorkstream => ({
  id: input.id,
  priority: input.priority,
  phase: input.phase ?? "build",
  ...(input.running === true ? { running: true } : {}),
  pending: input.events.map((event) => ({
    id: event.id,
    at: at(event.seconds),
    kind: event.kind ?? "task",
    payload: { task: event.id },
  })),
})

test("a large queue cannot starve a small one indefinitely", () => {
  const large = (): SchedulerWorkstream =>
    stream({
      id: "large",
      priority: "normal",
      // Ten events, every one older than the small queue's single event.
      events: Array.from({ length: 10 }, (_, index) => ({
        id: "large-" + index,
        seconds: index,
      })),
    })
  const small = (): SchedulerWorkstream =>
    stream({ id: "small", priority: "normal", events: [{ id: "small-0", seconds: 30 }] })
  const queues: Array<SchedulerWorkstream> = [large(), small()]
  const lastStarted: Record<string, string> = {}
  const served: Array<string> = []
  const consume = (id: string, eventId: string): void => {
    const index = queues.findIndex((queue) => queue.id === id)
    const queue = queues[index] as SchedulerWorkstream
    queues[index] = {
      ...queue,
      pending: queue.pending.filter((event) => event.id !== eventId),
    }
  }
  // A tick every 10s for five minutes of cooldown-bounded starts.
  for (let second = 60; second <= 360; second += 10) {
    const choice = choosePass({
      workstreams: queues,
      now: second * 1000,
      lastStarted,
      cooldownMs: 60_000,
      slots: { held: 0, limit: 2 },
    })
    if (choice === null) continue
    served.push(choice.workstream)
    lastStarted[choice.workstream] = at(second)
    consume(choice.workstream, choice.event.id)
  }
  // The single small event is served despite the larger queue holding older work.
  expect(served).toContain("small")
})

test("a running workstream does not keep an idle slot from a queued one", () => {
  const running = stream({
    id: "running",
    priority: "high",
    events: [{ id: "old", seconds: 0 }],
    running: true,
  })
  const queued = stream({
    id: "queued",
    priority: "normal",
    events: [{ id: "new", seconds: 30 }],
  })
  const choice = choosePass({
    workstreams: [running, queued],
    now: 60_000,
    lastStarted: {},
    slots: { held: 1, limit: 2 },
  })
  expect(choice?.workstream).toBe("queued")
})

test("a report-only workstream is not dispatched", () => {
  const reported = stream({
    id: "reported",
    priority: "high",
    events: [{ id: "report-1", seconds: 0, kind: "report" }],
  })
  const choice = choosePass({
    workstreams: [reported],
    now: 1200 * 1000,
    lastStarted: {},
    slots: { held: 0, limit: 2 },
  })
  expect(choice).toBeNull()
})

test("a long-waiting normal event outranks a steady high-priority feed", () => {
  const high = stream({
    id: "high",
    priority: "high",
    events: [{ id: "high-0", seconds: 601 }],
  })
  const normal = stream({
    id: "normal",
    priority: "normal",
    events: [{ id: "normal-0", seconds: 0 }],
  })
  const choice = choosePass({
    workstreams: [high, normal],
    now: 1200 * 1000,
    lastStarted: {},
    slots: { held: 0, limit: 2 },
  })
  expect(choice?.workstream).toBe("normal")
})

test("a high-priority parent is scheduled before an older normal child", () => {
  const parent = stream({
    id: "parent",
    priority: "high",
    events: [{ id: "parent-0", seconds: 200 }],
  })
  const child = stream({
    id: "child",
    priority: "normal",
    events: [{ id: "child-0", seconds: 100 }],
  })
  const choice = choosePass({
    workstreams: [child, parent],
    now: 300 * 1000,
    lastStarted: {},
    cooldownMs: 0,
    slots: { held: 0, limit: 2 },
  })
  expect(choice?.workstream).toBe("parent")
})

test("one workstream gets at most one pass per cooldown", () => {
  const queue = stream({
    id: "solo",
    priority: "normal",
    events: [
      { id: "solo-0", seconds: 0 },
      { id: "solo-1", seconds: 1 },
      { id: "solo-2", seconds: 2 },
    ],
  })
  const lastStarted: Record<string, string> = {}
  const started: Array<number> = []
  for (let second = 0; second <= 120; second += 10) {
    const choice = choosePass({
      workstreams: [queue],
      now: second * 1000,
      lastStarted,
      cooldownMs: 60_000,
      slots: { held: 0, limit: 2 },
    })
    if (choice === null) continue
    started.push(second)
    lastStarted[choice.workstream] = at(second)
  }
  expect(started).toEqual([0, 60, 120])
})

test("the fleet limit and a persisted cooldown gate the next start", async () => {
  const home = scratch()
  const queue = stream({
    id: "solo",
    priority: "normal",
    events: [{ id: "solo-0", seconds: 0 }],
  })
  expect(
    choosePass({
      workstreams: [queue],
      now: 10_000,
      lastStarted: {},
      cooldownMs: 60_000,
      slots: { held: 2, limit: 2 },
    }),
  ).toBeNull()
  await recordPassStart({ id: "solo", at: at(10), home })
  const state = await readScheduleState({ home })
  expect(state.lastStarted.solo).toBe(at(10))
  expect(
    choosePass({
      workstreams: [queue],
      now: 20_000,
      lastStarted: state.lastStarted,
      cooldownMs: 60_000,
    }),
  ).toBeNull()
  expect(
    choosePass({
      workstreams: [queue],
      now: 80_000,
      lastStarted: state.lastStarted,
      cooldownMs: 60_000,
    })?.workstream,
  ).toBe("solo")
})

test("an unwritten schedulingPriority reads as normal", () => {
  expect(schedulingPriorityOf({})).toBe("normal")
  expect(schedulingPriorityOf({ schedulingPriority: "high" })).toBe("high")
})

test("a malformed cooldown falls back to the default", () => {
  expect(cooldownMs({})).toBe(DEFAULT_COOLDOWN_MS)
  expect(cooldownMs({ FACTORY_COOLDOWN_MS: "nope" })).toBe(DEFAULT_COOLDOWN_MS)
  expect(cooldownMs({ FACTORY_COOLDOWN_MS: "0" })).toBe(0)
})
