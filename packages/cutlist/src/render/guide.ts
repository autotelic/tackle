import type { CompositionPattern } from "@autotelic/protocol"

/*
 * The composition guide that heads RECIPES.md.
 *
 * A per-part recipe says what exists and how to call it. It does not say how to build the
 * next composed component, so every worker rebuilt the shape from a neighbouring file. This
 * guide is the shared shape: the file tree, the tripartite value, the hook, and the exports.
 * Atom requirements belong to the doctrine's layers (requires / htmlAllowed), not here.
 */

const DEFAULT_VALUE_KEYS = ["state", "actions", "meta"]

/**
 * The Markdown lines for the composition guide.
 *
 * @param composition - The repo's declared composition pattern.
 * @returns The guide's lines, ready to insert into RECIPES.md.
 */
export const renderCompositionGuide = (composition: CompositionPattern): ReadonlyArray<string> => {
  const keys = composition.valueKeys ?? DEFAULT_VALUE_KEYS
  const provider = "<Name>" + composition.providerSuffix
  const lines: Array<string> = [
    "## build a composed component",
    "",
    "A composed component is a context, a provider, parts, and one dot-notation object. Every entry under compositions below is an instance; this is the shape they share.",
    "",
    "### files",
    "",
    "~~~text",
    "components/<name>/",
    "  context.tsx      createContext and a use<Name>() guard",
    "  provider.tsx     " + provider + " builds the value",
    "  parts.tsx        the parts, reading the hook",
    "  index.ts         export const <Name> = { " + composition.providerSuffix + ", ...parts }",
    "~~~",
    "",
    "### the value",
    "",
    "~~~tsx",
    "const value = {",
  ]
  for (const key of keys) lines.push("  " + key + ": { ... },")
  lines.push(
    "}",
    "~~~",
    "",
    "### the hook",
    "",
    "~~~tsx",
    "export function " + composition.hookPrefix + "<Name>() {",
    "  const value = useContext(<Name>Context)",
    '  if (value === undefined) throw new Error("<Name>.* must be within <Name>.' +
      composition.providerSuffix +
      '")',
    "  return value",
    "}",
    "~~~",
    "",
    "### exports",
    "",
    "~~~tsx",
    "export const <Name> = { " + composition.providerSuffix + ", Fields, Submit }",
    "~~~",
    "",
  )

  if (composition.memoization === "manual") {
    lines.push(
      "### memoization",
      "",
      "This repo runs React without the compiler: wrap each action in useCallback and the context value in useMemo. The exemplar says the compiler handles it; that line does not apply here.",
      "",
      "~~~tsx",
      "const save = useCallback(() => { ... }, [dependencies])",
      "const value = useMemo(() => ({ ... }), [state, actions, meta])",
      "~~~",
      "",
    )
  } else if (composition.memoization === "compiler") {
    lines.push(
      "### memoization",
      "",
      "This repo trusts the React Compiler: do not hand-wrap every action. The exemplar's guidance applies.",
      "",
    )
  }

  if (composition.exemplar !== undefined) {
    lines.push("### reference", "", composition.exemplar, "")
  }

  return lines
}
