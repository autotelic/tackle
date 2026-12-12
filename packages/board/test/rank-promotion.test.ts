import { expect, test } from "vitest"
import { effectiveRank, priorityRank } from "../src/factory/scheduler.ts"

test("starvation promotes one class, so a pinned critical stream cannot be out-aged", () => {
  expect(priorityRank("critical")).toBe(0)
  expect(priorityRank("high")).toBe(1)
  expect(priorityRank("normal")).toBe(2)
  expect(effectiveRank({ priority: "normal", starved: true })).toBe(1)
  expect(effectiveRank({ priority: "high", starved: false })).toBe(1)
  expect(effectiveRank({ priority: "high", starved: true })).toBe(0)
  expect(effectiveRank({ priority: "critical", starved: false })).toBe(0)
  expect(effectiveRank({ priority: "critical", starved: true })).toBe(0)
})
