/*
 * The factory formats are a seam of their own, not a widening of the root contract.
 *
 * `src/factory` may read the root's published primitives (they are its vocabulary), but
 * the root may never read the factory. A cycle would make a factory change visible to
 * every importer of `@autotelic/protocol`, which is exactly what `./factory` prevents.
 */

import { readFileSync, readdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const rootIndex = resolve(here, "index.ts")
const factoryDir = resolve(here, "factory")

/** Every relative import specifier in a module, resolved to an absolute path. */
const relativeImports = (file: string): ReadonlyArray<string> => {
  const text = readFileSync(file, "utf8")
  const specifiers = [...text.matchAll(/(?:from\s+|import\s*\(\s*)"([^"]+)"/g)].map(
    ([, specifier]) => specifier as string,
  )
  return specifiers
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) => resolve(dirname(file), specifier))
}

describe("the factory package boundary", () => {
  it("has factory modules that never import the root index", () => {
    const modules = readdirSync(factoryDir).filter((file) => file.endsWith(".ts"))
    expect(modules.length).toBeGreaterThan(0)
    for (const module of modules) {
      const file = resolve(factoryDir, module)
      expect(relativeImports(file), `${module} imports the root index`).not.toContain(rootIndex)
    }
  })

  it("has a root index that never imports the factory", () => {
    const reads = relativeImports(rootIndex).filter(
      (target) => target === resolve(factoryDir, "index.ts") || target.startsWith(`${factoryDir}/`),
    )
    expect(reads).toEqual([])
  })
})
