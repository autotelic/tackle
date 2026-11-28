import { createHash } from "node:crypto"

/*
 * Structural features over one corpus item's state, and nothing else.
 *
 * The corpus carries a `label`, a `provenance` sentence and a `question.labelSet`.
 * Every one of them is the answer, so none of them may be read here: a feature is a
 * count or a shape derived from `state` alone.
 *
 * This is deliberately shape-generic. The first version was written against the
 * synthetic `single-path` atoms (`site`, `helpers`, `refs`) and collapsed to a column
 * of constants on the natural `reversal` state (`stage`, `earlier`, `panel`). A
 * featuriser that only knows one generator has measured the generator, not the rule,
 * so the vocabulary below is derived from paths in whatever JSON the state happens to
 * be -- object/array/scalar counts, key-name histograms, string shapes, numeric
 * buckets and the absent markers. No string value, token, hash or copied identifier
 * appears in a name or a number.
 *
 * Names are path-derived: `panel.fields.count` is the length of the array at that
 * path. Array indices collapse to `[]` (`panel.fieldTypes[].types.count`), so two
 * rows whose arrays have different lengths share the same columns. Opaque keys --
 * generated ids such as an atom hash -- collapse the same way, because an id is a
 * value that happens to live in the key position; letting it name a column would put
 * a hash in the vocabulary and give every atom its own feature.
 */

/** Fixed, so two runs bucket identically. Fine enough to separate identifiers. */
const CHAR_BUCKETS = [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256] as const
const LINE_BUCKETS = [1, 2, 3, 4, 5, 6, 8, 10, 16] as const
const WORD_BUCKETS = [1, 2, 3, 4, 5, 6, 8, 12, 16] as const
const NUMBER_BUCKETS = [0, 1, 2, 3, 5, 8, 12, 20, 50, 100, 1000] as const

/** What an identifier token looks like, never what it says. */
export type IdentifierShape = "camel" | "snake" | "kebab" | "single" | "pascal" | "other"

/**
 * The separator styles the string features count.
 *
 * `plain` rather than `none`: the forbidden-token scan is a blunt substring check, and
 * `sep.none` contains the token `one` from a label such as `one_thing`. A feature name
 * must not carry the answer even by accident.
 */
export type Separator = "camel" | "snake" | "kebab" | "plain"

/**
 * Classify one token by its shape.
 *
 * The order matters: a `_` anywhere but the edge makes a token snake_case even if it
 * also has case changes, a kebab is checked first because `-` cannot appear in an
 * identifier, and a leading underscore is stripped because `_value` is one word with
 * a marker, not two.
 */
export const shapeOf = (token: string): IdentifierShape => {
  const bare = token.replace(/^[_$]+/, "")
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(bare)) return "kebab"
  if (bare.includes("_")) return "snake"
  if (/^[A-Z][A-Za-z0-9]*$/.test(bare)) {
    return /[a-z]/.test(bare.slice(1)) ? "pascal" : "other"
  }
  if (/^[a-z][A-Za-z0-9]*$/.test(bare)) {
    return /[A-Z]/.test(bare.slice(1)) ? "camel" : "single"
  }
  return "other"
}

const separatorOf = (value: string): Separator => {
  switch (shapeOf(value)) {
    case "camel":
    case "pascal":
      return "camel"
    case "snake":
      return "snake"
    case "kebab":
      return "kebab"
    default:
      return "plain"
  }
}

/** How many thresholds a value clears. Zero means "small", not "missing". */
const bucketOf = (value: number, thresholds: ReadonlyArray<number>): number => {
  let bucket = 0
  for (const threshold of thresholds) if (value >= threshold) bucket += 1
  return bucket
}

const wordCount = (value: string): number =>
  value.split(/[^A-Za-z0-9]+/).filter((word) => word !== "").length

const lineCount = (value: string): number => (value === "" ? 0 : value.split("\n").length)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * A key worth naming a column after.
 *
 * An opaque key is a value in the key position: atom hashes, uuids and numeric table
 * indices. It is collapsed to `[]` so `atoms[].site.source` is one path for every
 * atom, not one path per atom. Anything with a dot or space is collapsed too, because
 * a dotted name would forge a path segment.
 */
