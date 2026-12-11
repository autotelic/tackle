/*
 * The root export list is the published contract. It is pinned as a snapshot so an
 * accidental re-export — most importantly `export * from "./factory/index.ts"` — fails
 * here rather than in a consumer's build.
 *
 * The scan follows `export * from` the way a reader would, and records type-only names
 * too: `Digest` and friends never exist at runtime, but they are part of the contract.
 */

import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const rootIndex = resolve(here, "index.ts")

/** Names a factory would introduce; seeing one in the root surface is the regression. */
const FACTORY_NAMES = [
  "Arch",
  "Backend",
  "BenchSpec",
  "Boot",
  "CapabilityRef",
  "CapabilityTier",
  "CapabilityVia",
  "Delivery",
  "FrontDoor",
  "Preview",
  "WorkstreamSpec",
]

const declaredNames = (text: string): ReadonlyArray<string> => {
  const declarations =
    /^export\s+(?:declare\s+)?(?:abstract\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z0-9_$]+)/gm
  return [...text.matchAll(declarations)].map(([, name]) => name as string)
}

const namedReExports = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"[^"]+"/gm)].flatMap(([, list]) =>
    (list as string)
      .split(",")
      .map((entry) => entry.trim().replace(/^type\s+/, ""))
      .filter((entry) => entry.length > 0)
      .map((entry) => entry.split(/\s+as\s+/).at(-1) as string),
  )

/** Walk the root's re-export graph and collect every public name. */
const rootSurface = (file: string, seen = new Set<string>()): ReadonlyArray<string> => {
  if (seen.has(file)) return []
  seen.add(file)
  const text = readFileSync(file, "utf8")
  const names = [...declaredNames(text), ...namedReExports(text)]

  const stars = [...text.matchAll(/^export\s+\*\s+from\s+"([^"]+)"/gm)].map(([, specifier]) =>
    resolve(dirname(file), specifier as string),
  )
  for (const star of stars) names.push(...rootSurface(star, seen))
  return [...new Set(names)]
}

const surface: string[] = [...rootSurface(rootIndex)].sort()

describe("the root export surface", () => {
  it("is the committed list", () => {
    expect(surface).toMatchSnapshot()
  })

  it("carries the shared generation primitives", () => {
    expect(surface).toEqual(
      expect.arrayContaining(["Digest", "Generation", "RepoRef", "ToolReport"]),
    )
  })

  it("carries no factory format", () => {
    expect(surface.filter((name) => FACTORY_NAMES.includes(name))).toEqual([])
  })
})
