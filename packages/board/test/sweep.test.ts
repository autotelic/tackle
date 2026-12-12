import { expect, test } from "vitest"
import { sweepRefusal, sweepSubject } from "../src/factory/sweep.ts"

test("a sweep may not claim a pass it never had", () => {
  // Testable without any state: a commit message may not name a receipt that does not exist.
  expect(sweepSubject({ id: "ws", named: "ws worktree (pass 4)" })).toBe("ws sweep")
  expect(sweepSubject({ id: "ws", named: "AUT-478" })).toBe("AUT-478")
})

test("a blocked workstream is not swept, and a strict one refuses unexplained paths", () => {
  // Pass 1501 on enterprise-1854 was not a pass: it was the sweeper committing a held tree and
  // inventing the number. The refusal is the fix, so it is worth pinning in one place.
  expect(
    sweepRefusal({ phase: "blocked", strict: false, allowDirty: true, unexplained: ["a.ts"] }),
  ).toContain("blocked")
  expect(
    sweepRefusal({ phase: "build", strict: true, allowDirty: true, unexplained: ["a.ts"] }),
  ).toContain("unexplained")
  expect(
    sweepRefusal({ phase: "build", strict: false, allowDirty: false, unexplained: ["a.ts"] }),
  ).toContain("a.ts")
  expect(
    sweepRefusal({ phase: "build", strict: false, allowDirty: true, unexplained: ["a.ts"] }),
  ).toBeUndefined()
  expect(
    sweepRefusal({ phase: "build", strict: true, allowDirty: false, unexplained: [] }),
  ).toBeUndefined()
  expect(
    sweepRefusal({ phase: "done", strict: false, allowDirty: false, unexplained: ["a.ts"] }),
  ).toBe("no work")
})
