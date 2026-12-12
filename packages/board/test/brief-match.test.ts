import { expect, test } from "vitest"
import { briefMatched, namedPathsInBrief } from "../src/factory/commit.ts"

test("a brief that names a file can be checked against the commit", () => {
  const brief =
    "chat replies in page content: the line is CommentsGlobal/utils.ts:48 and the rule lives in type-ceiling.ts"
  expect([...namedPathsInBrief(brief)].sort((left, right) => left.localeCompare(right))).toEqual([
    "type-ceiling.ts",
    "utils.ts",
  ])
  // The measured case: the pass shipped vocabulary work and never touched utils.ts.
  expect(
    briefMatched({ brief, changed: ["packages/domain/src/permissions/mfa/vocabulary.ts"] }),
  ).toBe(false)
  expect(briefMatched({ brief, changed: ["services/ui/src/CommentsGlobal/utils.ts"] })).toBe(true)
  // A brief that names no path cannot be asked the question — silence, not a match.
  expect(
    briefMatched({ brief: "fix the two access regressions", changed: ["x.ts"] }),
  ).toBeUndefined()
})
