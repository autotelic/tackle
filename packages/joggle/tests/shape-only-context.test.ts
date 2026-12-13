import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { NodeServices } from "@effect/platform-node"
import { Atoms, layer as atomsLayer } from "../src/atoms.ts"
import { clusterOf } from "../src/cluster.ts"
import { descriptionText, questionLimits } from "../src/questionnaire.ts"
import { collapseQuestionnaire } from "../src/rules/cluster-verdict.ts"
import { loadWorkspace, type Unit } from "../src/workspace.ts"

const fixture = "tests/fixtures/fixture-data"

/**
 * A declaration with only the fields the evidence builder reads.
 *
 * Built by hand because the case under test is one a typed fixture cannot express:
 * a cluster where NO member carries a type annotation, which is what makes it
 * shape-only.
 */
const declared = (file: string, name: string, options: { readonly typed: boolean }): Unit =>
  ({
    file,
    name,
    kind: "const",
    start: 0,
    end: 0,
    location: { file, line: 1, column: 1 },
    text: `const ${name} = ["alpha", "beta"]`,
    typeRefs: [],
    typed: options.typed,
    exported: false,
    test: file.endsWith(".test.ts"),
  }) as unknown as Unit

type MemberAtom = { readonly symbol: string; readonly role?: string; readonly importers?: number }
type FactsAtom = {
  readonly shape_only?: {
    readonly roles: ReadonlyArray<string>
    readonly imported_by_nothing: number
    readonly of: number
  }
}

const ask = (typed: boolean) =>
  Effect.gen(function* () {
    const workspace = yield* loadWorkspace(fixture, ["src"])
    const members = [
      declared(fixture + "/src/labels.ts", "LABELS", { typed }),
      declared(fixture + "/src/labels.test.ts", "EXPECTED", { typed }),
    ]
    const questionnaire = yield* collapseQuestionnaire({
      cluster: clusterOf(members, true, 1),
      described: members,
      workspace,
    })
    const store = yield* Atoms
    const values = yield* store.values(questionnaire.atoms)
    const members_ = questionnaire.atoms
      .slice(0, members.length)
      .map((id) => values[id] as MemberAtom)
    const instruction = questionnaire.decisions["redundant"]
    return {
      members: Object.fromEntries(
        members_.map((atom) => [atom.symbol, { role: atom.role, importers: atom.importers }]),
      ),
      facts: values[questionnaire.atoms[members.length] ?? ""] as FactsAtom | undefined,
      instruction:
        instruction === undefined || instruction._tag !== "Probability"
          ? ""
          : descriptionText(instruction.instructions),
    }
  }).pipe(Effect.provide(atomsLayer), Effect.provide(NodeServices.layer))

/**
 * A cluster with no type annotation cannot be told from a fixture by its body.
 *
 * The identity question is what decides whether two identical declarations are one
 * thing -- and on a shape-only cluster it used to see two identical bodies and
 * nothing else, so a test table repeated across a suite read exactly like a concept
 * repeated across a package. The role and the importer count are the facts that
 * separate them, and they travel ON each member's atom and in the cluster's `facts`
 * atom, which is the context the question is asked against.
 */
it.effect("a shape-only cluster carries each member's role and importer count", () =>
  Effect.gen(function* () {
    const asked = yield* ask(false)
    expect(asked.members).toEqual({
      // No file imports it: a module-local constant, so nothing else can use it.
      LABELS: { role: "implementation_detail", importers: 0 },
      // A test declaration is scaffolding a test framework requires.
      EXPECTED: { role: "framework_glue", importers: 0 },
    })
    expect([...(asked.facts?.shape_only?.roles ?? [])].sort()).toEqual([
      "framework_glue",
      "implementation_detail",
    ])
    expect(asked.facts?.shape_only?.imported_by_nothing).toBe(2)
    expect(asked.facts?.shape_only?.of).toBe(2)
    // The added context is still one snap judgment.
    expect(asked.instruction.length).toBeLessThanOrEqual(questionLimits.maxInstructionChars)
    expect(asked.instruction).toContain("importers")
  }),
)

it.effect("a typed cluster sends exactly the panel it always did", () =>
  Effect.gen(function* () {
    // The state is the judgement cache key: an unconditional field would retire
    // every verdict a typed cluster already holds, so the facts are added only
    // where they are the only evidence there is.
    const asked = yield* ask(true)
    expect(asked.members).toEqual({
      LABELS: { role: undefined, importers: undefined },
      EXPECTED: { role: undefined, importers: undefined },
    })
    expect(asked.facts?.shape_only).toBeUndefined()
  }),
)
