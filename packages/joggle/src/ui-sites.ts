import { parseSync } from "oxc-parser"
import { lineStarts } from "./workspace.ts"

/**
 * The deterministic half of `joggle/ui-motivation`: find the JSX sites a
 * judgement pass could ask about, and package the evidence a judge needs.
 *
 * Nothing here calls a model and nothing here decides whether a site is
 * decoration. The extractor is deliberately boring so that its output is stable
 * across runs: a candidate list that moves when a model moves cannot be cached,
 * diffed or ratcheted. See docs/ui-motivation.md.
 */

/** What the surrounding branch suggests about the site's state. A hint, never an answer. */
export type UiState = "exceptional" | "in_flight" | "normal" | "none"

/** One element a site competes with: a parent, a sibling. */
export interface UiNeighbour {
  readonly tag: string
  readonly classes: ReadonlyArray<string>
  readonly text: string
}

/** One design-system component and the class vocabulary it brings. */
export interface UiCatalogEntry {
  readonly component: string
  readonly classes: ReadonlyArray<string>
}

/**
 * The evidence envelope. This is the only thing the judgement pass sees, so it
 * has to carry enough context to answer without re-parsing the workspace.
 */
export interface UiSite {
  /** Workspace-relative path, POSIX separators. */
  readonly file: string
  /** 1-based line of the opening tag. */
  readonly line: number
  /** The JSX tag as written: `div`, `Badge`, `motion.div`. */
  readonly tag: string
  /** `className` tokens, split. String literals inside expressions included. */
  readonly classes: ReadonlyArray<string>
  /** Direct JSX text, whitespace-collapsed. */
  readonly text: string
  /** Text of the closest heading before this site in the file, or null. */
  readonly nearestHeading: string | null
  /** The enclosing element, or null at the fragment root. */
  readonly parent: UiNeighbour | null
  /** The parent's other element children. */
  readonly siblings: ReadonlyArray<UiNeighbour>
  /** The deterministic state hint. */
  readonly state: UiState
  /** The design-system vocabulary this site matches or wears. */
  readonly catalog: ReadonlyArray<UiCatalogEntry>
}

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<
  string,
  unknown
>

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string" &&
  typeof (value as { start?: unknown }).start === "number"

const childNodes = (node: Node): ReadonlyArray<Node> => {
  const found: Array<Node> = []
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) found.push(item)
    } else if (isNode(value)) {
      found.push(value)
    }
  }
  return found
}

const arrayAt = (node: Node, key: string): ReadonlyArray<Node> => {
  const value = node[key]
  return Array.isArray(value) ? value.filter(isNode) : []
}

const nodeAt = (node: Node, key: string): Node | undefined => {
  const value = node[key]
  return isNode(value) ? value : undefined
}

const stringAt = (node: Node, key: string): string | undefined => {
  const value = node[key]
  return typeof value === "string" ? value : undefined
}

/** A tag as a reader sees it: `div`, `Badge`, `motion.div`. */
const tagOf = (node: Node): string => {
  switch (node.type) {
    case "JSXIdentifier":
      return stringAt(node, "name") ?? "unknown"
    case "JSXMemberExpression": {
      const object = nodeAt(node, "object")
      const property = nodeAt(node, "property")
      const left = object === undefined ? "unknown" : tagOf(object)
      const right = property === undefined ? "unknown" : tagOf(property)
      return left + "." + right
    }
    case "JSXNamespacedName": {
      const namespace = nodeAt(node, "namespace")
      const name = nodeAt(node, "name")
      const left = namespace === undefined ? "unknown" : tagOf(namespace)
      const right = name === undefined ? "unknown" : tagOf(name)
      return left + ":" + right
    }
    default:
      return "unknown"
  }
}

const isComponent = (tag: string): boolean => /^[A-Z]/.test(tag)

/** Every string literal inside an expression, so `cn("a", ok && "b")` yields both. */
const literalsIn = (node: Node, found: Array<string>): void => {
  if (node.type === "StringLiteral" || node.type === "Literal") {
    const value = stringAt(node, "value")
    if (value !== undefined) found.push(value)
  }
  if (node.type === "TemplateLiteral") {
    for (const quasi of arrayAt(node, "quasis")) {
      const cooked = stringAt(quasi, "cooked") ?? stringAt(quasi, "value")
      if (cooked !== undefined) found.push(cooked)
    }
  }
  for (const child of childNodes(node)) literalsIn(child, found)
}

const splitClasses = (text: string): ReadonlyArray<string> =>
  text.split(/\s+/).filter((token) => token.length > 0)

