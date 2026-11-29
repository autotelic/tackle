import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { NodeServices } from "@effect/platform-node"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { decodePalettePolicy, readPalettePolicy } from "./palette-policy.ts"

const GUARDRAIL = `'use strict'
const BRAND_FAMILIES = new Set([
  'primary',
  'secondary',
  'gray'
])
const FAMILY_SUGGESTION = {
  emerald: 'secondary',
  slate: 'gray'
}
module.exports = { meta: { name: 'palette' }, rules: {} }
`

const readAt = async (root: string, palette: string | undefined) => {
  const source =
    palette === undefined ? { from: "tailwind.config.ts" } : { from: "tailwind.config.ts", palette }
  return Effect.runPromise(
    readPalettePolicy({ root, source }).pipe(Effect.provide(NodeServices.layer)),
  )
}

describe("decodePalettePolicy", () => {
  it("reads the Set and the suggestion object from the guardrail source", () => {
    const policy = decodePalettePolicy(GUARDRAIL)
    expect(policy).toEqual({
      brandFamilies: ["gray", "primary", "secondary"],
      suggestions: [
        { family: "emerald", suggestion: "secondary" },
        { family: "slate", suggestion: "gray" },
      ],
    })
  })

  it("returns undefined when either declaration is not readable", () => {
    expect(decodePalettePolicy("const BRAND_FAMILIES = new Set(['primary'])")).toBeUndefined()
    expect(decodePalettePolicy("const FAMILY_SUGGESTION = { slate: 'gray' }")).toBeUndefined()
    expect(
      decodePalettePolicy(
        "const BRAND_FAMILIES = ['primary']\nconst FAMILY_SUGGESTION = { slate: 'gray' }",
      ),
    ).toBeUndefined()
  })

  it("sorts and deduplicates any family set", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z][a-z0-9-]*$/u), { maxLength: 8 }),
        (families) => {
          const members = families.map((family) => "'" + family + "'").join(",")
          const source =
            "const BRAND_FAMILIES = new Set([" +
            members +
            "])\nconst FAMILY_SUGGESTION = { slate: 'gray' }\n"
          const policy = decodePalettePolicy(source)
          if (policy === undefined) return false
          const unique = [...new Set(families)]
          return (
            policy.brandFamilies.length === unique.length &&
            unique.every((family) => policy.brandFamilies.includes(family)) &&
            policy.brandFamilies.every(
              (family, index, all) => index === 0 || (all[index - 1] ?? "") <= family,
            )
          )
        },
      ),
    )
  })
})

describe("readPalettePolicy", () => {
  it("reports absence when the config declares no palette source", async () => {
    expect(await readAt(tmpdir(), undefined)).toEqual({ kind: "absent" })
  })

  it("reads a configured guardrail from disk", async () => {
    const root = mkdtempSync(join(tmpdir(), "cutlist-palette-"))
    try {
      writeFileSync(join(root, "palette.cjs"), GUARDRAIL)
      const result = await readAt(root, "palette.cjs")
      expect(result.kind).toBe("read")
      if (result.kind === "read")
        expect(result.policy.brandFamilies).toEqual(["gray", "primary", "secondary"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("names a missing source and an unreadable declaration", async () => {
    const root = mkdtempSync(join(tmpdir(), "cutlist-palette-"))
    try {
      expect(await readAt(root, "missing.cjs")).toMatchObject({ kind: "unreadable" })
      writeFileSync(join(root, "broken.cjs"), "module.exports = {}\n")
      expect(await readAt(root, "broken.cjs")).toMatchObject({ kind: "unreadable" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
