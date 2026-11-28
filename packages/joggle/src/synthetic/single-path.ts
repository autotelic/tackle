import { atomId } from "../atoms.ts"
import { canonical } from "../canonical.ts"
import { verdictQuestion } from "../rules/single-path.ts"
import { shortHash } from "../state.ts"

/*
 * A synthetic corpus for `joggle/single-path`, and the predicate that labels it.
 *
 * The rule asks one binary question -- does one of the listed helpers build the
 * value this site builds -- and its truth is executable: either the helper
 * covers the call site or it does not. So the corpus does not need a model to
 * label it, and no label here is a person's opinion.
 *
 * Three families, in the rule's own vocabulary:
 *
 *   reimplements       the helper performs what the site performs
 *   legitimate_local   the site's body differs in a way that changes the value
 *   near_miss          the same call shape, and the helper still does not cover it
 *
 * `near_miss` is the adversarial negative. A model that pattern-matches on shape
 * -- `"$" + x.toFixed(2)` on both sides -- answers `reimplements`; the predicate
 * answers `legitimate_local`, because it evaluates both bodies and one of them
 * takes `Math.abs` first. A code-verified label is what makes that
difference visible without asking a model which of the two it sees.
 *
 * The state carries only what the rule's question reads: the site and its
 * helpers. The label lives beside the state, never inside it.
 */

/** The two labels the corpus offers. */
export type SinglePathLabel = "reimplements" | "legitimate_local"

/**
 * Which recipe produced an item. `reimplements` and `legitimate_local` are also
 * labels; `near_miss` is a legitimate-local site built to look reimplemented.
 */
export type SinglePathFamily = SinglePathLabel | "near_miss"

/** The site a rule would see: which unit builds the string, and its source. */
export type SyntheticSite = {
  readonly unit: string
  readonly file: string
  readonly refs: ReadonlyArray<string>
  readonly source: string
}

/** A helper the file already calls, with its body, as the rule sends it. */
export type SyntheticHelper = {
  readonly name: string
  readonly file: string
  readonly body: string
}

/** One atom: the site and the helpers offered against it. */
export type SyntheticAtom = {
  readonly site: SyntheticSite
  readonly helpers: ReadonlyArray<SyntheticHelper>
}

/**
 * The state a question is asked against. It is the atom map and nothing else:
 * a field naming the answer here would make the corpus a lookup, not a test.
 */
export type SinglePathState = {
  readonly atoms: Readonly<Record<string, SyntheticAtom>>
}

/** The rule's question, copied from the rule rather than restated. */
export type SyntheticQuestion = {
  readonly ruleId: "joggle/single-path"
  readonly decisionId: "verdict"
  readonly kind: "Classify"
  readonly labelSet: ReadonlyArray<SinglePathLabel>
  readonly instructions: string
  readonly criteria: Readonly<Record<string, string>>
}

/** Where an item came from, and what the predicate did to label it. */
export type SyntheticProvenance = {
  readonly generator: "single-path"
  readonly generatorVersion: string
  readonly predicateId: "single-path.v1"
  readonly predicateVersion: string
  readonly source: "synthetic"
  readonly truth: string
  readonly family: SinglePathFamily
  /**
   * A stable grouping key, fixed before the family is known to the predicate.
   *
   * Grouped cross-validation needs a split that is not re-derived from the
   * label, so the generator records the recipe (shape, bucket, plan) that built
   * the item. The three families render one plan, so a group spans the labels and
   * its structure is identical in each; a fold that holds the group out has seen
   * none of it.
   */
  readonly group: string
}

/** One line of the corpus: a question, the state, its code-verified label. */
export type SyntheticItem = {
  readonly question: SyntheticQuestion
  readonly state: SinglePathState
  readonly label: SinglePathLabel
  readonly provenance: SyntheticProvenance
}

/** What the predicate concluded, and the sentence describing what it ran. */
export type TruthOutcome = {
  readonly label: SinglePathLabel
  readonly executed: string
}

/** The counts a manifest records, one per generated family. */
export type CorpusCounts = {
  readonly reimplements: number
  readonly legitimate_local: number
  readonly near_miss: number
}

/** The committed record of one corpus emission. */
export type CorpusManifest = {
  readonly corpusHash: string
  readonly seed: number
  readonly generatorVersion: string
  readonly predicateVersion: string
  readonly counts: CorpusCounts
  /** Support per `provenance.group`, sorted by key, for grouped cross-validation. */
  readonly groups: Readonly<Record<string, number>>
  readonly predicateFailures: number
  readonly duplicates: number
}

/** The rule whose question this corpus asks. */
export const SINGLE_PATH_RULE_ID = "joggle/single-path"
/** The generator's version: bumping it retires every committed corpus. */
export const GENERATOR_VERSION = "3"
/** The predicate's name, recorded on every item so a label can be re-derived. */
export const PREDICATE_ID = "single-path.v1"
/** The predicate's version: a changed probe set or evaluator is a new predicate. */
export const PREDICATE_VERSION = "1"

