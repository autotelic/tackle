import { expect, test } from "vitest"
import type { Reply } from "@alchemy.run/opencode"
import { usageOf } from "../src/factory/opencode.ts"

/**
 * Fixed transcript slices in the shape OpenCode stores them: one row per step, with
 * `tokens` and `cost` at the top level of each `assistant` message. No model, no bench.
 */
const transcript = (messages: ReadonlyArray<Record<string, unknown>>): Reply["messages"] =>
  messages as unknown as Reply["messages"]

const twoSteps = transcript([
  { id: "u1", type: "user", text: "do the work" },
  {
    id: "a1",
    type: "assistant",
    content: [{ type: "text", text: "first" }],
    finish: "tool-calls",
    cost: 0.0012,
    tokens: { input: 120, output: 30, reasoning: 10, cache: { read: 5, write: 2 } },
  },
  {
    id: "a2",
    type: "assistant",
    content: [{ type: "text", text: "second" }],
    finish: "stop",
    cost: 0.0034,
    tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  { id: "i1", type: "idle" },
])

test("sums usage over a pass's assistant steps", () => {
  const usage = usageOf(twoSteps)
  expect(usage.input).toBe(200)
  expect(usage.output).toBe(50)
  expect(usage.reasoning).toBe(10)
  expect(usage.cacheRead).toBe(5)
  expect(usage.cacheWrite).toBe(2)
  // `SessionOutcome.tokens` is one count, not a per-window breakdown: input + output.
  expect(usage.tokens).toBe(250)
  expect(usage.costUsd).toBeCloseTo(0.0046, 10)
})

test("missing usage contributes zero for its field and never throws", () => {
  const usage = usageOf(
    transcript([
      // An assistant row with neither `tokens` nor `cost` (the live transcript has them).
      { id: "a1", type: "assistant", content: [{ type: "text", text: "no accounting" }] },
      // A partial row: input only, and no cost.
      {
        id: "a2",
        type: "assistant",
        content: [{ type: "text", text: "partial" }],
        tokens: { input: 10 },
      },
    ]),
  )
  expect(usage.tokens).toBe(10)
  expect(usage.input).toBe(10)
  expect(usage.output).toBe(0)
  expect(usage.reasoning).toBe(0)
  expect(usage.cacheRead).toBe(0)
  expect(usage.cacheWrite).toBe(0)
  // One unpriced step makes the whole cost unknown; it is reported as 0, not a partial sum.
  expect(usage.costUsd).toBe(0)
})

test("an empty transcript is zero, not an error", () => {
  expect(usageOf(transcript([]))).toEqual({
    tokens: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
  })
})
