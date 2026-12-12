import { expect, test } from "vitest"
import { briefNeedsGates } from "../src/factory/intake.ts"

test("a gate brief is named as the wrong phase in build", () => {
  expect(briefNeedsGates("Run pnpm test:rest and fix the failures.")).toBe(true)
  expect(briefNeedsGates("tighten the lint rule, then re-run jig check")).toBe(true)
  expect(briefNeedsGates("the policy-snapshots are stale after the rename")).toBe(true)
  expect(briefNeedsGates("add the tenant filter to the list handler")).toBe(false)
  expect(briefNeedsGates("the modal renders the wrong columns")).toBe(false)
})