const isPathKey = (key: string): boolean =>
  /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !/^[0-9a-f]{8,}$/i.test(key) && !/^\d+$/.test(key)

/** One subtree's structural totals. */
interface Aggregate {
  objects: number
  arrays: number
  scalars: number
  depth: number
  maxArray: number
}

const aggregateOf = (value: unknown): Aggregate => {
  const total: Aggregate = { objects: 0, arrays: 0, scalars: 0, depth: 0, maxArray: 0 }
  const visit = (entry: unknown, depth: number): void => {
    if (Array.isArray(entry)) {
      total.arrays += 1
      total.depth = Math.max(total.depth, depth)
      total.maxArray = Math.max(total.maxArray, entry.length)
      for (const item of entry) visit(item, depth + 1)
      return
    }
    if (isRecord(entry)) {
      total.objects += 1
      total.depth = Math.max(total.depth, depth)
      for (const item of Object.values(entry)) visit(item, depth + 1)
      return
    }
    total.scalars += 1
  }
  visit(value, 0)
  return total
}

const bump = (facts: Map<string, number>, name: string, delta = 1): void => {
  facts.set(name, (facts.get(name) ?? 0) + delta)
}

const raise = (facts: Map<string, number>, name: string, value: number): void => {
  facts.set(name, Math.max(facts.get(name) ?? 0, value))
}

const lower = (facts: Map<string, number>, name: string, value: number): void => {
  const current = facts.get(name)
  facts.set(name, current === undefined ? value : Math.min(current, value))
}

interface WalkState {
  readonly facts: Map<string, number>
  readonly keyNames: Set<string>
}

const stringFacts = (value: string, path: string, state: WalkState): void => {
  const { facts } = state
  bump(facts, path + ".strings.count")
  bump(facts, "strings.count")

  // The histogram is the feature. A per-path max bucket would mostly restate the
  // histogram with one constant column per path, which is exactly the collapse this
  // pass exists to avoid.
  const chars = bucketOf(value.length, CHAR_BUCKETS)
  bump(facts, path + ".chars.bucket." + String(chars))
  bump(facts, "strings.chars.bucket." + String(chars))

  const lines = bucketOf(lineCount(value), LINE_BUCKETS)
  bump(facts, path + ".lines.bucket." + String(lines))
  bump(facts, "strings.lines.bucket." + String(lines))

  const words = bucketOf(wordCount(value), WORD_BUCKETS)
  bump(facts, path + ".words.bucket." + String(words))
  bump(facts, "strings.words.bucket." + String(words))

  const separator = separatorOf(value)
  bump(facts, path + ".sep." + separator)
  bump(facts, "strings.sep." + separator)

  if (value === "") {
    bump(facts, path + ".empty.count")
    bump(facts, "empty.strings.count")
  }
}

const numberFacts = (value: number | null, path: string, state: WalkState): void => {
  const { facts } = state
  if (value === null || !Number.isFinite(value)) {
    // A NaN or an Infinity is an unresolved marker, not a number.
    bump(facts, path + ".null.count")
    bump(facts, "nulls.count")
    bump(facts, path + ".scalars.count")
    return
  }
  bump(facts, path + ".numbers.count")
  bump(facts, "numbers.count")
  const bucket = bucketOf(Math.abs(value), NUMBER_BUCKETS)
  bump(facts, path + ".number.bucket." + String(bucket))
  bump(facts, "numbers.bucket." + String(bucket))
  lower(facts, path + ".number.min.bucket", bucket)
  raise(facts, path + ".number.max.bucket", bucket)
  lower(facts, "numbers.min.bucket", bucket)
  raise(facts, "numbers.max.bucket", bucket)
  bump(facts, path + ".scalars.count")
}

