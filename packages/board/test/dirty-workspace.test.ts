import { expect, test } from "vitest"
import { unexplainedPaths } from "../src/factory/commit.ts"

test("workspace machinery is never unexplained dirt", () => {
  // A pass wrote its own continuity note into the worktree; the ship refused to commit it and
  // strictDirty refused the next pass because of it. Both were right; together they deadlocked.
  expect(unexplainedPaths([".factory-continuity.md", "src/a.ts"], ["src/a.ts"])).toEqual([])
  expect(unexplainedPaths([".room/x.md"], [])).toEqual([])
  expect(unexplainedPaths(["node_modules/pkg/index.js"], [])).toEqual([])
  // Real work that nothing explains is still refused.
  expect(unexplainedPaths(["src/b.ts"], [])).toEqual(["src/b.ts"])
})