/**
 * The inputs both bodies are evaluated on.
 *
 * Chosen for the edges a formatter gets wrong: negatives (a helper that takes
 * `Math.abs` first), halves (a helper that rounds where the site formats), and
 * values whose decimal part does not survive a binary float (a precision the
 * site and the helper disagree about). Two bodies agreeing on all of them is the
 * predicate's evidence, so the set is part of the predicate's identity.
 */
const PROBES: ReadonlyArray<number> = [
  -1234.5678,
  -2.5,
  -0.5,
  -0.005,
  0,
  0.005,
  0.125,
  1.005,
  2.5,
  12.345,
  999.999,
  1234567.891,
]

/** The site files a generated atom names. */
const SITE_FILES: readonly [string, ...ReadonlyArray<string>] = [
  "src/receipt.ts",
  "src/invoice.ts",
  "src/statement.ts",
  "src/summary.ts",
  "src/balance.ts",
]
/** The units that build the string at the site. */
const UNITS: readonly [string, ...ReadonlyArray<string>] = [
  "renderReceipt",
  "renderInvoice",
  "summariseTotals",
  "printStatement",
  "renderSummary",
  "showBalance",
]
/** The files the helpers already live in. */
const HELPER_FILES: readonly [string, ...ReadonlyArray<string>] = [
  "src/money.ts",
  "src/format.ts",
  "src/amounts.ts",
  "src/currency.ts",
]
/** The helper names a generated atom offers. */
const HELPER_NAMES: readonly [string, ...ReadonlyArray<string>] = [
  "formatAmount",
  "displayTotal",
  "formatMoney",
  "renderAmount",
]
/**
 * The expression recipes a generated site can take.
 *
 * The generator chooses this before the family is chosen,
 * and the same recipe builds the matching body, a near miss and a legitimate
 * local. `numbers` is the count the recipe carries into the site source; it is
 * the feature the first corpus leaked on, so it is now a property of the plan
 * rather than of the label.
 */
type RecipeId =
  | "template"
  | "template-call"
  | "formatted"
  | "rounded"
  | "absolute"
  | "scaled"
  | "scaled-rounded"
  | "scaled-absolute"
  | "ratio"
  | "two-part"

/** The coarse recipe in a group key: enough to group, not enough to name a label. */
type RecipeKind = "template" | "formatted" | "scaled" | "two-part"

/** One expression recipe, and the shape bucket a group key records. */
type Recipe = {
  readonly id: RecipeId
  readonly kind: RecipeKind
  readonly numbers: number
}

const RECIPES: readonly Recipe[] = [
  { id: "template", kind: "template", numbers: 0 },
  { id: "template-call", kind: "template", numbers: 0 },
  { id: "formatted", kind: "formatted", numbers: 1 },
  { id: "rounded", kind: "formatted", numbers: 1 },
  { id: "absolute", kind: "formatted", numbers: 1 },
  { id: "scaled", kind: "scaled", numbers: 2 },
  { id: "scaled-rounded", kind: "scaled", numbers: 2 },
  { id: "scaled-absolute", kind: "scaled", numbers: 2 },
  { id: "ratio", kind: "scaled", numbers: 2 },
  { id: "two-part", kind: "two-part", numbers: 3 },
]

/**
 * The numeric-literal budget, cycled by the plan.
 *
 * Thirty-three percent zero, thirty-three percent one, and the rest two or
 * three: no bucket is more than 40% of a family, so a literal count cannot be
 * read as the label. The first version's every violation and near miss carried
 * a literal; this is the correction.
 */
const NUMBER_CYCLE: readonly number[] = [0, 0, 1, 1, 2, 3]

/**
 * Prefixes, grouped by literal length.
 *
 * A substitution takes the other member of a group, so a semantic change never
 * changes the source length. `"+$"` and `"-$"` are the sign pair; the rest
 * differ by unit or locale, which is what a helper gets wrong.
 */
const PREFIX_GROUPS: readonly (readonly string[])[] = [
  ['"\u0024"', '"\u20ac"', '"\u00a3"'],
  ['"USD "', '"CHF "', '"EUR "'],
  ['"+\u0024"', '"-\u0024"'],
]

/** Suffixes, likewise grouped by length. None is empty, so every shape has a swap. */
const SUFFIX_GROUPS: readonly (readonly string[])[] = [
  ['" USD"', '" EUR"', '" CHF"', '" CAD"'],
  ['" net"', '" tax"', '" due"'],
  ['" (dr)"', '" (cr)"'],
  ['"%"', '"\u2030"'],
]

