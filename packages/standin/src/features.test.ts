import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { loadCorpus } from "./evaluate.ts"
import { FEATURE_NAMES, featurise, featureSchemaHash, shapeOf } from "./features.ts"

const corpusText = readFileSync(
  fileURLToPath(new URL("../../joggle/testdata/single-path-corpus.jsonl", import.meta.url)),
  "utf8",
)
const items = loadCorpus(corpusText).items
const rows = items.map((item) => featurise(item))

/** The words a feature name may not carry: the answer, and the words for the answer. */
const bannedTokens = (): ReadonlyArray<string> => {
  const tokens = new Set<string>(["label", "identity", "identity_kind"])
  for (const item of items) {
    const question = item.question as { readonly labelSet?: ReadonlyArray<string> } | null
    for (const label of question?.labelSet ?? []) {
      for (const token of label.toLowerCase().split(/[^a-z0-9]+/)) {
        if (token.length >= 3) tokens.add(token)
      }
    }
  }
  return [...tokens]
}

describe("the feature vocabulary", () => {
  test("every item produces the same names in the same order", () => {
    expect(rows).toHaveLength(items.length)
    for (const row of rows) {
      expect(row.names).toBe(FEATURE_NAMES)
      expect(row.values).toHaveLength(FEATURE_NAMES.length)
    }
    // A vocabulary that drifts per item is not a matrix.
    const first = JSON.stringify(rows[0]?.names)
    for (const row of rows) expect(JSON.stringify(row.names)).toBe(first)
  })

  test("no value is NaN, Infinity or a non-number", () => {
    for (const row of rows) {
      for (const value of row.values) {
        expect(typeof value).toBe("number")
        expect(Number.isFinite(value)).toBe(true)
      }
    }
  })

  test("no feature name or value carries a label, an identity word or the answer", () => {
    const names = JSON.stringify([...FEATURE_NAMES])
    const values = JSON.stringify(rows.map((row) => row.values))
    for (const token of bannedTokens()) {
      expect(names.toLowerCase()).not.toContain(token)
      // Values are numbers, so this only guards against a future string column.
      expect(values.toLowerCase()).not.toContain(token)
    }
    // The vocabulary is a set of names, not a place to smuggle one.
    expect(names).not.toContain("identity_kind")
  })

  test("a missing or malformed state is a zeroed row, never a throw", () => {
    for (const state of [null, undefined, 42, "text", [], {}, { atoms: 7 }]) {
      const row = featurise({ state })
      expect(row.values).toHaveLength(FEATURE_NAMES.length)
      for (const value of row.values) expect(Number.isFinite(value)).toBe(true)
    }
  })
})

describe("the schema hash", () => {
  test("is stable across two runs and independent of column order", () => {
    const first = featureSchemaHash(FEATURE_NAMES)
    const second = featureSchemaHash(FEATURE_NAMES)
    expect(first).toBe(second)
    expect(featureSchemaHash([...FEATURE_NAMES].reverse())).toBe(first)
  })

  test("changes when a feature is added", () => {
    const base = featureSchemaHash(FEATURE_NAMES)
    expect(featureSchemaHash([...FEATURE_NAMES, "extra.feature"])).not.toBe(base)
  })
})

describe("identifier shape", () => {
  test("is read from the token's shape, never its value", () => {
    expect(shapeOf("formatAmount")).toBe("camel")
    expect(shapeOf("format_amount")).toBe("snake")
    expect(shapeOf("FormatAmount")).toBe("pascal")
    expect(shapeOf("value")).toBe("single")
    expect(shapeOf("USD")).toBe("other")
    expect(shapeOf("$scope")).toBe("single")
    expect(shapeOf("_private_name")).toBe("snake")
  })
})
