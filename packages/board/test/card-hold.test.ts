import { expect, test } from "vitest"
import { ignoredBy } from "../src/factory/watch.ts"

test("a card parks its own event and leaves the rest runnable", () => {
  // The shape the kernel writes: one event id, the card that holds it, and why.
  const record = {
    ignore: {
      kind: "linear:issue:AUT-221",
      reason: "card desk-x (credential): awaiting answer",
      by: "ws",
      at: "2026-12-09T20:39:55.000Z",
    },
  }
  expect(ignoredBy(record, "linear:issue:AUT-221")).toBe(true)
  expect(ignoredBy(record, "linear:issue:AUT-175")).toBe(false)
  expect(ignoredBy(record, "linear:issue:A5")).toBe(false)
})

test("the older whole-stream pattern still suppresses by kind", () => {
  const record = {
    ignore: {
      kinds: ["linear:issue:*"],
      reason: "hand-written",
      by: "u",
      at: "2026-12-09T00:00:00.000Z",
    },
  }
  expect(ignoredBy(record, "linear:issue:AUT-1")).toBe(true)
})