/** The `className` attribute's tokens, and whether the author wrote one at all. */
const classesOf = (element: Node): { classes: ReadonlyArray<string>; declared: boolean } => {
  const opening = nodeAt(element, "openingElement")
  if (opening === undefined) return { classes: [], declared: false }
  const attribute = arrayAt(opening, "attributes").find(
    (candidate) =>
      candidate.type === "JSXAttribute" &&
      candidate.name !== undefined &&
      isNode(candidate.name) &&
      tagOf(candidate.name) === "className",
  )
  if (attribute === undefined) return { classes: [], declared: false }
  const value = attribute.value === undefined ? undefined : attribute.value
  if (typeof value === "string") return { classes: splitClasses(value), declared: true }
  if (!isNode(value)) return { classes: [], declared: true }
  const literals: Array<string> = []
  literalsIn(value, literals)
  return { classes: literals.flatMap(splitClasses), declared: true }
}

/** Direct JSX text, whitespace-collapsed. Copy inside expressions is not this site's. */
const textOf = (element: Node): string => {
  const parts: Array<string> = []
  for (const child of arrayAt(element, "children")) {
    if (child.type !== "JSXText") continue
    const value = stringAt(child, "value") ?? stringAt(child, "raw")
    if (value !== undefined) parts.push(value)
  }
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

const HEADING = /^h[1-6]$/

/**
 * The signals that make a site worth asking about before a model has seen it.
 *
 * These are evidence, not a verdict: `motion` says "the author spent movement
 * here", not "the movement is decoration". The doc is explicit that motive is
 * judged, so this list names what was seen and lets the question decide what it
 * means. The judgement pass uses it to sort candidates and the tests use it to
 * prove the extractor found the sites the fixture planted.
 */
export const attentionSignals = (site: UiSite): ReadonlyArray<string> => {
  const all = site.classes.join(" ")
  const signals: Array<string> = []
  if (/(^|\s)(animate-|transition|duration-|ease-|pulse|spin|ping|bounce)/.test(all)) {
    signals.push("motion")
  }
  if (/(gradient|bg-clip-text|purple|violet|fuchsia|from-indigo)/.test(all)) {
    signals.push("gradient")
  }
  if (/(uppercase|tracking-wid)/.test(all)) signals.push("uppercase")
  if (/font-mono/.test(all)) signals.push("monospace")
  if (/\p{Extended_Pictographic}/u.test(site.text)) signals.push("emoji")
  const framed = /(border|card|rounded|shadow)/.test(all)
  const parentFramed =
    site.parent !== null && /(border|card|rounded|shadow)/.test(site.parent.classes.join(" "))
  if (framed && parentFramed) signals.push("nested_frame")
  if (
    /(badge|pill)/.test(all) ||
    /(verified|supercharge|unlock|seamless|empower|effortless|delight|world-class|game-chang)/i
      .test(site.text)
  ) {
    signals.push("marketing_copy")
  }
  return signals
}

const EXCEPTIONAL =
  /(error|failed|failure|invalid|denied|unavailable|no results|nothing found|retry|warning)/i
const IN_FLIGHT = /(loading|saving|pending|uploading|syncing|processing)/i

const stateOf = (input: {
  readonly classes: ReadonlyArray<string>
  readonly text: string
  readonly tag: string
  readonly declared: boolean
  readonly ancestors: ReadonlyArray<Node>
}): UiState => {
  const classes = input.classes.join(" ")
  const ancestors = input.ancestors.map((node) => {
    const tag = tagOf(node)
    return tag + " " + classesOf(node).classes.join(" ")
  })
  const branch = ancestors.join(" ")
  if (
    EXCEPTIONAL.test(input.text) ||
    /(alert|error|empty|fallback)/i.test(input.tag) ||
    EXCEPTIONAL.test(branch)
  ) {
    return "exceptional"
  }
  if (
    /(animate-|pulse|spin|ping|bounce|progress)/.test(classes) ||
    /(spinner|skeleton)/i.test(input.tag) ||
    IN_FLIGHT.test(input.text) ||
    IN_FLIGHT.test(branch)
  ) {
    return "in_flight"
  }
  if (!input.declared && input.text.length === 0) return "none"
  return "normal"
}

const CATALOG_PATH = /(^|\/)(components|ui)\//
const COMPONENT_DECLARATION = /(?:export\s+(?:const|function)\s+([A-Z][A-Za-z0-9_]*))/
const CLASS_ATTRIBUTE = /className=(?:"([^"]*)"|'([^']*)')/g