const walk = (value: unknown, path: string, state: WalkState): void => {
  const { facts } = state
  if (Array.isArray(value)) {
    bump(facts, path + ".count", value.length)
    if (value.length === 0) {
      bump(facts, path + ".empty.count")
      bump(facts, "empty.arrays.count")
    }
    const elementPath = path + "[]"
    for (const entry of value) walk(entry, elementPath, state)
    return
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) {
      bump(facts, path + ".empty.count")
      bump(facts, "empty.objects.count")
    }
    for (const key of keys) {
      const child = value[key]
      if (!isPathKey(key)) {
        // An opaque key is an item, not a name: keep its subtree, drop the id.
        walk(child, path + "[]", state)
        continue
      }
      bump(facts, "keys." + key + ".count")
      state.keyNames.add(key)
      walk(child, path === "" ? key : path + "." + key, state)
    }
    return
  }
  if (value === null) {
    bump(facts, path + ".null.count")
    bump(facts, "nulls.count")
    bump(facts, path + ".scalars.count")
    return
  }
  if (typeof value === "string") {
    stringFacts(value, path, state)
    return
  }
  if (typeof value === "number") {
    numberFacts(value, path, state)
    return
  }
  if (typeof value === "boolean") {
    bump(facts, path + ".bools.count")
    bump(facts, "bools.count")
    bump(facts, path + ".scalars.count")
    return
  }
  // `undefined`, a bigint, a symbol or a function is an absent value, not a feature.
  bump(facts, path + ".null.count")
  bump(facts, "nulls.count")
}

const aggregateFacts = (facts: Map<string, number>, prefix: string, value: unknown): void => {
  const total = aggregateOf(value)
  bump(facts, prefix + ".objects.count", total.objects)
  bump(facts, prefix + ".arrays.count", total.arrays)
  bump(facts, prefix + ".scalars.count", total.scalars)
  raise(facts, prefix + ".depth.max", total.depth)
  raise(facts, prefix + ".array.max", total.maxArray)
}

/** A featurised item: its path-derived names, and one finite number per name. */
export interface Featurised {
  /** Sorted path-derived column names. Sparse: a name absent here is zero elsewhere. */
  readonly names: ReadonlyArray<string>
  readonly values: ReadonlyArray<number>
}

/**
 * The feature values for one item, computed from `item.state` alone.
 *
 * The row is sparse because a path only exists when the state has it. `tableOf` takes
 * the union across rows and zero-fills the rest, so two rows with differently shaped
 * optional branches still land on identical column names.
 */
export const featurise = (item: { readonly state: unknown }): Featurised => {
  const facts = new Map<string, number>()
  const state: WalkState = { facts, keyNames: new Set<string>() }

  if (isRecord(item.state)) {
    aggregateFacts(facts, "state", item.state)
    for (const [key, value] of Object.entries(item.state)) {
      aggregateFacts(facts, isPathKey(key) ? key : "item", value)
    }
    // One walk from the root so a top-level key is also part of the key histogram.
    walk(item.state, "", state)
  } else {
    // A non-object state is still read defensively, never thrown at.
    aggregateFacts(facts, "state", item.state)
    walk(item.state, "state", state)
  }

  const keyOccurrences = [...state.keyNames].reduce(
    (total, key) => total + (facts.get("keys." + key + ".count") ?? 0),
    0,
  )
  facts.set("keys.duplicate.count", Math.max(0, keyOccurrences - state.keyNames.size))

  const names = [...facts.keys()].sort((left, right) => left.localeCompare(right))
  return {
    names,
    values: names.map((name) => facts.get(name) ?? 0),
  }
}

/**
 * The union vocabulary of a set of rows, sorted and deduplicated.
 *
 * A column exists because some row has that path. Every other row contributes a zero,
 * which is what makes a sparse path set a matrix rather than a ragged list.
 */
export const featureNamesOf = (rows: ReadonlyArray<Featurised>): ReadonlyArray<string> => {
  const names = new Set<string>()
  for (const row of rows) for (const name of row.names) names.add(name)
  return [...names].sort((left, right) => left.localeCompare(right))
}

/**
 * A stable hash of the feature vocabulary.
 *
 * Sorted, so two modules declaring the same columns in a different order name the same
 * schema; textual, so an artifact can say which columns its numbers are. Adding a column
 * changes the hash, which is the point: a head trained on the old matrix must not be
 * scored against a new one.
 */
export const featureSchemaHash = (featureNames: ReadonlyArray<string>): string =>
  createHash("sha1")
    .update([...featureNames].sort((left, right) => left.localeCompare(right)).join("\n"))
    .digest("hex")
    .slice(0, 16)