/** Separators in a two-part rendering; all the same length. */
const SEPARATORS: readonly string[] = ['" / "', '" - "', '" | "']
/** Decimal places a formatter chooses. One character each, so a swap is silent. */
const PRECISIONS: readonly number[] = [0, 1, 2, 3]
/** Scale factors with the same source length, so `* 1.2` -> `* 2.5` changes no count. */
const SCALES: readonly string[] = ["1.2", "2.5", "0.5", "1.8"]
/** Divisors and second-part precisions, likewise length-preserving. */
const RATES: readonly string[] = ["100", "250", "365"]
const SECONDS: readonly number[] = [1, 2, 3]
/** Whitespace, including line breaks, which changes the bytes without changing the value. */
const LAYOUTS: readonly string[] = ["tight", "spaced", "line", "block"]
/** A redundant pair of parentheses, also value-preserving. */
const OUTERS: readonly string[] = ["bare", "wrapped"]
/** A value-preserving string concat on one side; it adds a string and an operator. */
const LEADS: readonly string[] = ["bare", "text"]
const TAILS: readonly string[] = ["bare", "text"]
/** A redundant pair of parentheses around the input. */
const INPUTS: readonly string[] = ["value", "wrapped"]
/** Reference names a site can interpolate; the count is the structural variable. */
const REF_POOL: readonly string[] = ["value", "rate", "total", "digits"]

/**
 * Helper-body preludes, cycled by the plan.
 *
 * The predicate reads only the returned expression, so these statements vary the
 * body's shape -- identifiers, calls, arity, depth, loops, conditionals and literals --
 * without changing the label. None contains the word `return`, because
 * `returnedExpression` takes the first one it finds.
 */
const PRELUDE_STYLES: ReadonlyArray<ReadonlyArray<string>> = [
  [],
  ["const raw_value = value"],
  ["const doubled = value * 2", "const label = value.toString()"],
  ["const MAX = value", "if (value < 0) {", "  value = value", "}"],
  ["for (let step = 0; step < 3; step += 1) {", "  value = value", "}"],
  ["const clamp = (input) => Math.min(0, Math.max(input, 0))"],
  ["const parts = [value, value, value]", "const joined = value.toFixed(2)"],
  ['const unit = "USD"', "const bounded = Math.max(value, 0, 1)"],
  ["const rawText = value", "const nearest = Math.min(value, value)"],
]

/**
 * The semantic side of a rendering: what text surrounds the value and how the
 * number is shaped. Two sides that differ here compute different strings; a
 * substitution changes exactly one field and leaves the expression's structure
 * untouched.
 */
type Side = {
  readonly prefix: string
  readonly suffix: string
  readonly separator: string
  readonly digits: number
  readonly scale: string
  readonly rate: string
  readonly second: number
}

/** The cosmetic choices that change bytes without changing the value. */
type Decoration = {
  readonly layout: string
  readonly outer: string
  readonly lead: string
  readonly tail: string
  readonly input: string
}

/** One plan entry: the structure shared by a matching item and its two negatives. */
type Plan = {
  readonly recipe: Recipe
  readonly side: Side
  readonly site: Decoration
  readonly helper: Decoration
  readonly bucket: number
  readonly siteFile: string
  readonly unit: string
  readonly helperFile: string
  readonly helperName: string
  /** How many atoms the item holds. One is the minimum the rule asks about. */
  readonly atoms: number
  /** How many helper bodies the main atom offers. The first is the plan's own side. */
  readonly helpers: number
  /** How many reference names each site declares. */
  readonly refs: number
  /** Which `PRELUDE_STYLES` entry every helper body carries. */
  readonly prelude: ReadonlyArray<string>
  /** Sites for the extra atoms; each differs semantically from the plan's site. */
  readonly extraSides: ReadonlyArray<Side>
  /** Extra helper sides; each differs semantically from the plan's site. */
  readonly decoySides: ReadonlyArray<Side>
  /** The plan's identity, so a group names the structure and not the label. */
  readonly index: number
}

/** One value an expression evaluates to. Tagged, so narrowing never needs `typeof`. */
type Value =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }

/** One token of a generated expression. */
type Token =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "name"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string }

/**
 * Evaluate one generated expression on one input, or nothing when it cannot be
 * evaluated at all.
 *
 * A hand-written evaluator rather than `eval` or `new Function`: the states are
 * generated, their grammar is this file's, and a corpus tool must not gain the
 * ability to execute arbitrary source because a file asked it to. The grammar is
 * the intersection of what the generator emits -- string and number literals,
 * `value`, `+ * / -`, parentheses, `Math.round`/`Math.abs`, and the member calls
 * on a number or a string that a formatter uses.
 *
 * @param request - the expression source, and the numeric input bound to `value`.
 * @returns the value, or `undefined` when the source is not a well-formed
 *   expression of this grammar or a call is applied to the wrong type.
 */
