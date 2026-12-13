import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { NodeServices } from "@effect/platform-node"
import { layer as atomsLayer } from "../src/atoms.ts"
import { clusterOf } from "../src/cluster.ts"
import type { ImportGraph } from "../src/imports.ts"
import { validateQuestionnaire } from "../src/questionnaire.ts"
import { collapseQuestionnaire, survivorFor } from "../src/rules/cluster-verdict.ts"
import { duplicateImplementation } from "../src/rules/duplicate-implementation.ts"
import { plannedDiagnosticsOf, type StubAnswer } from "../src/testing.ts"
import { loadWorkspace, type Unit, type Workspace } from "../src/workspace.ts"
import { choice, modelStub, noul, rate } from "./support.ts"

/**
 * Joggle is the anti-entropy machine: the Contract rule's job is compression.
 * It finds six `isRecord` definitions even when each copy is tiny and every
 * local reader barely notices. So the gate is the identity answer -- "are these
 * the same thing written repeatedly?" -- and the consequence answer only
 * decides how loudly the finding speaks.
 */
const answers = (
  consequence: number,
  verdict = "collapse",
  redundant = 0.9,
  confidence = 0.9,
): Readonly<Record<string, StubAnswer>> => ({
  redundant: noul(redundant),
  verdict: choice(verdict, confidence),
  consequence: rate(consequence),
  canonical: choice("member_0", 0.8),
})

const run = (workspacePath: string, supplied: Readonly<Record<string, StubAnswer>>) =>
  Effect.gen(function* () {
    const workspace = yield* loadWorkspace(workspacePath, ["src"])
    return yield* plannedDiagnosticsOf(duplicateImplementation, workspace)
  }).pipe(Effect.provide(modelStub(supplied)), Effect.provide(NodeServices.layer))

/** Three identical source declarations: a family, not a pair. */
const three = "tests/fixtures/dup-three"
/** The corpus's two identical `User` declarations: a pair. */
const pair = "tests/fixtures/corpus"

it.effect("a low consequence does not hide a cluster the identity answer joined", () =>
  Effect.gen(function* () {
    const { diagnostics } = yield* run(three, answers(0))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("info")
    // Level 0 of 3 is the bottom of the ranking, not a reason to drop it.
    expect(diagnostics[0]?.score).toBeCloseTo(0)
  }),
)

it.effect("slightly clearer reports as info", () =>
  Effect.gen(function* () {
    const { diagnostics } = yield* run(three, answers(1))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("info")
  }),
)

it.effect("meaningfully better warns", () =>
  Effect.gen(function* () {
    const { diagnostics } = yield* run(three, answers(2))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("warn")
  }),
)

it.effect("removes a hazard warns", () =>
  Effect.gen(function* () {
    const { diagnostics } = yield* run(three, answers(3))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("warn")
  }),
)

it.effect("a two-member cluster is reported, not hidden", () =>
  Effect.gen(function* () {
    // `isString` twice is the same compression target as six copies; a pair is
    // ranked by its consequence, never dropped for being small.
    const { diagnostics } = yield* run(pair, answers(0))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("info")
  }),
)

it.effect("a two-member cluster can still warn on consequence", () =>
  Effect.gen(function* () {
    const { diagnostics } = yield* run(pair, answers(3))
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.severity).toBe("warn")
  }),
)

it.effect("the identity answer is the gate", () =>
  Effect.gen(function* () {
    const { diagnostics, drops } = yield* run(three, answers(3, "collapse", 0.2))
    expect(diagnostics).toEqual([])
    expect(drops.map((drop) => drop.stage)).toEqual(["gated"])
    expect(drops[0]?.reason).toContain("answered no")
  }),
)

it.effect("keep_variants and no_issue suppress as before", () =>
  Effect.gen(function* () {
    for (const verdict of ["keep_variants", "no_issue"]) {
      const { diagnostics, drops } = yield* run(three, answers(3, verdict))
      expect(diagnostics).toEqual([])
      expect(drops.map((drop) => drop.reason).join(" ")).toContain(verdict)
    }
  }),
)

