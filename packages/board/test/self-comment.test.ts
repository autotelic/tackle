import { expect, test } from "vitest"
import { sameAuthor } from "../src/factory/watch.ts"

test("our own comment is not a finding; a stranger's is", () => {
  expect(sameAuthor("togmund", "togmund")).toBe(true)
  expect(sameAuthor("Togmund", "togmund")).toBe(true)
  expect(sameAuthor("reviewer-bot", "togmund")).toBe(false)
  // An identity we could not read must never silence a real comment.
  expect(sameAuthor("reviewer-bot", undefined)).toBe(false)
  expect(sameAuthor(undefined, "togmund")).toBe(false)
})
