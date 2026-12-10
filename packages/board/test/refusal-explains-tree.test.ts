import { expect, test } from "vitest"
import { unexplainedPaths } from "../src/factory/commit.ts"

test("a ship refusal explains the whole tree it leaves staged", () => {
  // The pair that would deadlock: a refusal stops the pass with a staged tree, and the next
  // pass's strictDirty asks that receipt to explain the paths. A receipt naming only the three
  // refused paths left eighty unexplained and the stream needed a human hand.
  const staged = [
    "Dockerfile",
    "index.ts",
    "packages/domain/test/permissions/grant-role-scope.test.ts",
    "services/db/src/migrations/0001_backfill.js",
  ]
  const receipt = { filesTouched: staged }
  expect(unexplainedPaths(staged, receipt.filesTouched)).toEqual([])
  const partial = { filesTouched: ["Dockerfile"] }
  expect(unexplainedPaths(staged, partial.filesTouched)).toHaveLength(3)
})
