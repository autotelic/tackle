import { expect, test } from "vitest"
import { linearIssueInScope } from "../src/factory/watch.ts"

test("an external bug ticket is outside this workstream scope", () => {
  expect(linearIssueInScope({ title: "AUT-386 N3 (external)" })).toBe(false)
  expect(
    linearIssueInScope({
      title: "AUT-385",
      description: "handed to Documentation Files (external)",
    }),
  ).toBe(false)
  expect(linearIssueInScope({ title: "AUT-385", labels: [{ name: "external" }] })).toBe(false)
  expect(linearIssueInScope({ title: "AUT-412 Role editor context" })).toBe(true)
})
