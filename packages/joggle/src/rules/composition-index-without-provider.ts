import { Effect } from "effect"
import { baseOf, dirOf } from "../bundles.ts"
import { locator, messages, reporter } from "../reporting.ts"
import { defineRule, inScope, outcome, type Scope } from "../rule.ts"
import type { Diagnostic } from "../schema.ts"
import type { SourceFile, Workspace } from "../workspace.ts"

const RULE_ID = "joggle/composition-index-without-provider"

/** A `index.*` file and the PascalCase namespace object it exports. */
interface Leftover {
  readonly source: SourceFile
  readonly name: string
  readonly keys: ReadonlyArray<string>
}

const isTest = (file: string): boolean => /\.(test|spec)\.[jt]sx?$/.test(file)

const isIndex = (file: SourceFile): boolean => baseOf(file.path).startsWith("index.")

const callsCreateContext = (file: SourceFile): boolean =>
  file.facts.callSites.some(
    (site) => site.name === "createContext" || site.name.endsWith(".createContext"),
  )

const rendersAProvider = (file: SourceFile): boolean =>
  file.facts.jsx.some((element) => element.endsWith(".Provider"))

/**
 * Composition namespaces whose provider has gone.
 *
 * `findBundles` requires a `createContext` call, so a directory whose provider
 * was deleted is no longer measured at all: the index keeps exporting
 * `DocumentationPage = { Actions }` and every bundle rule is silent, because
 * there is no bundle to measure. The leftover object is still addressed as a
 * composition surface by its importers, so the pattern has an entry point and no
 * root.
 *
 * The trigger is deliberately narrow: an index file, an exported PascalCase
 * object literal whose keys are all PascalCase components (the dot-notation
 * surface), and no `createContext` or rendered `Provider` anywhere in the
 * directory. A plain barrel of named exports has no object literal and is
 * untouched.
 */
const candidatesIn = (workspace: Workspace): ReadonlyArray<Leftover> => {
  const byDir = new Map<string, Array<SourceFile>>()
  for (const file of workspace.files) {
    if (isTest(file.path)) continue
    const dir = dirOf(file.path)
    const existing = byDir.get(dir)
    if (existing === undefined) byDir.set(dir, [file])
    else existing.push(file)
  }

  const found: Array<Leftover> = []
  for (const files of byDir.values()) {
    if (files.some(callsCreateContext) || files.some(rendersAProvider)) continue
    const index = files.find(isIndex)
    if (index === undefined) continue
    for (const unit of index.units) {
      if (!unit.exported || unit.kind !== "const" || !/^[A-Z]/.test(unit.name)) continue
      const literal = index.facts.objects.find(
        (site) => site.start >= unit.start && site.start <= unit.end,
      )
      if (literal === undefined) continue
      const keys = literal.keys
      if (keys.length === 0 || keys.includes("Provider")) continue
      if (!keys.every((key) => /^[A-Z]/.test(key))) continue
      found.push({ source: index, name: unit.name, keys })
    }
  }
  return found
}

export const compositionIndexWithoutProvider = defineRule({
  id: RULE_ID,
  severity: "warn",
  description: "A composition index that exports a namespace object after its provider was removed.",
  judged: false,
  move: "contract",
  messages: messages({
    outlived_provider:
      "{{file}} exports {{name}} = { {{keys}} } but {{dir}} has no provider: the composition surface outlived its root.",
    outlived_provider_help:
      "An index that names blocks by dot notation is the entry point of a composition bundle, and a bundle with no provider has no owner for state and actions. Restore the provider, or delete {{name}} and import the blocks directly.",
  }),
  run: Effect.fn("joggle/composition-index-without-provider")(function* (
    workspace: Workspace,
    scope: Scope,
  ) {
    const report = reporter(compositionIndexWithoutProvider, locator(workspace))
    const leftovers = candidatesIn(workspace).filter((leftover) =>
      inScope(scope, leftover.source.path),
    )
    if (leftovers.length === 0) {
      return outcome([], [
        "every index that exports a dot-notation object still has a createContext or a rendered Provider beside it",
      ])
    }
    const diagnostics: Array<Diagnostic> = leftovers.map((leftover) =>
      report({
        about: leftover.source,
        messageId: "outlived_provider",
        data: {
          file: leftover.source.path,
          name: leftover.name,
          keys: leftover.keys.join(", "),
          dir: dirOf(leftover.source.path),
        },
        helpId: "outlived_provider_help",
        identity: [RULE_ID, leftover.source.path, leftover.name].join("\u0000"),
      }),
    )
    return outcome(diagnostics)
  }),
})
