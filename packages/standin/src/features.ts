import { createHash } from "node:crypto"

/*
 * Structural features over one corpus item's state, and nothing else.
 *
 * The corpus carries a `label`, a `provenance` sentence and a `question.labelSet`.
 * Every one of them is the answer, so none of them may be read here: a feature is a
 * count or a shape derived from `state` alone. The generator's real signal -- whether a
 * helper body equals the site's source -- is deliberately out of reach too. No source
 * text, no raw identifier and no hash of a name appears in a value, so a feature set
 * this thin is a floor: what structure alone can do, before any learning.
 *
 * The scan is a small deterministic tokenizer, not a parser. It reads the source strings
 * already present in the state (the site source and each helper body) and counts brackets,
 * arguments, token kinds and identifier shapes. Token *shapes* are counted -- camelCase,
 * snake_case, one lowercase word -- which is why `formatAmount` contributes to `camel`
 * and never appears as a name.
 */

/** The bracket depth and body-size buckets are fixed so two runs bucket identically. */
const CHAR_BUCKETS = [40, 80, 160, 320] as const
const LINE_BUCKETS = [1, 2, 3, 5, 9] as const

/** A keyword is a token, not an identifier: counting it as a name would corrupt the shapes. */
const KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "of",
  "return",
  "set",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
])

const LOOP_WORDS = new Set(["for", "while", "do"])
const CONDITIONAL_WORDS = new Set(["if", "else", "switch"])

/** Characters that begin an operator run. `.` is handled beside member access. */
const OPERATOR_CHARS = new Set(["+", "-", "*", "/", "%", "=", "<", ">", "!", "&", "|", "^", "~"])

/** What an identifier token looks like, never what it says. */
export type IdentifierShape = "camel" | "snake" | "single" | "pascal" | "other"

/** Argument counts, bucketed where the difference stops mattering. */
type ArityBucket = "0" | "1" | "2" | "3plus"

const emptyArity = (): Record<ArityBucket, number> => ({ "0": 0, "1": 0, "2": 0, "3plus": 0 })

const arityBucketOf = (arity: number): ArityBucket => {
  if (arity <= 0) return "0"
  if (arity === 1) return "1"
  if (arity === 2) return "2"
  return "3plus"
}

const emptyShapes = (): Record<IdentifierShape, number> => ({
  camel: 0,
  snake: 0,
  single: 0,
  pascal: 0,
  other: 0,
})

const isDigit = (char: string): boolean => char >= "0" && char <= "9"