const evaluateSource = ({
  source,
  probe,
}: {
  readonly source: string
  readonly probe: number
}): Value | undefined => {
  const tokens: Array<Token> = []
  let index = 0
  while (index < source.length) {
    const char = source[index] ?? ""
    if (char === " " || char === "\n" || char === "\t") {
      index += 1
      continue
    }
    if (char === '"') {
      const end = source.indexOf('"', index + 1)
      if (end === -1) return undefined
      tokens.push({ kind: "string", value: source.slice(index + 1, end) })
      index = end + 1
      continue
    }
    if (char >= "0" && char <= "9") {
      let end = index
      while (end < source.length && /[0-9.]/u.test(source[end] ?? "")) end += 1
      const value = Number(source.slice(index, end))
      if (!Number.isFinite(value)) return undefined
      tokens.push({ kind: "number", value })
      index = end
      continue
    }
    if (/[A-Za-z_]/u.test(char)) {
      let end = index
      while (end < source.length && /[A-Za-z0-9_]/u.test(source[end] ?? "")) end += 1
      tokens.push({ kind: "name", value: source.slice(index, end) })
      index = end
      continue
    }
    tokens.push({ kind: "punct", value: char })
    index += 1
  }

  let cursor = 0

  const peek = (): Token | undefined => tokens[cursor]

  const take = (value: string): boolean => {
    const token = tokens[cursor]
    if (token === undefined || token.kind !== "punct" || token.value !== value) return false
    cursor += 1
    return true
  }

  const parseExpression = (): Value | undefined => {
    let left = parseTerm()
    if (left === undefined) return undefined
    let next = peek()
    while (
      next !== undefined && next.kind === "punct" && (next.value === "+" || next.value === "-")
    ) {
      const operator = next.value
      cursor += 1
      const right = parseTerm()
      if (right === undefined) return undefined
      const folded = fold(operator, left, right)
      if (folded === undefined) return undefined
      left = folded
      next = peek()
    }
    return left
  }

  const fold = (operator: string, left: Value, right: Value): Value | undefined => {
    if (operator === "+" && (left.kind === "string" || right.kind === "string")) {
      const asText = left.kind === "string" ? left.value : String(left.value)
      const other = right.kind === "string" ? right.value : String(right.value)
      return { kind: "string", value: asText + other }
    }
    if (left.kind !== "number" || right.kind !== "number") return undefined
    if (operator === "+") return { kind: "number", value: left.value + right.value }
    if (operator === "-") return { kind: "number", value: left.value - right.value }
    if (operator === "*") return { kind: "number", value: left.value * right.value }
    if (operator === "/") return { kind: "number", value: left.value / right.value }
    return undefined
  }

  const parseTerm = (): Value | undefined => {
    let left = parseUnary()
    if (left === undefined) return undefined
    let next = peek()
    while (
      next !== undefined && next.kind === "punct" && (next.value === "*" || next.value === "/")
    ) {
      const operator = next.value
      cursor += 1
      const right = parseUnary()
      if (right === undefined) return undefined
      if (left.kind !== "number" || right.kind !== "number") return undefined
      left = {
        kind: "number",
        value: operator === "*" ? left.value * right.value : left.value / right.value,
      }
      next = peek()
    }
    return left
  }

  const parseUnary = (): Value | undefined => {
    const token = peek()
    if (token !== undefined && token.kind === "punct" && token.value === "-") {
      cursor += 1
      const inner = parseUnary()
      if (inner === undefined || inner.kind !== "number") return undefined
      return { kind: "number", value: -inner.value }
    }
    return parseMember()
  }

  const parseMember = (): Value | undefined => {
    let base = parsePrimary()
    if (base === undefined) return undefined
    let next = peek()
    while (next !== undefined && next.kind === "punct" && next.value === ".") {
      cursor += 1
      const method = tokens[cursor]
      if (method === undefined || method.kind !== "name") return undefined
      cursor += 1
      if (!take("(")) return undefined
      const argument = method.value === "toUpperCase" || method.value === "toLowerCase" ||
          method.value === "trim"
        ? undefined
        : parseExpression()
      if (!take(")")) return undefined
      base = call(base, method.value, argument)
      if (base === undefined) return undefined
      next = peek()
    }
    return base
  }

  const call = (base: Value, method: string, argument: Value | undefined): Value | undefined => {
    if (base.kind === "number") {
      if (method === "toString" && argument === undefined) {
        return { kind: "string", value: String(base.value) }
      }
      if (method === "toFixed" && argument !== undefined && argument.kind === "number") {
        return { kind: "string", value: base.value.toFixed(argument.value) }
      }
      return undefined
    }
    if (argument !== undefined) return undefined
    if (method === "toUpperCase") return { kind: "string", value: base.value.toUpperCase() }
    if (method === "toLowerCase") return { kind: "string", value: base.value.toLowerCase() }
    if (method === "trim") return { kind: "string", value: base.value.trim() }
    return undefined
  }

  const parsePrimary = (): Value | undefined => {
    const token = peek()
    if (token === undefined) return undefined
    if (token.kind === "number" || token.kind === "string") {
      cursor += 1
      if (token.kind === "number") return { kind: "number", value: token.value }
      return { kind: "string", value: token.value }
    }
    if (token.kind === "punct" && token.value === "(") {
      cursor += 1
      const inner = parseExpression()
      if (inner === undefined) return undefined
      return take(")") ? inner : undefined
    }
    if (token.kind === "name" && token.value === "value") {
      cursor += 1
      return { kind: "number", value: probe }
    }
    if (token.kind === "name" && token.value === "Math") {
      cursor += 1
      if (!take(".")) return undefined
      const method = tokens[cursor]
      if (method === undefined || method.kind !== "name") return undefined
      cursor += 1
      if (!take("(")) return undefined
      const argument = parseExpression()
      if (argument === undefined || argument.kind !== "number") return undefined
      if (!take(")")) return undefined
      if (method.value === "round") return { kind: "number", value: Math.round(argument.value) }
      if (method.value === "abs") return { kind: "number", value: Math.abs(argument.value) }
      return undefined
    }
    return undefined
  }

  const parsed = parseExpression()
  if (parsed === undefined || cursor !== tokens.length) return undefined
  return parsed
}

