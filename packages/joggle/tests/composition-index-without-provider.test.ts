import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { NodeServices } from "@effect/platform-node"
import { compositionIndexWithoutProvider } from "../src/rules/composition-index-without-provider.ts"
import { diagnosticsOf } from "../src/testing.ts"
import { loadWorkspace } from "../src/workspace.ts"
import { noConfig } from "./support.ts"

const fixture = (root: string) => loadWorkspace(root, ["src"])

it.effect("an index whose provider is gone is a composition surface with no root", () =>
  Effect.gen(function* () {
    const workspace = yield* fixture("tests/fixtures/composition-index/leftover")
    const diagnostics = yield* diagnosticsOf(compositionIndexWithoutProvider, workspace, {
      context: noConfig,
    })
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.message).toContain("DocumentationPage = { Actions }")
    expect(diagnostics[0]?.message).toContain("outlived its root")
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.effect("a bundle that still has its provider is not reported", () =>
  Effect.gen(function* () {
    const workspace = yield* fixture("tests/fixtures/bundle/good")
    const diagnostics = yield* diagnosticsOf(compositionIndexWithoutProvider, workspace, {
      context: noConfig,
    })
    expect(diagnostics).toEqual([])
  }).pipe(Effect.provide(NodeServices.layer)),
)
