import { expect, test } from "vitest"
import { mergeBodyRefusal } from "../src/factory/commit.ts"

test("a merge needs a body; a merge answered with no conflicts is enough", () => {
  // MERGE_HEAD exists only when a merge stopped — in practice a conflict — and the list is the
  // pass's knowledge alone. A fast-forward never asks.
  expect(mergeBodyRefusal({ merging: true, answered: "" })).toContain("MergeBodyRequired")
  expect(mergeBodyRefusal({ merging: true, answered: "   " })).toContain("MergeBodyRequired")
  expect(mergeBodyRefusal({ merging: true, answered: "no conflicts" })).toBeUndefined()
  expect(
    mergeBodyRefusal({ merging: true, answered: "resolved 2: a.ts (kept base), b.ts (kept head)" }),
  ).toBeUndefined()
  expect(mergeBodyRefusal({ merging: false, answered: "" })).toBeUndefined()
})