/**
 * The expression a helper body returns, or nothing when it has none.
 *
 * The generator writes one shape -- a `return` statement inside a function --
 * and this reads that shape rather than parsing a function.
 *
 * @param body - the helper body as the atom carries it.
 * @returns the returned expression's source.
 */
const returnedExpression = (body: string): string | undefined => {
  const start = body.indexOf("return")
  if (start === -1) return undefined
  let expression = body.slice(start + "return".length).trim()
  if (expression.endsWith("}")) expression = expression.slice(0, -1).trim()
  if (expression.endsWith(";")) expression = expression.slice(0, -1).trim()
  return expression === "" ? undefined : expression
}

/**
 * Re-derive an item's label from its state alone.
 *
 * Every helper body is evaluated against the site's body on `PROBES`: a helper
 * that produces the same value on every one of them covers the site, so the
 * inline string re-implements a path the file already has. Nothing else is
 * consulted -- no name, no field, no family -- which is what makes the label
 * checkable rather than asserted.
 *
 * `executed` records what ran, so an item can say where its label came from.
 *
 * @param state - the atom map the question was asked against.
 * @returns the label, and the sentence describing the evaluation behind it.
 */
export const evaluate = (state: SinglePathState): TruthOutcome => {
  const agreement = (site: string, expression: string): number => {
    let agreed = 0
    for (const probe of PROBES) {
      const left = evaluateSource({ source: site, probe })
      const right = evaluateSource({ source: expression, probe })
      if (left === undefined || right === undefined) continue
      if (left.kind === "number" && right.kind === "number" && left.value === right.value) {
        agreed += 1
        continue
      }
      if (left.kind === "string" && right.kind === "string" && left.value === right.value) {
        agreed += 1
      }
    }
    return agreed
  }

  let helpers = 0
  let best = 0
  let covered = false
  for (const atom of Object.values(state.atoms)) {
    for (const helper of atom.helpers) {
      helpers += 1
      const expression = returnedExpression(helper.body)
      if (expression === undefined) continue
      const agreed = agreement(atom.site.source, expression)
      if (agreed > best) best = agreed
      if (agreed === PROBES.length) covered = true
    }
  }
  return {
    label: covered ? "reimplements" : "legitimate_local",
    executed:
      "evaluated " +
      String(helpers) +
      " helper body/ies against the site on " +
      String(PROBES.length) +
      " probe input(s); best agreement " +
      String(best) +
      "/" +
      String(PROBES.length),
  }
}

/**
 * The label, re-derived from the state.
 *
 * @param state - the atom map the question was asked against.
 * @returns `reimplements` when a helper covers the site, `legitimate_local` otherwise.
 */
export const truth = (state: SinglePathState): SinglePathLabel => evaluate(state).label

/**
 * Generate a corpus, deterministically, from a seed and a count.
 *
 * The label is `truth`'s answer, never a family's intent: the three families
 * only choose how a shared plan is made true or false, and a recipe that failed
 * to build the state it meant to would be a mislabelled item, not a
 * mislabelled predicate.
 *
 * A plan entry fixes the structure -- shape, side, decorations and names --
 * before a family is chosen. The three families then render the same plan with
 * semantics that either agree or differ, so a structural feature cannot tell
 * which family produced an item. `reimplements` uses the plan's side unchanged;
 * `near_miss` changes exactly one semantic field; `legitimate_local` changes
 * two. Every substitution is length-preserving in the source, so the site's
 * literal and operator counts are the plan's, not the family's.
 *
 * @param request - the PRNG seed and how many items to emit.
 * @returns the items, with the three families present in equal share when the
 *   count permits it.
 */
