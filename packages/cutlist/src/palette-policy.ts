import { Effect, FileSystem, Order, Path } from "effect"
import { parseSync, type Expression, type Program } from "oxc-parser"
import { str, type TokenSource } from "@autotelic/protocol"

/*
 * The palette policy, read from the guardrail's own source.
 *
 * The guardrail (tools/oxlint/guardrails/palette.cjs in the reference repo) is the rule that
 * decides a stock Tailwind hue is illegal; tokens.md is the document an author reads. They
 * disagreed: 27 colours were listed flat, with no brand families and no suggestion map, so
 * "gray is legal, emerald is not" lived only in the rule.
 *
 * This reader parses the module and extracts the two top-level declarations, BRAND_FAMILIES
 * (a Set literal) and FAMILY_SUGGESTION (an object literal). Source is read, never executed:
 * the guardrail keeps owning the policy, and a missing or renamed declaration degrades to a
 * named problem rather than silently generating the old flat list.
 */

/** One stock Tailwind hue and the brand family a colour should use instead. */
export interface FamilySuggestion {
  readonly family: string
  readonly suggestion: string
}

/** The guardrail's policy, sorted for a deterministic document. */
export interface PalettePolicy {
  readonly brandFamilies: ReadonlyArray<string>
  readonly suggestions: ReadonlyArray<FamilySuggestion>
}

/** The three states a configured palette source can be in. */
export type PalettePolicyRead =
  | { readonly kind: "absent" }
  | { readonly kind: "read"; readonly policy: PalettePolicy }
  | { readonly kind: "unreadable"; readonly reason: string }

/**
 * A string literal's value, or undefined when the expression is not one.
 *
 * @param node - The expression to read.
 * @returns The literal string, or undefined.
 */
const stringOf = (node: Expression | null | undefined): string | undefined => {
  if (node === null || node === undefined || node.type !== "Literal") return undefined
  return str(node.value)
}

/**
 * The string members of an array expression.
 *
 * @param node - The expression to read.
 * @returns The strings, or undefined when an element is not a string literal.
 */
const stringsInArray = (node: Expression | null | undefined): ReadonlyArray<string> | undefined => {
  if (node === null || node === undefined || node.type !== "ArrayExpression") return undefined
  const values: Array<string> = []
  for (const element of node.elements) {
    if (element === null || element.type === "SpreadElement") return undefined
    const value = stringOf(element)
    if (value === undefined) return undefined
    values.push(value)
  }
  return values
}

/**
 * The members of a `new Set([...])` expression.
 *
 * @param node - The expression to read.
 * @returns The set's string members, or undefined when the shape is not a set literal.
 */
const setMembers = (node: Expression | null | undefined): ReadonlyArray<string> | undefined => {
  if (node === null || node === undefined || node.type !== "NewExpression") return undefined
  if (node.callee.type !== "Identifier" || node.callee.name !== "Set") return undefined
  const first = node.arguments[0]
  if (first === undefined || first.type === "SpreadElement") return undefined
  return stringsInArray(first)
}

/**
 * The key/value pairs of the suggestion object literal.
 *
 * @param node - The expression to read.
 * @returns The pairs, or undefined when a property is not a string pair.
 */
const suggestionPairs = (
  node: Expression | null | undefined,
): ReadonlyArray<FamilySuggestion> | undefined => {
  if (node === null || node === undefined || node.type !== "ObjectExpression") return undefined
  const pairs: Array<FamilySuggestion> = []
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed) return undefined
    let family: string | undefined
    if (property.key.type === "Identifier") family = property.key.name
    else if (property.key.type === "Literal") family = str(property.key.value)
    const suggestion = stringOf(property.value)
    if (family === undefined || suggestion === undefined) return undefined
    pairs.push({ family, suggestion })
  }
  return pairs
}

/**
 * The initializer of a top-level variable declaration, or undefined.
 *
 * @param program - The parsed module.
 * @param name - The declared name to find.
 * @returns The initializer expression, or undefined when the name is not declared.
 */
const initializerOf = (program: Program, name: string): Expression | null | undefined => {
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue
    for (const declarator of statement.declarations) {
      if (declarator.id.type === "Identifier" && declarator.id.name === name) return declarator.init
    }
  }
  return undefined
}

/**
 * Read the palette policy out of a guardrail module's source.
 *
 * @param source - The module's text.
 * @returns The sorted policy, or undefined when the two declarations are not readable.
 */
export const decodePalettePolicy = (source: string): PalettePolicy | undefined => {
  const program = parseSync("palette.cjs", source, {
    lang: "jsx",
    sourceType: "module",
  }).program
  const brandFamilies = setMembers(initializerOf(program, "BRAND_FAMILIES"))
  const pairs = suggestionPairs(initializerOf(program, "FAMILY_SUGGESTION"))
  if (brandFamilies === undefined || pairs === undefined) return undefined
  const byFamily = new Map<string, string>()
  for (const pair of pairs) byFamily.set(pair.family, pair.suggestion)
  return {
    brandFamilies: [...new Set(brandFamilies)].sort(Order.String),
    suggestions: [...byFamily]
      .map(([family, suggestion]) => ({ family, suggestion }))
      .sort((left, right) => Order.String(left.family, right.family)),
  }
}

/**
 * Read the configured palette guardrail from disk.
 *
 * @param payload - The project root and the config's token source.
 * @returns The configured policy, or the reason it could not be read.
 */
export const readPalettePolicy = ({
  root,
  source,
}: {
  readonly root: string
  readonly source: TokenSource
}): Effect.Effect<PalettePolicyRead, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (source.palette === undefined) return { kind: "absent" } as const
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const absolute = path.resolve(root, source.palette)
    const exists = yield* Effect.orElseSucceed(fs.exists(absolute), () => false)
    if (!exists) {
      return {
        kind: "unreadable",
        reason: `palette source ${source.palette} does not exist`,
      } as const
    }
    const text = yield* Effect.orElseSucceed(fs.readFileString(absolute), () => "")
    const policy = decodePalettePolicy(text)
    if (policy === undefined) {
      return {
        kind: "unreadable",
        reason: `palette source ${source.palette} declares no readable BRAND_FAMILIES and FAMILY_SUGGESTION`,
      } as const
    }
    return { kind: "read", policy } as const
  })