const isIdentStart = (char: string): boolean =>
  (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_" || char === "$"

const isIdentPart = (char: string): boolean => isIdentStart(char) || isDigit(char)

const isSpace = (char: string): boolean =>
  char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f" || char === "\v"

/**
 * Classify one identifier token by its shape.
 *
 * The order matters: a `_` anywhere but the edge makes a token snake_case even if it
 * also has case changes, and a leading underscore is stripped because `_value` is one
 * word with a marker, not two.
 */
export const shapeOf = (token: string): IdentifierShape => {
  const bare = token.replace(/^[_$]+/, "")
  if (bare.includes("_")) return "snake"
  if (/^[A-Z][A-Za-z0-9]*$/.test(bare)) {
    return /[a-z]/.test(bare.slice(1)) ? "pascal" : "other"
  }
  if (/^[a-z][A-Za-z0-9]*$/.test(bare)) {
    return /[A-Z]/.test(bare.slice(1)) ? "camel" : "single"
  }
  return "other"
}

/** One source string, read structurally. */
interface Scan {
  identifiers: number
  keywords: number
  numbers: number
  strings: number
  templates: number
  operators: number
  calls: number
  members: number
  conditionals: number
  loops: number
  functions: number
  depthMax: number
  depthSum: number
  depths: number
  arityMax: number
  aritySum: number
  arityHistogram: Record<ArityBucket, number>
  arities: number
  shapes: Record<IdentifierShape, number>
  chars: number
  lines: number
}

const emptyScan = (): Scan => ({
  identifiers: 0,
  keywords: 0,
  numbers: 0,
  strings: 0,
  templates: 0,
  operators: 0,
  calls: 0,
  members: 0,
  conditionals: 0,
  loops: 0,
  functions: 0,
  depthMax: 0,
  depthSum: 0,
  depths: 0,
  arityMax: 0,
  aritySum: 0,
  arityHistogram: emptyArity(),
  arities: 0,
  shapes: emptyShapes(),
  chars: 0,
  lines: 0,
})

/**
 * The number of arguments at the `(` at `open`.
 *
 * A second, local pass rather than state carried through the main loop: the main loop
 * never skips a bracket, and threading an argument stack through it would make the
 * depth count and the arity count disagree about malformed input.
 */
const arityAt = (source: string, open: number): number => {
  let depth = 0
  let commas = 0
  let content = false
  let index = open
  const at = (offset: number): string => source.charAt(offset)
  while (index < source.length) {
    const char = at(index)
    if (char === '"' || char === "'" || char === "`") {
      const quote = char
      content = true
      index += 1
      while (index < source.length) {
        const inner = at(index)
        if (inner === "\\") {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      continue
    }
    if (char === "/" && at(index + 1) === "/") {
      while (index < source.length && at(index) !== "\n") index += 1
      continue
    }
    if (char === "(" || char === "[" || char === "{") {
      depth += 1
      if (depth > 1) content = true
      index += 1
      continue
    }
    if (char === ")" || char === "]" || char === "}") {
      depth -= 1
      if (depth === 0) {
        return content ? commas + 1 : 0
      }
      index += 1
      continue
    }
    if (char === "," && depth === 1) {
      commas += 1
      index += 1
      continue
    }
    if (!isSpace(char)) content = true
    index += 1
  }
  return content ? commas + 1 : 0
}

const scanSource = (source: string): Scan => {
  const scan = emptyScan()
  scan.chars = source.length
  scan.lines = source === "" ? 0 : source.split("\n").length
  const at = (offset: number): string => source.charAt(offset)
  let depth = 0
  let index = 0
  while (index < source.length) {
    const char = at(index)
    if (isSpace(char)) {
      index += 1
      continue
    }
    const next = at(index + 1)

    if (char === "/" && next === "/") {
      while (index < source.length && at(index) !== "\n") index += 1
      continue
    }
    if (char === "/" && next === "*") {
      index += 2
      while (index < source.length && !(at(index) === "*" && at(index + 1) === "/")) index += 1
      index = Math.min(index + 2, source.length)
      continue
    }

    if (char === '"' || char === "'" || char === "`") {
      const quote = char
      index += 1
      while (index < source.length) {
        const inner = at(index)
        if (inner === "\\") {
          index += 2
          continue
        }
        if (inner === quote) {
          index += 1
          break
        }
        // An unterminated single or double quote stops at the line; a template may span it.
        if (quote !== "`" && inner === "\n") break
        index += 1
      }
      if (quote === "`") scan.templates += 1
      else scan.strings += 1
      continue
    }

    if (isDigit(char)) {
      const match = /^[0-9][0-9a-zA-Z_.]*/.exec(source.slice(index))
      scan.numbers += 1
      index += match === null ? 1 : match[0].length
      continue
    }

    if (isIdentStart(char)) {
      let end = index + 1
      while (end < source.length && isIdentPart(at(end))) end += 1
      const word = source.slice(index, end)
      index = end
      if (KEYWORDS.has(word)) {
        scan.keywords += 1
        if (LOOP_WORDS.has(word)) scan.loops += 1
        if (CONDITIONAL_WORDS.has(word)) scan.conditionals += 1
        if (word === "function") scan.functions += 1
      } else {
        scan.identifiers += 1
        scan.shapes[shapeOf(word)] += 1
      }
      let ahead = index
      while (ahead < source.length && isSpace(at(ahead))) ahead += 1
      if (at(ahead) === "(") scan.calls += 1
      continue
    }

    if (char === "(" || char === "[" || char === "{") {
      depth += 1
      scan.depthSum += depth
      scan.depths += 1
      if (depth > scan.depthMax) scan.depthMax = depth
      if (char === "(") {
        const arity = arityAt(source, index)
        scan.aritySum += arity
        scan.arityHistogram[arityBucketOf(arity)] += 1
        scan.arities += 1
        if (arity > scan.arityMax) scan.arityMax = arity
      }
      index += 1
      continue
    }

    if (char === ")" || char === "]" || char === "}") {
      depth = depth > 0 ? depth - 1 : 0
      index += 1
      continue
    }

    if (char === "?") {
      if (next === ".") {
        scan.members += 1
        index += 2
      } else if (next === "?") {
        scan.operators += 1
        index += 2
      } else {
        scan.conditionals += 1
        index += 1
      }
      continue
    }

    if (char === "." && isIdentStart(next)) {
      scan.members += 1
      index += 1
      continue
    }

    if (OPERATOR_CHARS.has(char)) {
      let end = index
      while (end < source.length && OPERATOR_CHARS.has(at(end))) end += 1
      if (source.slice(index, end) === "=>") scan.functions += 1
      scan.operators += 1
      index = end
      continue
    }

    index += 1
  }
  return scan
}

const combine = (scans: ReadonlyArray<Scan>): Scan => {
  const total = emptyScan()
  for (const scan of scans) {
    total.identifiers += scan.identifiers
    total.keywords += scan.keywords
    total.numbers += scan.numbers
    total.strings += scan.strings
    total.templates += scan.templates
    total.operators += scan.operators
    total.calls += scan.calls
    total.members += scan.members
    total.conditionals += scan.conditionals
    total.loops += scan.loops
    total.functions += scan.functions
    total.depthMax = Math.max(total.depthMax, scan.depthMax)
    total.depthSum += scan.depthSum
    total.depths += scan.depths
    total.arityMax = Math.max(total.arityMax, scan.arityMax)
    total.aritySum += scan.aritySum
    total.arityHistogram["0"] += scan.arityHistogram["0"]
    total.arityHistogram["1"] += scan.arityHistogram["1"]
    total.arityHistogram["2"] += scan.arityHistogram["2"]
    total.arityHistogram["3plus"] += scan.arityHistogram["3plus"]
    total.arities += scan.arities
    total.shapes.camel += scan.shapes.camel
    total.shapes.snake += scan.shapes.snake
    total.shapes.single += scan.shapes.single
    total.shapes.pascal += scan.shapes.pascal
    total.shapes.other += scan.shapes.other
    total.chars += scan.chars
    total.lines += scan.lines
  }
  return total
}

/** How many thresholds a value clears. Zero means "small", not "missing". */
const bucketOf = (value: number, thresholds: ReadonlyArray<number>): number => {
  let bucket = 0
  for (const threshold of thresholds) if (value >= threshold) bucket += 1
  return bucket
}

const meanOf = (total: number, count: number): number => (count === 0 ? 0 : total / count)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** One atom, reduced to the two source strings and the shape counts a feature may read. */
interface Atom {
  readonly siteSources: ReadonlyArray<string>
  readonly helperBodies: ReadonlyArray<string>
  readonly helperCount: number
  readonly refs: ReadonlyArray<number>
}

const stringsIn = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []

/**
 * Read the atoms out of a state defensively.
 *
 * A stale or hand-edited corpus must produce a zeroed feature row, never a throw: the
 * matrix is a report about a corpus, and a malformed line is not a finding.
 */
const atomsOf = (state: unknown): ReadonlyArray<Atom> => {
  if (!isRecord(state)) return []
  const atoms = state["atoms"]
  if (!isRecord(atoms)) return []
  const out: Array<Atom> = []
  for (const value of Object.values(atoms)) {
    if (!isRecord(value)) continue
    const site = isRecord(value["site"]) ? value["site"] : {}
    const helpers = Array.isArray(value["helpers"]) ? value["helpers"] : []
    const bodies: Array<string> = []
    for (const helper of helpers) {
      if (!isRecord(helper)) continue
      const body = helper["body"]
      if (typeof body === "string") bodies.push(body)
    }
    out.push({
      siteSources: stringsIn([site["source"]]),
      helperBodies: bodies,
      helperCount: helpers.length,
      refs: [stringsIn(site["refs"]).length],
    })
  }
  return out
}

/** The feature vocabulary. Fixed at module load, so every row has the same columns. */
export const FEATURE_NAMES = [
  "atoms.count",
  "atoms.helpers.count",
  "atoms.helpers.max",
  "atoms.refs.count",
  "atoms.refs.max",
  "site.count",
  "site.chars.bucket",
  "site.lines.bucket",
  "site.depth.max",
  "site.depth.mean",
  "site.arity.max",
  "site.arity.mean",
  "site.arity.0",
  "site.arity.1",
  "site.arity.2",
  "site.arity.3plus",
  "site.calls",
  "site.members",
  "site.conditionals",
  "site.loops",
  "site.functions",
  "site.identifiers",
  "site.keywords",
  "site.numbers",
  "site.strings",
  "site.templates",
  "site.operators",
  "site.ident.camel",
  "site.ident.snake",
  "site.ident.single",
  "site.ident.pascal",
  "site.ident.other",
  "site.has.call",
  "site.has.member",
  "site.has.conditional",
  "site.has.loop",
  "helper.chars.bucket.max",
  "helper.lines.bucket.max",
  "helper.depth.max",
  "helper.depth.mean",
  "helper.arity.max",
  "helper.arity.0",
  "helper.arity.1",
  "helper.arity.2",
  "helper.arity.3plus",
  "helper.calls",
  "helper.members",
  "helper.conditionals",
  "helper.loops",
  "helper.functions",
  "helper.identifiers",
  "helper.numbers",
  "helper.strings",
  "helper.ident.camel",
  "helper.ident.snake",
  "helper.ident.single",
  "helper.ident.pascal",
  "helper.ident.other",
  "helper.has.call",
  "helper.has.member",
  "helper.has.conditional",
  "helper.has.loop",
] as const satisfies ReadonlyArray<string>

/** One feature column's name. */
export type FeatureName = (typeof FEATURE_NAMES)[number]

/** A featurised item: the shared vocabulary, and one finite number per name. */
export interface Featurised {
  readonly names: ReadonlyArray<string>
  readonly values: ReadonlyArray<number>
}

const flag = (value: boolean): number => (value ? 1 : 0)

/**
 * The feature values for one item, computed from `item.state` alone.
 *
 * `names` is the module's vocabulary by identity, so no item can invent a column or
 * reorder one. The values are counts, buckets, means and flags: an integer or a
 * fraction of two counts, never a token, a hash or a text fingerprint.
 */
export const featurise = (item: { readonly state: unknown }): Featurised => {
  const atoms = atomsOf(item.state)
  const siteScans = atoms.flatMap((atom) => atom.siteSources.map((source) => scanSource(source)))
  const helperScans = atoms.flatMap((atom) => atom.helperBodies.map((body) => scanSource(body)))
  const site = combine(siteScans)
  const helper = combine(helperScans)

  const values: Record<FeatureName, number> = {
    "atoms.count": atoms.length,
    "atoms.helpers.count": atoms.reduce((total, atom) => total + atom.helperCount, 0),
    "atoms.helpers.max": atoms.reduce((max, atom) => Math.max(max, atom.helperCount), 0),
    "atoms.refs.count": atoms.reduce(
      (total, atom) => total + atom.refs.reduce((sum, refs) => sum + refs, 0),
      0,
    ),
    "atoms.refs.max": atoms.reduce(
      (max, atom) =>
        Math.max(
          max,
          atom.refs.reduce((sum, refs) => Math.max(sum, refs), 0),
        ),
      0,
    ),
    "site.count": siteScans.length,
    "site.chars.bucket": bucketOf(site.chars, CHAR_BUCKETS),
    "site.lines.bucket": bucketOf(site.lines, LINE_BUCKETS),
    "site.depth.max": site.depthMax,
    "site.depth.mean": meanOf(site.depthSum, site.depths),
    "site.arity.max": site.arityMax,
    "site.arity.mean": meanOf(site.aritySum, site.arities),
    "site.arity.0": site.arityHistogram["0"],
    "site.arity.1": site.arityHistogram["1"],
    "site.arity.2": site.arityHistogram["2"],
    "site.arity.3plus": site.arityHistogram["3plus"],
    "site.calls": site.calls,
    "site.members": site.members,
    "site.conditionals": site.conditionals,
    "site.loops": site.loops,
    "site.functions": site.functions,
    "site.identifiers": site.identifiers,
    "site.keywords": site.keywords,
    "site.numbers": site.numbers,
    "site.strings": site.strings,
    "site.templates": site.templates,
    "site.operators": site.operators,
    "site.ident.camel": site.shapes.camel,
    "site.ident.snake": site.shapes.snake,
    "site.ident.single": site.shapes.single,
    "site.ident.pascal": site.shapes.pascal,
    "site.ident.other": site.shapes.other,
    "site.has.call": flag(site.calls > 0),
    "site.has.member": flag(site.members > 0),
    "site.has.conditional": flag(site.conditionals > 0),
    "site.has.loop": flag(site.loops > 0),
    "helper.chars.bucket.max": helperScans.reduce(
      (max, scan) => Math.max(max, bucketOf(scan.chars, CHAR_BUCKETS)),
      0,
    ),
    "helper.lines.bucket.max": helperScans.reduce(
      (max, scan) => Math.max(max, bucketOf(scan.lines, LINE_BUCKETS)),
      0,
    ),
    "helper.depth.max": helper.depthMax,
    "helper.depth.mean": meanOf(helper.depthSum, helper.depths),
    "helper.arity.max": helper.arityMax,
    "helper.arity.0": helper.arityHistogram["0"],
    "helper.arity.1": helper.arityHistogram["1"],
    "helper.arity.2": helper.arityHistogram["2"],
    "helper.arity.3plus": helper.arityHistogram["3plus"],
    "helper.calls": helper.calls,
    "helper.members": helper.members,
    "helper.conditionals": helper.conditionals,
    "helper.loops": helper.loops,
    "helper.functions": helper.functions,
    "helper.identifiers": helper.identifiers,
    "helper.numbers": helper.numbers,
    "helper.strings": helper.strings,
    "helper.ident.camel": helper.shapes.camel,
    "helper.ident.snake": helper.shapes.snake,
    "helper.ident.single": helper.shapes.single,
    "helper.ident.pascal": helper.shapes.pascal,
    "helper.ident.other": helper.shapes.other,
    "helper.has.call": flag(helper.calls > 0),
    "helper.has.member": flag(helper.members > 0),
    "helper.has.conditional": flag(helper.conditionals > 0),
    "helper.has.loop": flag(helper.loops > 0),
  }

  return {
    names: FEATURE_NAMES,
    values: FEATURE_NAMES.map((name) => values[name]),
  }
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
