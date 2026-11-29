import { defineRule } from "@oxlint/plugins"
import type { ESTree } from "@oxlint/plugins"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import {
  configuredRoutesDir,
  displayPath,
  normalizePath,
  parentPrefixes,
  ROUTE_MODULE_EXTENSIONS,
  routeIdOf,
  routesDirFor,
} from "../shared/route-modules.ts"
import { firstOptionRecord } from "../shared/rule-options.ts"

/*
 * A route file that exists is not a screen that renders.
 *
 * Remix flat routes derive a route id from the file's path under routes/, then assign a
 * parent with the longest other route id that prefixes it on a . or / boundary. The parent
 * renders <Outlet/> or the child never mounts. Types, unit tests and ordinary lint all pass
 * while a modal route sits behind a live URL as dead code.
 *
 * Trailing underscores and pathless layouts need no special case: they live in the id, so
 * concerts_.mine never matches concerts at a boundary, and _auth.login prefixes _auth.
 * The reference is @remix-run/dev's flatRoutesUniversal, not a filename regex.
 *
 * The scan is text, because the parent's AST is not available through the visitor for a
 * file the run may not visit. It errs toward silence: an import, alias, handler or
 * useOutlet() mention counts, and an unreadable parent counts, so a live layout is not
 * reported. The
 * flip side is documented in the rule description: a parent that hides Outlet inside an
 * imported layout component, and the root route outside routes/, are out of scope.
 */

/** A route id and the module path that carries it. */
interface RouteModuleSource {
  readonly id: string
  readonly routesDir: string
}

/**
 * Advance past a quoted string, honoring backslash escapes.
 *
 * @param {string} source - The parent's source text.
 * @param {number} from - The index after the opening quote.
 * @param {'"' | "'"} quote - The opening quote character.
 * @returns {number} The index after the closing quote, or the source length.
 */
function skipQuoted(source: string, from: number, quote: '"' | "'"): number {
  let index = from
  while (index < source.length) {
    const character = source[index]
    if (character === "\\") {
      index += 2
      continue
    }
    if (character === quote) return index + 1
    index += 1
  }
  return index
}

/**
 * Advance past a template literal. Expressions inside ${} are skipped with it: a render
 * expressed through a template literal is not a layout Remix can mount, and a backtick
 * inside an expression is rare enough that silence is the safer error.
 *
 * @param {string} source - The parent's source text.
 * @param {number} from - The index after the opening backtick.
 * @returns {number} The index after the closing backtick, or the source length.
 */
function skipTemplate(source: string, from: number): number {
  let index = from
  while (index < source.length) {
    const character = source[index]
    if (character === "\\") {
      index += 2
      continue
    }
    if (character === "`") return index + 1
    index += 1
  }
  return index
}

/**
 * Advance past a line comment.
 *
 * @param {string} source - The parent's source text.
 * @param {number} from - The index after `//`.
 * @returns {number} The index of the next line, or the source length.
 */
function skipLineComment(source: string, from: number): number {
  const end = source.indexOf("\n", from)
  return end === -1 ? source.length : end + 1
}

/**
 * Advance past a block comment.
 *
 * @param {string} source - The parent's source text.
 * @param {number} from - The index after the opening marker.
 * @returns {number} The index after the closing marker, or the source length.
 */
function skipBlockComment(source: string, from: number): number {
  const end = source.indexOf("*/", from)
  return end === -1 ? source.length : end + 2
}

/**
 * Whether the source names Outlet outside comments and strings.
 *
 * A parent that renders `<Outlet/>` names it here. An import, an alias, `useOutlet()` and
 * any other spelling that contains the word also name it, which keeps this check quiet
 * whenever a reader could be rendering the router outlet indirectly. The scan is a
 * substring on purpose: every near miss is silence, and only a parent whose code never
 * contains the word is reported.
 *
 * @param {string} source - The parent module's source text.
 * @returns {boolean} True when the word appears in code.
 */
export function mentionsOutlet(source: string): boolean {
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (character === "/" && source[index + 1] === "/") {
      index = skipLineComment(source, index + 2)
      continue
    }
    if (character === "/" && source[index + 1] === "*") {
      index = skipBlockComment(source, index + 2)
      continue
    }
    if (character === '"' || character === "'") {
      index = skipQuoted(source, index + 1, character)
      continue
    }
    if (character === "`") {
      index = skipTemplate(source, index + 1)
      continue
    }
    if (source.startsWith("Outlet", index)) return true
    index += 1
  }
  return false
}

/**
 * Existing module files for one route id, strongest first.
 *
 * A flat file wins over a folder, and `route.*` wins over `index.*`, matching Remix's
 * `findConfig` order. A route-id collision is already a build error, so the order only
 * keeps this rule's message pointed at the module Remix would load.
 *
 * @param {RouteModuleSource} routeModuleSource - The routes directory and candidate id.
 * @returns {ReadonlyArray<string>} Existing module paths.
 */
function routeModulesFor(routeModuleSource: RouteModuleSource): ReadonlyArray<string> {
  const direct = ROUTE_MODULE_EXTENSIONS.map((extension) =>
    resolve(routeModuleSource.routesDir, routeModuleSource.id + extension),
  )
  const routeModules = ROUTE_MODULE_EXTENSIONS.map((extension) =>
    resolve(routeModuleSource.routesDir, routeModuleSource.id, "route" + extension),
  )
  const indexModules = ROUTE_MODULE_EXTENSIONS.map((extension) =>
    resolve(routeModuleSource.routesDir, routeModuleSource.id, "index" + extension),
  )
  return [...direct, ...routeModules, ...indexModules].filter((file) => existsSync(file))
}

/** A route module that nests under a parent with no Outlet cannot render. */
export const routeNestedRequiresOutletRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Report a Remix flat route whose nearest parent route module renders no <Outlet/>: the child mounts nowhere, so a live URL can reach dead code. Parents inside the routes directory are checked; the root route, colocated files, and a parent that delegates its layout to an imported component are out of scope.",
    },
    messages: {
      missingOutlet: "nested route cannot render: parent {{parent}} renders no <Outlet/>",
    },
    schema: [
      {
        type: "object",
        properties: {
          routes: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{}],
  },
  createOnce(context) {
    let missingOutletParent: string | undefined
    const sourceCache = new Map<string, string | undefined>()

    return {
      before() {
        missingOutletParent = undefined
        const filename = normalizePath(context.filename)
        const configured = configuredRoutesDir(firstOptionRecord(context.options))
        const routesDir = routesDirFor({ filename, configured })
        if (routesDir === undefined) return false
        const id = routeIdOf({ filename, routesDir })
        if (id === undefined) return false
        let candidates: ReadonlyArray<string> = []
        for (const prefix of parentPrefixes(id)) {
          candidates = routeModulesFor({ id: prefix, routesDir })
          if (candidates.length > 0) break
        }
        const parent = candidates[0]
        if (parent === undefined) return false
        if (!sourceCache.has(parent)) {
          try {
            sourceCache.set(parent, readFileSync(parent, "utf8"))
          } catch {
            sourceCache.set(parent, undefined)
          }
        }
        const source = sourceCache.get(parent)
        if (source === undefined || mentionsOutlet(source)) return false
        missingOutletParent = parent
        return undefined
      },
      Program(node: ESTree.Program) {
        if (missingOutletParent === undefined) return
        context.report({
          node,
          messageId: "missingOutlet",
          data: { parent: displayPath(missingOutletParent) },
        })
      },
    }
  },
})
