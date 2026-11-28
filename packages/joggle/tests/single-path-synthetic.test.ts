import { expect, it } from "@effect/vitest"
import { separabilityOf } from "@autotelic/standin"
import { readFileSync } from "node:fs"
import { canonical } from "../src/canonical.ts"
import {
  corpusManifest,
  generate,
  truth,
  type SinglePathFamily,
  type SinglePathState,
  type SyntheticItem,
} from "../src/synthetic/single-path.ts"

/**
 * The verification split: one seed, one count, and every assertion below reads
 * the generator's output rather than the recipe that produced it. A test that
 * re-ran the generator's own branches would agree with itself; these check the
 * predicate against every item the corpus actually holds.
 */
const SEED = 1
const COUNT = 120
const items = generate({ seed: SEED, count: COUNT })
const FAMILIES: ReadonlyArray<SinglePathFamily> = [
  "reimplements",
  "legitimate_local",
  "near_miss",
]

/**
 * The (numeric literals, operators) signature of one item's site source.
 *
 * Read here rather than through standin: the featuriser is shape-generic now, so it
 * does not tokenise source text and has no `site.numbers` column. This test is about
 * what the generator put in the source, so it reads the source.
 */
const numbersOf = (item: SyntheticItem): number => {
  let numbers = 0
  for (const atom of Object.values(item.state.atoms)) {
    numbers += (atom.site.source.match(/\d+(?:\.\d+)?/g) ?? []).length
  }
  return numbers
}

const signatureOf = (item: SyntheticItem): string => {
  let operators = 0
  for (const atom of Object.values(item.state.atoms)) {
    operators += (atom.site.source.match(/[+\-*/%<>=!&|?]+/g) ?? []).length
  }
  return String(numbersOf(item)) + "/" + String(operators)
}

const ofFamily = (family: SinglePathFamily): ReadonlyArray<SyntheticItem> =>
  items.filter((item) => item.provenance.family === family)

const distribution = (family: SinglePathFamily): ReadonlyArray<readonly [string, number]> => {
  const counts = new Map<string, number>()
  for (const item of ofFamily(family)) {
    const signature = signatureOf(item)
    counts.set(signature, (counts.get(signature) ?? 0) + 1)
  }
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right))
}

/** A copy of an item whose helper returns nothing at all. */
const emptied = (item: SyntheticItem): SinglePathState => {
  const first = Object.entries(item.state.atoms)[0]
  if (first === undefined) return item.state
  const [key, atom] = first
  const helper = atom.helpers[0]
  if (helper === undefined) return item.state
  return {
    atoms: {
      [key]: {
        site: atom.site,
        helpers: [
          {
            name: helper.name,
            file: helper.file,
            body: `function ${helper.name}(value) {\n  return\n}`,
          },
        ],
      },
    },
  }
}

it("re-derives every item's label from its state", () => {
  const mismatched = items.filter((item) => truth(item.state) !== item.label)
  expect(mismatched.map((item) => item.provenance.family)).toEqual([])
  expect(items.length).toBe(COUNT)
})

it("is deterministic from the seed alone, and seed-sensitive", () => {
  const replay = corpusManifest({ items: generate({ seed: SEED, count: COUNT }), seed: SEED })
  const current = corpusManifest({ items, seed: SEED })
  const other = corpusManifest({
    items: generate({ seed: 2, count: COUNT }),
    seed: 2,
  })
  expect(replay.corpusHash).toBe(current.corpusHash)
  expect(other.corpusHash).not.toBe(current.corpusHash)
})

it("emits no duplicate state", () => {
  const states = new Set(items.map((item) => canonical(item.state)))
  expect(states.size).toBe(items.length)
  expect(corpusManifest({ items, seed: SEED }).duplicates).toBe(0)
})

it("balances the three families at forty each, and counts the labels the predicate derives", () => {
  const manifest = corpusManifest({ items, seed: SEED })
  expect(manifest.counts.reimplements).toBe(40)
  expect(manifest.counts.near_miss).toBe(40)
  // `near_miss` is a recipe for a legitimate local, so the rule labels are 40/80 by
  // construction. The balance that matters here is the one the generator controls: the
  // three families, which keeps every structural cell represented against both labels.
  expect(manifest.counts.legitimate_local).toBe(80)
  expect(manifest.counts.reimplements + manifest.counts.legitimate_local).toBe(COUNT)
  for (const family of FAMILIES) expect(ofFamily(family)).toHaveLength(40)
})

