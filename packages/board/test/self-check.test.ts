import { expect, test } from "vitest"
import { testTargetsOf } from "../src/factory/commit.ts"

test("the test files a scoped run can check are the ones under test/ or beside the source", () => {
  // The two passes that shipped red changed exactly these shapes.
  expect(
    testTargetsOf([
      "packages/domain/test/project-form/job-number.test.ts",
      "services/rest/test/projectWriteAllowList.test.js",
      "services/rest/src/routes/projects.ts",
      "README.md",
    ]),
  ).toEqual([
    "packages/domain/test/project-form/job-number.test.ts",
    "services/rest/test/projectWriteAllowList.test.js",
  ])
  expect(testTargetsOf(["web/src/Button.spec.tsx"])).toEqual(["web/src/Button.spec.tsx"])
  expect(testTargetsOf(["web/src/Button.tsx", "docs/test/plan.md"])).toEqual([])
})
