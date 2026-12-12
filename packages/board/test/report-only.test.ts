import { expect, test } from "vitest"
import { briefIsReportOnly } from "../src/factory/intake.ts"

test("a brief that asked for no change is recognised", () => {
  expect(briefIsReportOnly("Fix nothing in this pass; report only.")).toBe(true)
  expect(briefIsReportOnly("Do not change any code — investigate and report what you find.")).toBe(
    true,
  )
  expect(briefIsReportOnly("Read-only pass: summarise the failing rows.")).toBe(true)
  expect(briefIsReportOnly("Fix the tenant filter in the list handler.")).toBe(false)
  expect(briefIsReportOnly("Add a regression test for the modal.")).toBe(false)
})
