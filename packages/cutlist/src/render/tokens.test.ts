import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { emptyCatalog } from "@autotelic/protocol"
import { renderTokens } from "./tokens.ts"

const catalog = {
  ...emptyCatalog("."),
  tokens: {
    colors: ["primary", "emerald"],
    type: [],
    shape: [],
    spacing: [],
  },
}

const policy = {
  brandFamilies: ["gray", "primary"],
  suggestions: [{ family: "emerald", suggestion: "secondary" }],
}

describe("renderTokens", () => {
  it("renders the flat token sets when no palette is configured", () => {
    const text = renderTokens(catalog)
    expect(text).toContain("## colors (2)")
    expect(text).not.toContain("palette policy")
  })

  it("puts the guardrail's families and suggestions beside the colors", () => {
    const text = renderTokens(catalog, { kind: "read", policy })
    expect(text).toContain("## palette policy")
    expect(text).toContain("### brand families (2)")
    expect(text).toContain("gray")
    expect(text).toContain("### stock hue → brand family (1)")
    expect(text).toContain("emerald")
    expect(text).toContain("secondary")
    expect(text).toContain("## colors (2)")
  })

  it("keeps an unreadable configured palette visible in the document", () => {
    const text = renderTokens(catalog, {
      kind: "unreadable",
      reason: "palette source palette.cjs does not exist",
    })
    expect(text).toContain("## palette policy (unreadable)")
    expect(text).toContain("palette source palette.cjs does not exist")
  })

  it("lists every configured family", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]*$/u), { maxLength: 6 }),
        (families) => {
          const text = renderTokens(catalog, {
            kind: "read",
            policy: { brandFamilies: families, suggestions: [] },
          })
          return families.every((family) => text.includes(family))
        },
      ),
    )
  })
})