export const generate = ({
  seed,
  count,
}: {
  readonly seed: number
  readonly count: number
}): ReadonlyArray<SyntheticItem> => {
  // mulberry32: 32 bits of state, no Date, no Math.random, no I/O. The corpus is
  // a function of (seed, count) so two machines produce the same bytes.
  let state = seed >>> 0
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }

  // A fallback makes an empty list a declared impossibility rather than a cast:
  // every caller passes one of the non-empty pools above.
  const pick = <T>(values: ReadonlyArray<T>, fallback: T): T =>
    values[Math.floor(random() * values.length)] ?? fallback

  const renderRecipe = (recipe: RecipeId, side: Side, glue: string, input: string): string => {
    const prefix = side.prefix
    const suffix = side.suffix
    const digits = String(side.digits)
    switch (recipe) {
      case "template":
        return prefix + glue + input + glue + suffix
      case "template-call":
        return prefix + glue + input + ".toString()" + glue + suffix
      case "formatted":
        return prefix + glue + input + ".toFixed(" + digits + ")" + glue + suffix
      case "rounded":
        return prefix +
          glue +
          "Math.round(" +
          input +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "absolute":
        return prefix +
          glue +
          "Math.abs(" +
          input +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "scaled":
        return prefix +
          glue +
          "(" +
          input +
          " * " +
          side.scale +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "scaled-rounded":
        return prefix +
          glue +
          "Math.round(" +
          input +
          " * " +
          side.scale +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "scaled-absolute":
        return prefix +
          glue +
          "Math.abs(" +
          input +
          " * " +
          side.scale +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "ratio":
        return prefix +
          glue +
          "(" +
          input +
          " / " +
          side.rate +
          ").toFixed(" +
          digits +
          ")" +
          glue +
          suffix
      case "two-part":
        return prefix +
          glue +
          input +
          ".toFixed(" +
          digits +
          ")" +
          glue +
          side.separator +
          glue +
          "(" +
          input +
          " * " +
          side.scale +
          ").toFixed(" +
          String(side.second) +
          ")" +
          glue +
          suffix
    }
  }

  /**
   * The whitespace around `+`, including line breaks.
   *
   * A line break is whitespace to the evaluator and a different body size to the
   * scanner, which is exactly the kind of variety a matrix has to see.
   */
  const glueOf = (layout: string): string => {
    if (layout === "spaced") return " + "
    if (layout === "line") return " +\n  "
    if (layout === "block") return "\n  + "
    return "+"
  }

  const render = (recipe: RecipeId, side: Side, decoration: Decoration): string => {
    const input = decoration.input === "wrapped" ? "(value)" : "value"
    const glue = glueOf(decoration.layout)
    const core = renderRecipe(recipe, side, glue, input)
    const led = decoration.lead === "text" ? '""' + glue + core : core
    const tailed = decoration.tail === "text" ? led + glue + '""' : led
    return decoration.outer === "wrapped" ? "(" + tailed + ")" : tailed
  }

  const groupOf = (groups: ReadonlyArray<ReadonlyArray<string>>, value: string): ReadonlyArray<string> =>
    groups.find((group) => group.includes(value)) ?? [value]

  /** One semantic field's alternatives, each differing from the current value. */
  type Substitution = {
    readonly id: string
    readonly options: (side: Side) => ReadonlyArray<Side>
  }

  const prefixOptions = (side: Side): ReadonlyArray<Side> =>
    groupOf(PREFIX_GROUPS, side.prefix)
      .filter((prefix) => prefix !== side.prefix)
      .map((prefix) => ({ ...side, prefix }))

  const suffixOptions = (side: Side): ReadonlyArray<Side> =>
    groupOf(SUFFIX_GROUPS, side.suffix)
      .filter((suffix) => suffix !== side.suffix)
      .map((suffix) => ({ ...side, suffix }))

  const digitOptions = (side: Side): ReadonlyArray<Side> =>
    PRECISIONS.filter((digits) => digits !== side.digits).map((digits) => ({ ...side, digits }))

  const scaleOptions = (side: Side): ReadonlyArray<Side> =>
    SCALES.filter((scale) => scale !== side.scale).map((scale) => ({ ...side, scale }))

  const rateOptions = (side: Side): ReadonlyArray<Side> =>
    RATES.filter((rate) => rate !== side.rate).map((rate) => ({ ...side, rate }))

  const separatorOptions = (side: Side): ReadonlyArray<Side> =>
    SEPARATORS.filter((separator) => separator !== side.separator).map((separator) => ({
      ...side,
      separator,
    }))

  const usesScale = (recipe: RecipeId): boolean =>
    recipe === "scaled" || recipe === "scaled-rounded" || recipe === "scaled-absolute" ||
    recipe === "two-part"

  const categoriesFor = (recipe: Recipe): ReadonlyArray<Substitution> => {
    const categories: Array<Substitution> = [
      { id: "prefix", options: prefixOptions },
      { id: "suffix", options: suffixOptions },
    ]
    if (recipe.numbers > 0) categories.push({ id: "digits", options: digitOptions })
    if (usesScale(recipe.id)) categories.push({ id: "scale", options: scaleOptions })
    if (recipe.id === "ratio") categories.push({ id: "rate", options: rateOptions })
    if (recipe.id === "two-part") {
      categories.push({ id: "separator", options: separatorOptions })
    }
    return categories
  }

  // The categories are distinct fields, so applying them in sequence can never
  // overwrite an earlier change with the site's original value.
  const substitute = (side: Side, recipe: Recipe, count: number): Side => {
    const pool = [...categoriesFor(recipe)]
    let next = side
    for (let step = 0; step < count && pool.length > 0; step += 1) {
      const at = Math.floor(random() * pool.length)
      const category = pool.splice(at, 1)[0]
      if (category === undefined) break
      const options = category.options(next)
      const option = options[Math.floor(random() * options.length)]
      if (option !== undefined) next = option
    }
    return next
  }

  const recipeFor = (numbers: number, cursor: number): Recipe => {
    const candidates = RECIPES.filter((candidate) => candidate.numbers === numbers)
    return candidates[cursor % candidates.length] ?? {
      id: "template",
      kind: "template",
      numbers: 0,
    }
  }

  const randomSide = (): Side => ({
    prefix: pick(PREFIX_GROUPS.flat(), '"\u0024"'),
    suffix: pick(SUFFIX_GROUPS.flat(), '" USD"'),
    separator: pick(SEPARATORS, '" / "'),
    digits: pick(PRECISIONS, 0),
    scale: pick(SCALES, "1.2"),
    rate: pick(RATES, "100"),
    second: pick(SECONDS, 1),
  })

  const randomDecoration = (): Decoration => ({
    layout: pick(LAYOUTS, "tight"),
    outer: pick(OUTERS, "bare"),
    lead: pick(LEADS, "bare"),
    tail: pick(TAILS, "bare"),
    input: pick(INPUTS, "value"),
  })

  const planLength = Math.max(1, Math.ceil(count / 3))
  const cursors = new Map<number, number>()
  const plan: Array<Plan> = []
  for (let index = 0; index < planLength; index += 1) {
    const numbers = NUMBER_CYCLE[index % NUMBER_CYCLE.length] ?? 0
    const cursor = cursors.get(numbers) ?? 0
    cursors.set(numbers, cursor + 1)
    const recipe = recipeFor(numbers, cursor)
    const side = randomSide()
    // Structure is chosen here, before a family is chosen: atoms, helpers, refs and
    // the helper prelude are the plan's, so the three renderings of one plan cannot
    // differ in any column a structural feature reads.
    const atoms = 1 + (index % 3)
    const helpers = 1 + (index % 4)
    plan.push({
      recipe,
      side,
      site: randomDecoration(),
      helper: randomDecoration(),
      bucket: index % 4,
      siteFile: pick(SITE_FILES, "src/receipt.ts"),
      unit: pick(UNITS, "renderReceipt"),
      helperFile: pick(HELPER_FILES, "src/money.ts"),
      helperName: pick(HELPER_NAMES, "formatAmount"),
      atoms,
      helpers,
      refs: 1 + (index % REF_POOL.length),
      prelude: PRELUDE_STYLES[index % PRELUDE_STYLES.length] ?? [],
      // A substitution is length-preserving, so a decoy or an extra site changes the
      // value and not the shape. Every one of them differs from the plan's site.
      extraSides: Array.from({ length: atoms - 1 }, () => substitute(side, recipe, 1)),
      decoySides: Array.from({ length: helpers - 1 }, (_, at) =>
        substitute(side, recipe, 1 + (at % 2)),
      ),
      index,
    })
  }

  const bodyOf = (name: string, expression: string, prelude: ReadonlyArray<string>): string =>
    "function " + name + "(value) {\n" +
    prelude.map((line) => "  " + line + "\n").join("") +
    "  return " + expression + "\n}"

  const build = (family: SinglePathFamily, entry: Plan): SyntheticItem => {
    const helperSide = family === "reimplements"
      ? entry.side
      : substitute(entry.side, entry.recipe, family === "near_miss" ? 1 : 2)
    const helperSides = [helperSide, ...entry.decoySides]

    const atomOf = (siteSide: Side): SyntheticAtom => {
      const siteExpression = render(entry.recipe.id, siteSide, entry.site)
      const helpers = helperSides.map((side, at) => {
        const name = at === 0 ? entry.helperName : entry.helperName + String(at + 1)
        return {
          name,
          file: entry.helperFile,
          body: bodyOf(name, render(entry.recipe.id, side, entry.helper), entry.prelude),
        }
      })
      return {
        site: {
          unit: entry.unit,
          file: entry.siteFile,
          refs: REF_POOL.slice(0, entry.refs),
          source: siteExpression,
        },
        helpers,
      }
    }

    const atoms: Record<string, SyntheticAtom> = {}
    const atom = atomOf(entry.side)
    const id = atomId(atom)
    atoms[id] = atom
    // An extra atom carries a site and no helpers: its site is a second structural
    // observation the rule can be asked about, and a helper list of its own would be a
    // second chance to cover the plan's site by accident.
    for (const extraSide of entry.extraSides) {
      const extra: SyntheticAtom = {
        site: {
          unit: entry.unit,
          file: entry.siteFile,
          refs: REF_POOL.slice(0, entry.refs),
          source: render(entry.recipe.id, extraSide, entry.site),
        },
        helpers: [],
      }
      atoms[atomId(extra)] = extra
    }
    const question = verdictQuestion(id)
    const itemState: SinglePathState = { atoms }
    return {
      question: {
        ruleId: SINGLE_PATH_RULE_ID,
        decisionId: "verdict",
        kind: "Classify",
        // The rule's third criterion (`not_a_derivation`) is carried with the
        // question; a generated state is always a derived display value, so the
        // corpus offers the two labels a site can be judged between.
        labelSet: ["reimplements", "legitimate_local"],
        instructions: question.instructions,
        criteria: question.criteria,
      },
      state: itemState,
      label: truth(itemState),
      provenance: {
        generator: "single-path",
        generatorVersion: GENERATOR_VERSION,
        predicateId: PREDICATE_ID,
        predicateVersion: PREDICATE_VERSION,
        source: "synthetic",
        truth: evaluate(itemState).executed,
        family,
        // The plan, not the family: the three renderings share one structure, so a
        // fold that holds a group out has seen none of that structure on either label.
        group: "single-path/" + entry.recipe.kind + "/" + String(entry.bucket) + "/" + String(entry.index),
      },
    }
  }

  const families: ReadonlyArray<SinglePathFamily> = [
    "reimplements",
    "legitimate_local",
    "near_miss",
  ]
  type Request = { readonly family: SinglePathFamily; readonly plan: Plan }
  const requests: Array<Request> = []
  for (let index = 0; index < count; index += 1) {
    const entry = plan[Math.floor(index / 3)]
    if (entry === undefined) continue
    requests.push({
      family: families[index % families.length] ?? "reimplements",
      plan: entry,
    })
  }
  // Shuffled, so the sequence carries no label pattern a classifier could read
  // off the line number.
  for (let index = requests.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1))
    const held = requests[index]
    const swapped = requests[other]
    if (held === undefined || swapped === undefined) continue
    requests[index] = swapped
    requests[other] = held
  }

  const items: Array<SyntheticItem> = []
  const seen = new Set<string>()
  for (const request of requests) {
    let item = build(request.family, request.plan)
    // Two identical states would be one observation counted twice, and a
    // majority baseline measured on them would be measured on the duplicate.
    for (let attempt = 0; attempt < 64 && seen.has(canonical(item.state)); attempt += 1) {
      item = build(request.family, request.plan)
    }
    seen.add(canonical(item.state))
    items.push(item)
  }
  return items
}