it.effect("fixture constants are dropped but a test helper is a Contract target", () =>
  Effect.gen(function* () {
    // The fixture repeats a fixture constant in one spec; a `const` in a test
    // file is data. The `ok`/`execOk` helpers are functions, and the test copy
    // re-implements the source one, so the cluster is reported: the fix is to
    // import the source helper.
    const { diagnostics } = yield* run("tests/fixtures/test-dup", answers(2))
    expect(diagnostics.length).toBe(1)
    const whole = JSON.stringify(diagnostics)
    expect(whole.includes("ROWS")).toBe(false)
    expect(whole.includes("execOk") || whole.includes("ok")).toBe(true)
  }),
)

/** A unit with only the fields survivorFor reads. */
const declared = (file: string, name: string): Unit =>
  ({
    file,
    name,
    kind: "function",
    location: { file, line: 1, column: 1 },
  }) as unknown as Unit

/** An import graph from `[importer, imported]` pairs. */
const graph = (edges: ReadonlyArray<readonly [string, string]>): ImportGraph => {
  const built = edges.map(([importer, to]) => ({
    importer,
    to,
    specifier: to,
    names: [] as ReadonlyArray<string>,
    typeOnly: false,
    resolution: "resolved" as const,
  }))
  const importersOf = new Map<string, Array<(typeof built)[number]>>()
  for (const edge of built) {
    const existing = importersOf.get(edge.to)
    if (existing === undefined) importersOf.set(edge.to, [edge])
    else existing.push(edge)
  }
  return {
    edges: built,
    importersOf,
    importersOfName: (file, name) =>
      built.filter((edge) => edge.importer === file && edge.names.includes(name)),
    unresolved: 0,
  }
}

it("a survivor that would close an import cycle is rejected", () => {
  const usage = declared("packages/board/src/factory/usage.ts", "WINDOWS")
  const ledger = declared("packages/board/src/factory/ledger.ts", "WINDOWS")
  const cluster = clusterOf([usage, ledger], true, 1)
  // `ledger.ts` already imports `usage.ts`. Keeping `ledger.ts` and making
  // `usage.ts` import it closes the loop.
  const survivor = survivorFor(
    cluster,
    ledger,
    graph([["packages/board/src/factory/ledger.ts", "packages/board/src/factory/usage.ts"]]),
  )
  expect(survivor.name).toBe("WINDOWS")
  expect(survivor.file).toBe("packages/board/src/factory/usage.ts")
})

it("among valid survivors, the one others already depend on wins", () => {
  const first = declared("src/first.ts", "a")
  const second = declared("src/second.ts", "b")
  const popular = declared("src/popular.ts", "c")
  const cluster = clusterOf([first, second, popular], true, 1)
  // Neither `first` nor `second` is usable: both reach `popular`, so collapsing
  // onto either would close a loop. `popular` is the only valid survivor, and
  // it is also the one the others import.
  const edges = graph([
    ["src/first.ts", "src/popular.ts"],
    ["src/second.ts", "src/popular.ts"],
  ])
  const survivor = survivorFor(cluster, first, edges)
  expect(survivor.file).toBe("src/popular.ts")
})

it.effect("the verdict instruction is one snap judgment, under 400 characters", () =>
  Effect.gen(function* () {
    const workspace: Workspace = yield* loadWorkspace(three, ["src"])
    const cluster = clusterOf(workspace.units, true, 1)
    const questionnaire = yield* collapseQuestionnaire({
      cluster,
      described: workspace.units,
      workspace,
    })
    const violations = validateQuestionnaire(questionnaire, "duplicate-implementation")
    const verdict = violations.filter((violation) => violation.decision === "verdict")
    expect(verdict).toEqual([])
  }).pipe(Effect.provide(atomsLayer), Effect.provide(NodeServices.layer)),
)
