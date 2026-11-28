import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { loadCorpus } from "./evaluate.ts"
import {
  featurise,
  featureNamesOf,
  featureSchemaHash,
  shapeOf,
  type Featurised,
} from "./features.ts"
import { tableOf } from "./matrix.ts"

const corpusText = readFileSync(
  fileURLToPath(new URL("../../joggle/testdata/single-path-corpus.jsonl", import.meta.url)),
  "utf8",
)
const items = loadCorpus(corpusText).items
const rows = items.map((item) => featurise(item))
const names = featureNamesOf(rows)

/** A hand-built pair, used where a corpus fixture would hide the shape under test. */
const state = (value: unknown): { readonly state: unknown } => ({ state: value })

const rowOf = (value: unknown): Featurised => featurise(state(value))

const align = (
  left: unknown,
  right: unknown,
): {
  readonly names: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<number>>
} => {
  const table = tableOf([
    { state: left, label: "a" },
    { state: right, label: "b" },
  ])
  return { names: table.featureNames, rows: table.rows }
}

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
  test("is derived from paths, with array indices collapsed to []", () => {
    // The synthetic shape still lands on readable paths; nothing here knows that
    // `single-path` exists.
    expect(names).toContain("state.objects.count")
    expect(names).toContain("atoms.objects.count")
    expect(names).toContain("atoms[].site.source.strings.count")
    expect(names.some((name) => name.startsWith("atoms[].site.source.chars.bucket."))).toBe(true)
    expect(names.some((name) => name.startsWith("atoms[].helpers[].body.lines.bucket."))).toBe(true)
    expect(names).toContain("keys.atoms.count")
    expect(names).toContain("keys.helpers.count")
    // An atom hash is a value in the key position, so it may not become a column.
    for (const name of names) expect(name).not.toMatch(/[0-9a-f]{8,}/i)
  })

  test("every row's names are sorted, unique, and aligned with its values", () => {
    expect(rows).toHaveLength(items.length)
    for (const row of rows) {
      expect(row.values).toHaveLength(row.names.length)
      expect(new Set(row.names).size).toBe(row.names.length)
      expect([...row.names]).toEqual(
        [...row.names].sort((left, right) => left.localeCompare(right)),
      )
    }
  })

  test("feature names are identical across rows with differently-shaped arrays and branches", () => {
    const left = {
      panel: { fields: ["alpha"], fieldTypes: [{ field: "alpha", types: ["string"] }] },
    }
    const right = {
      panel: {
        fields: ["alpha", "beta", "gamma"],
        fieldTypes: [
          { field: "alpha", types: ["string", "number"] },
          { field: "beta", types: ["boolean"] },
        ],
        occurrences: 6,
      },
      earlier: [{ stage: "contract", outcome: "none" }],
    }

    const table = align(left, right)
    // The union is the vocabulary; both rows land on the same column names.
    expect(table.rows).toHaveLength(2)
    expect(table.rows[0]).toHaveLength(table.names.length)
    expect(table.rows[1]).toHaveLength(table.names.length)
    for (const name of [
      "panel.fields.count",
      "panel.fieldTypes[].types.count",
      "panel.occurrences.numbers.count",
      "earlier.count",
    ]) {
      expect(table.names).toContain(name)
    }
  })

  test("a structural difference moves the feature vector", () => {
    const table = align(
      { panel: { fields: ["a", "b"] } },
      { panel: { fields: ["a", "b", "c", "d"] } },
    )
    const [left, right] = table.rows
    expect(left).toBeDefined()
    expect(right).toBeDefined()
    if (left === undefined || right === undefined) return
    expect(left).not.toEqual(right)
    const column = table.names.indexOf("panel.fields.count")
    expect(left[column]).toBe(2)
    expect(right[column]).toBe(4)
  })

  test("a value difference that is not structural does not move the vector", () => {
    // Same lengths, same shapes, same numeric bucket: only the letters changed.
    const table = align(
      { panel: { fields: ["alpha", "beta"], occurrences: 3 } },
      { panel: { fields: ["gamma", "delta"], occurrences: 4 } },
    )
    expect(table.rows[0]).toEqual(table.rows[1])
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
    const nameText = JSON.stringify([...names])
    const valueText = JSON.stringify(rows.map((row) => row.values))
    for (const token of bannedTokens()) {
      expect(nameText.toLowerCase()).not.toContain(token)
      // Values are numbers, so this only guards against a future string column.
      expect(valueText.toLowerCase()).not.toContain(token)
    }
    expect(nameText).not.toContain("identity_kind")
  })

  test("a missing or malformed state is safe, never a throw", () => {
    for (const value of [null, undefined, 42, "text", [], {}, { atoms: 7 }]) {
      const row = rowOf(value)
      expect(row.values).toHaveLength(row.names.length)
      for (const entry of row.values) expect(Number.isFinite(entry)).toBe(true)
    }
  })
})

describe("the structural markers", () => {
  test("nulls, empty arrays and duplicate keys are counted", () => {
    const row = rowOf({
      panel: { fields: [], types: [null, "string"] },
      earlier: [{ stage: "a" }, { stage: "b" }],
    })
    const value = (name: string): number => {
      const at = row.names.indexOf(name)
      return at === -1 ? 0 : (row.values[at] ?? 0)
    }
    expect(value("panel.fields.empty.count")).toBe(1)
    expect(value("empty.arrays.count")).toBe(1)
    expect(value("panel.types[].null.count")).toBe(1)
    expect(value("nulls.count")).toBe(1)
    // `stage` appears twice across the two earlier entries, so one occurrence is a
    // duplicate in the histogram's sense: the same key name used again.
    expect(value("keys.duplicate.count")).toBeGreaterThan(0)
  })

  test("string features read shape, not text", () => {
    const camel = rowOf({ name: "formatAmount" })
    const snake = rowOf({ name: "format_amount" })
    const prose = rowOf({ name: "format amount now" })
    const at = (row: Featurised, name: string): number => {
      const index = row.names.indexOf(name)
      return index === -1 ? 0 : (row.values[index] ?? 0)
    }
    expect(at(camel, "name.sep.camel")).toBe(1)
    expect(at(snake, "name.sep.snake")).toBe(1)
    expect(at(prose, "name.sep.plain")).toBe(1)
    expect(at(prose, "name.words.bucket.3")).toBe(1)
  })
})

describe("the schema hash", () => {
  test("is stable across two runs and independent of column order", () => {
    const first = featureSchemaHash(names)
    const second = featureSchemaHash(names)
    expect(first).toBe(second)
    expect(featureSchemaHash([...names].reverse())).toBe(first)
  })

  test("changes when a feature is added", () => {
    const base = featureSchemaHash(names)
    expect(featureSchemaHash([...names, "extra.feature"])).not.toBe(base)
  })
})

describe("identifier shape", () => {
  test("is read from the token's shape, never its value", () => {
    expect(shapeOf("formatAmount")).toBe("camel")
    expect(shapeOf("format_amount")).toBe("snake")
    expect(shapeOf("format-amount")).toBe("kebab")
    expect(shapeOf("FormatAmount")).toBe("pascal")
    expect(shapeOf("value")).toBe("single")
    expect(shapeOf("USD")).toBe("other")
    expect(shapeOf("$scope")).toBe("single")
    expect(shapeOf("_private_name")).toBe("snake")
  })
})