it("puts zero, one and several numeric literals in every family", () => {
  for (const family of FAMILIES) {
    const counts = new Set(ofFamily(family).map(numbersOf))
    // The first corpus had one literal in every violation and every near miss; a
    // stump on that count separated 64% of the split. Zero, one and several must
    // all be present in all three families for the count to be uninformative.
    expect(counts.has(0)).toBe(true)
    expect(counts.has(1)).toBe(true)
    expect([...counts].some((count) => count >= 2)).toBe(true)
  }
})

it("gives every family the same joint numeric/operator distribution", () => {
  const baseline = distribution("reimplements")
  expect(distribution("legitimate_local")).toEqual(baseline)
  expect(distribution("near_miss")).toEqual(baseline)

  for (const family of FAMILIES) {
    const familyItems = ofFamily(family)
    const byNumbers = new Map<number, number>()
    for (const item of familyItems) {
      const count = numbersOf(item)
      byNumbers.set(count, (byNumbers.get(count) ?? 0) + 1)
    }
    // No literal count may be more than 40% of a family: that is the cell that
    // would let a head learn "count the numbers" instead of the rule.
    for (const support of byNumbers.values()) {
      expect(support).toBeLessThanOrEqual(familyItems.length * 0.4)
    }
  }
})

it("never carries the label or a field naming it inside the state", () => {
  const leaked = items.filter((item) => {
    // The tags are the answer. `JSON.stringify` and not `canonical` because this
    // is what a reader (and a tokenizer) sees, in the order the state has it.
    const text = JSON.stringify(item.state)
    return text.includes("reimplements") || text.includes("legitimate_local")
  })
  expect(leaked.map((item) => item.provenance.family)).toEqual([])
})

it("stamps a stable group on every item and counts the groups in the manifest", () => {
  for (const item of items) {
    // The group is the recipe, not the family: the three families render one plan,
    // so a group spans the labels and a held-out fold has seen none of its structure.
    expect(item.provenance.group.startsWith("single-path/")).toBe(true)
    expect(item.provenance.group.includes("/" + item.provenance.family + "/")).toBe(false)
  }
  const manifest = corpusManifest({ items, seed: SEED })
  const total = Object.values(manifest.groups).reduce((sum, support) => sum + support, 0)
  expect(total).toBe(COUNT)
  // Ten-fold grouped CV needs at least ten groups; the committed corpus has more.
  expect(Object.keys(manifest.groups).length).toBeGreaterThanOrEqual(10)
  // One plan is one group of three items: a matching site and its two negatives.
  expect(Object.values(manifest.groups).every((support) => support === 3)).toBe(true)
})

it("rejects a re-implements item whose helper body was emptied", () => {
  const original = items.find((item) => item.label === "reimplements")
  expect(original).toBeDefined()
  if (original === undefined) return
  const corrupted = emptied(original)
  expect(canonical(corrupted)).not.toBe(canonical(original.state))
  expect(truth(corrupted)).toBe("legitimate_local")
})

it("commits the seed-1 corpus and the manifest that names it", () => {
  const committed = readFileSync(
    new URL("../testdata/single-path-corpus.jsonl", import.meta.url),
    "utf8",
  )
  const manifest = JSON.parse(
    readFileSync(
      new URL("../testdata/single-path-corpus.jsonl.manifest.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>

  expect(committed).toBe(items.map((item) => JSON.stringify(item)).join("\n") + "\n")

  // The manifest is the generator's record: hash, seed, versions, counts and groups.
  // The diversity and separability reports live in standin's matrix artifact instead,
  // because they are measurements of the corpus and not part of its identity.
  expect(manifest).toEqual(corpusManifest({ items, seed: SEED }))
  expect(manifest["generatorVersion"]).toBe("3")

  const report = separabilityOf(
    items.map((item) => ({
      state: item.state,
      label: item.label,
      group: item.provenance.group,
    })),
  )
  expect(report.gate).toBe("pass")
  expect(report.top).toHaveLength(5)
  expect(report.features.every((row) => row.balanced <= 0.55)).toBe(true)
})