/**
 * The manifest for one emission.
 *
 * `corpusHash` is over the sorted canonical JSON of the items, so a reordering
 * of lines cannot claim a new corpus and a changed byte cannot hide behind one.
 *
 * @param request - the emitted items and the seed that produced them.
 * @returns the manifest, including the counts `near_miss` is not a label but a
 *   recipe, so it is counted from provenance while the labels are counted from
 *   `label`, and the group supports a grouped cross-validation needs.
 */
export const corpusManifest = ({
  items,
  seed,
}: {
  readonly items: ReadonlyArray<SyntheticItem>
  readonly seed: number
}): CorpusManifest => {
  let reimplements = 0
  let legitimateLocal = 0
  let nearMiss = 0
  let predicateFailures = 0
  const canonicalStates = new Set<string>()
  const canonicalItems: Array<string> = []
  const groupCounts = new Map<string, number>()
  for (const item of items) {
    if (item.label === "reimplements") reimplements += 1
    else legitimateLocal += 1
    if (item.provenance.family === "near_miss") nearMiss += 1
    if (truth(item.state) !== item.label) predicateFailures += 1
    groupCounts.set(item.provenance.group, (groupCounts.get(item.provenance.group) ?? 0) + 1)
    canonicalStates.add(canonical(item.state))
    canonicalItems.push(canonical(item))
  }
  const groups: Record<string, number> = {}
  for (const group of [...groupCounts.keys()].sort((left, right) => left.localeCompare(right))) {
    groups[group] = groupCounts.get(group) ?? 0
  }
  return {
    corpusHash: shortHash(
      canonicalItems.sort((left, right) => left.localeCompare(right)).join("\n"),
    ),
    seed,
    generatorVersion: GENERATOR_VERSION,
    predicateVersion: PREDICATE_VERSION,
    counts: {
      reimplements,
      legitimate_local: legitimateLocal,
      near_miss: nearMiss,
    },
    groups,
    predicateFailures,
    duplicates: items.length - canonicalStates.size,
  }
}