/**
 * The workspace's declared design-system vocabulary.
 *
 * Read from component files under `components/` or `ui/` rather than from the
 * classes in use: a site wearing a catalog component's tailwind on a `div` is
 * the case the catalogue exists to distinguish, so it cannot be derived from the
 * site itself.
 */
export const catalogOf = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>,
): ReadonlyArray<UiCatalogEntry> => {
  const found: Array<UiCatalogEntry> = []
  for (const file of files) {
    if (!CATALOG_PATH.test(file.path)) continue
    const declaration = COMPONENT_DECLARATION.exec(file.text)
    if (declaration === null) continue
    const component = declaration[1]
    if (component === undefined) continue
    const classes: Array<string> = []
    for (const match of file.text.matchAll(CLASS_ATTRIBUTE)) {
      const value = match[1] ?? match[2] ?? ""
      classes.push(...splitClasses(value))
    }
    if (classes.length === 0) continue
    found.push({ component, classes: [...new Set(classes)] })
  }
  return found
}

interface Found {
  readonly node: Node
  readonly ancestors: ReadonlyArray<Node>
  readonly parent: Node | undefined
}

const walk = (node: Node, ancestors: ReadonlyArray<Node>, found: Array<Found>): void => {
  if (node.type === "JSXElement") {
    const parent = ancestors[ancestors.length - 1]
    found.push({ node, ancestors, parent })
    walk(node, [...ancestors, node], found)
    return
  }
  for (const child of childNodes(node)) walk(child, ancestors, found)
}

const lineOf = (starts: ReadonlyArray<number>, offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const value = starts[mid]
    if (value !== undefined && value <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

const neighbourOf = (node: Node): UiNeighbour => {
  const opening = nodeAt(node, "openingElement")
  return {
    tag: tagOf(opening === undefined ? node : opening),
    classes: classesOf(node).classes,
    text: textOf(node),
  }
}

/**
 * Every JSX element carrying enough evidence to be a site, in file then line
 * order.
 *
 * No filtering for "looks decorative": a status label is a site too, and the
 * clean control the tests rely on is exactly the element this function must not
 * drop. The judgement pass decides what a candidate means.
 */
export const extractUiSites = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>,
): ReadonlyArray<UiSite> => {
  const ordered = [...files].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
  const catalog = catalogOf(ordered)
  const sites: Array<UiSite> = []
  for (const file of ordered) {
    if (!file.path.endsWith(".tsx") && !file.path.endsWith(".jsx")) continue
    const parsed = parseSync(file.path, file.text, {
      sourceType: "module",
      lang: file.path.endsWith(".tsx") ? "tsx" : "jsx",
    })
    if (parsed.errors.length > 0 || !isNode(parsed.program)) continue
    const found: Array<Found> = []
    walk(parsed.program, [], found)
    const headings = found
      .filter(({ node }) => {
        const opening = nodeAt(node, "openingElement")
        return opening !== undefined && HEADING.test(tagOf(opening))
      })
      .map(({ node }) => ({ start: node.start, text: textOf(node) }))
      .sort((left, right) => left.start - right.start)
    const starts = lineStarts(file.text)
    for (const { node, ancestors, parent } of found) {
      const opening = nodeAt(node, "openingElement")
      if (opening === undefined) continue
      const tag = tagOf(opening)
      const { classes, declared } = classesOf(node)
      const text = textOf(node)
      if (classes.length === 0 && !(isComponent(tag) && (declared || text.length > 0))) continue
      const heading = headings.filter((candidate) => candidate.start < node.start).at(-1)
      const parentElement = parent === undefined ? undefined : nodeAt(parent, "openingElement")
      const siblingsOfParent =
        parent === undefined
          ? []
          : arrayAt(parent, "children").filter(
              (child) => child.type === "JSXElement" && child.start !== node.start,
            )
      sites.push({
        file: file.path,
        line: lineOf(starts, node.start),
        tag,
        classes,
        text,
        nearestHeading: heading?.text.length === 0 ? null : (heading?.text ?? null),
        parent:
          parentElement === undefined
            ? null
            : {
                tag: tagOf(parentElement),
                classes: parent === undefined ? [] : classesOf(parent).classes,
              },
        siblings: siblingsOfParent.map(neighbourOf),
        state: stateOf({ classes, text, tag, declared, ancestors }),
        catalog: catalog
          .filter(
            (entry) =>
              entry.component === tag || entry.classes.some((token) => classes.includes(token)),
          )
          .slice(0, 8),
      })
    }
  }
  return sites
}
