import { expect, test } from "vitest"
import { ignoredBy, ignoredKind, ignorePatterns } from "../src/factory/watch.ts"

test("an ignore can be a set of exact event ids, so a hold scopes to an event", () => {
  // Nine events waiting on a human must not park eighteen ordinary passes: the hold is a list.
  const record = {
    ignore: { kinds: ["linear:issue:a", "linear:issue:b"], reason: "r", by: "hub", at: "t" },
  }
  expect(ignorePatterns(record)).toEqual(["linear:issue:a", "linear:issue:b"])
  expect(ignoredBy(record, "linear:issue:a")).toBe(true)
  expect(ignoredBy(record, "linear:issue:b")).toBe(true)
  expect(ignoredBy(record, "linear:issue:c")).toBe(false)
})

test("a single pattern keeps the old shape and a prefix still matches", () => {
  const record = { ignore: { kind: "linear:issue:*", reason: "r", by: "hub", at: "t" } }
  expect(ignorePatterns(record)).toEqual(["linear:issue:*"])
  expect(ignoredBy(record, "linear:issue:any-uuid")).toBe(true)
  expect(ignoredKind("linear:issue:a", "linear:issue:a")).toBe(true)
  expect(ignoredBy({}, "linear:issue:a")).toBe(false)
})
