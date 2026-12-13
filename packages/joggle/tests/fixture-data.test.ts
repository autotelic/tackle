import { expect, test } from "vitest"
import { Effect } from "effect"
import { NodeServices } from "@effect/platform-node"
import { exactGroups } from "../src/candidates.ts"
import { policy } from "../src/policy.ts"
import { everyFile } from "../src/rule.ts"
import { duplicateImplementation } from "../src/rules/duplicate-implementation.ts"
import { plannedDiagnosticsOf } from "../src/testing.ts"
import { loadWorkspace, type Unit } from "../src/workspace.ts"
import { choice, modelStub, noul } from "./support.ts"

const fixture = "tests/fixtures/fixture-data"

const answers = {
  verdict: choice("collapse", 0.9),
  canonical: choice("member_0", 0.8),
  redundant: noul(0.9),
}

/**
 * One predicate, two kinds of test declaration, opposite answers.
 *
 * `fixtureData` lives in the JOIN (`candidates.ts`), not in a rule's `find`,
 * because `check` and `calibrate` both reach the join through a rule's `plan` and
 * the near-duplicate rule asks the same join. The guard therefore asserts the
 * SHAPE of the join, not each rule's output: a `const` declared in a test file
 * never appears in a group, and a `function` that mirrors a source helper always
 * does -- and the unfiltered join still shows the fixture, so what removed it is
 * the predicate rather than the token floor or the file rule.
 */
const join = (excludeFixtureData: boolean, units: ReadonlyArray<Unit>) =>
  exactGroups({
    units,
    kinds: ["shape"],
    minTokens: policy.duplicateImplementation.minTokens,
    distinctFiles: true,
    separateTests: true,
    excludeFixtureData,
    scope: everyFile,
  }).map((group) => group.members.map((member) => member.name).sort())

test("a fixture constant is not a candidate; a test function that mirrors source is", async () => {
  const joined = await Effect.runPromise(
    Effect.gen(function* () {
      const workspace = yield* loadWorkspace(fixture, ["src"])
      return { kept: join(true, workspace.units), keptAll: join(false, workspace.units) }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(joined.kept).toEqual([["formatFor", "formatForExpectation"]])
  // The fixture table has the same shape as the source table and a different
  // name, so the join finds it until the predicate removes it.
  expect(joined.keptAll.some((names) => names.includes("EXPECTED"))).toBe(true)
})

test("the rule reports the mirrored helper and never the fixture table", async () => {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const workspace = yield* loadWorkspace(fixture, ["src"])
      return yield* plannedDiagnosticsOf(duplicateImplementation, workspace)
    }).pipe(Effect.provide(modelStub(answers)), Effect.provide(NodeServices.layer)),
  )
  const whole = JSON.stringify(outcome)
  expect(outcome.diagnostics.length).toBe(1)
  expect(whole.includes("formatFor")).toBe(true)
  expect(whole.includes("EXPECTED")).toBe(false)
})
