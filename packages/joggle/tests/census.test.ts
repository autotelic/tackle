import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import type { FileSystem, Path } from "effect"
import { NodeServices } from "@effect/platform-node"
import {
  candidatesJsonl,
  censusOf,
  naturalGenerator,
  type NaturalRepoInput,
} from "../src/census.ts"
import { loadWorkspace } from "../src/workspace.ts"
import type { WorkspaceError } from "../src/schema.ts"

/** A fixture checkout, named the way the command names one. */
const repoOf = (input: {
  readonly name: string
  readonly org: string
  readonly commit: string
}): Effect.Effect<NaturalRepoInput, WorkspaceError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const workspace = yield* loadWorkspace("tests/fixtures/census/" + input.name, ["src"])
    return {
      path: "/fixtures/" + input.name,
      group: input.name,
      org: input.org,
      commit: input.commit,
      workspace,
    }
  })

const requiredKeys = [
  "candidateId",
  "className",
  "commit",
  "group",
  "org",
  "repo",
  "ruleId",
  "state",
]

it.effect("the emitter writes one line per candidate, and a class is a generator stage", () =>
  Effect.gen(function* () {
    const one = yield* repoOf({ name: "one", org: "fixture", commit: "commit-one" })
    const two = yield* repoOf({ name: "two", org: "fixture", commit: "commit-two" })
    const artifacts = censusOf({ ruleId: "joggle/reversal", repos: [one, two] })
    const stages = naturalGenerator("joggle/reversal")?.classNames ?? []
    expect(stages).toEqual(["groups", "exact", "contained"])

    const lines = candidatesJsonl(artifacts.candidates).trimEnd().split("\n")
    expect(lines.length).toBe(artifacts.candidates.length)
    expect(lines.length).toBeGreaterThan(0)

    const labels = [
      "one_thing",
      "unrelated",
      "already_named",
      "reimplements",
      "legitimate_local",
      "not_a_derivation",
    ]
    const seen = new Set<string>()
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual(requiredKeys)
      expect(stages).toContain(parsed["className"])
      // A class names the generator, never the answer: labelling is a later pass.
      expect(labels).not.toContain(parsed["className"])
      expect(parsed["state"]).toBeTypeOf("object")
      expect(parsed["ruleId"]).toBe("joggle/reversal")
      seen.add(String(parsed["className"]))
    }
    expect(seen).toEqual(new Set(["exact", "contained", "groups"]))
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.effect("cross-repo duplicate share and the cluster count are deterministic", () =>
  Effect.gen(function* () {
    const one = yield* repoOf({ name: "one", org: "fixture", commit: "commit-one" })
    const two = yield* repoOf({ name: "two", org: "fixture", commit: "commit-two" })
    const first = censusOf({ ruleId: "joggle/reversal", repos: [one, two] })
    const again = censusOf({ ruleId: "joggle/reversal", repos: [one, two] })
    expect(again).toEqual(first)

    // The two fixture checkouts have identical sources, so every structural hash
    // appears in the other repo and none is a lone cluster.
    expect(first.feasibility.crossRepoDuplicateShare).toEqual({ one: 1, two: 1 })
    expect(first.feasibility.crossRepoDuplicateSharePooled).toBe(1)
    expect(first.feasibility.effectiveGroups.clusters).toBe(4)
    expect(first.feasibility.effectiveGroups.crudeAlternative).toBe(1)
    expect(first.feasibility.support).toBe("unknown")
    expect(first.feasibility.note).toContain("Labels do not exist yet")

    expect(first.census.repos.map((row) => row.repo)).toEqual(["one", "two"])
    expect(first.census.repos[0]?.files).toBe(2)
    expect(first.census.candidates).toBe(first.candidates.length)
    expect(Object.keys(first.feasibility.pooledPerClass).sort()).toEqual([
      "contained",
      "exact",
      "groups",
    ])
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.effect("single-path names its one generator stage and nothing else", () =>
  Effect.gen(function* () {
    const workspace = yield* loadWorkspace("tests/fixtures/single-path", ["src"])
    const artifacts = censusOf({
      ruleId: "joggle/single-path",
      repos: [
        {
          path: "/fixtures/single-path",
          group: "single-path",
          org: "fixture",
          commit: "c",
          workspace,
        },
      ],
    })
    expect(artifacts.candidates.length).toBeGreaterThan(0)
    expect(new Set(artifacts.candidates.map((candidate) => candidate.className))).toEqual(
      new Set(["sites"]),
    )
    expect(artifacts.feasibility.pooledPerClass).toEqual({ sites: artifacts.candidates.length })
    // One repo has no other repo to duplicate into.
    expect(artifacts.feasibility.crossRepoDuplicateShare["single-path"]).toBe(0)
    expect(artifacts.feasibility.effectiveGroups.clusters).toBeGreaterThan(0)
  }).pipe(Effect.provide(NodeServices.layer)),
)
