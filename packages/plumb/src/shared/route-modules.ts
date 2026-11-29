import { extname, relative, resolve } from "node:path"

import type { OptionRecord } from "./rule-options.ts"
import { isString } from "./structural.ts"

/*
 * Remix flat-route identity, shared by the rules that reason about nesting and modal names.
 *
 * The route id and parent lookup follow @remix-run/dev's flatRoutesUniversal: a route id is
 * the path under routes/ (dots in a flat file, the folder name for a route folder), and a
 * parent is the longest other id that prefixes it on a . or / boundary. Trailing underscores
 * and pathless layouts need no special case because they live in the id.
 *
 * Remix v2 reads one level: every file at the top of routes/ is a route, and a directory
 * contributes its own name when it holds route.* or index.*. Anything deeper is colocated.
 */

/** Route module extensions, from @remix-run/dev's `routeModuleExts`. */
export const ROUTE_MODULE_EXTENSIONS: ReadonlyArray<string> = [
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".md",
  ".mdx",
]

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u

const ROUTES_MARKER = "/app/routes/"

/**
 * Normalize a path to the forward-slash form used by route ids.
 *
 * @param {string} path - A filesystem path.
 * @returns {string} The path with forward slashes.
 */
export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/")
}

/**
 * The routes directory a file's path implies, or the configured one when it is set.
 *
 * Monorepos keep the Remix app below the repository root, so the path itself is the only
 * reliable default. A repository with another layout sets the `routes` option instead.
 *
 * @param {{ readonly filename: string; readonly configured: string | undefined }} payload - The linted file and the configured routes directory.
 * @returns {string | undefined} The routes directory, or `undefined` when neither source names one.
 */
export function routesDirFor(payload: {
  readonly filename: string
  readonly configured: string | undefined
}): string | undefined {
  if (payload.configured !== undefined) return payload.configured
  const marker = payload.filename.lastIndexOf(ROUTES_MARKER)
  if (marker !== -1) return payload.filename.slice(0, marker + ROUTES_MARKER.length - 1)
  if (payload.filename.startsWith("app/routes/")) return resolve(process.cwd(), "app/routes")
  return undefined
}

/**
 * The `routes` option, resolved against the process working directory.
 *
 * @param {OptionRecord} option - The rule's first options record.
 * @returns {string | undefined} The configured routes directory, or `undefined`.
 */
export function configuredRoutesDir(option: OptionRecord): string | undefined {
  return isString(option.routes) ? resolve(process.cwd(), option.routes) : undefined
}

/**
 * The route id Remix assigns to a file under the routes directory, or `undefined` when the
 * file is not a route module.
 *
 * @param {{ readonly filename: string; readonly routesDir: string }} payload - The linted file and its routes directory.
 * @returns {string | undefined} The route id, or `undefined` when the file is colocated or not a module.
 */
export function routeIdOf(payload: {
  readonly filename: string
  readonly routesDir: string
}): string | undefined {
  const relativePath = normalizePath(relative(payload.routesDir, payload.filename))
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith("../")) return undefined
  const segments = relativePath.split("/")
  const base = segments[segments.length - 1]
  if (base === undefined || base.startsWith(".") || TEST_FILE.test(base)) return undefined
  const extension = extname(base)
  if (!ROUTE_MODULE_EXTENSIONS.includes(extension)) return undefined
  const stem = base.slice(0, -extension.length)
  if (segments.length === 1) return stem
  if (segments.length === 2 && (stem === "route" || stem === "index")) return segments[0]
  return undefined
}

/**
 * The route-id prefixes that can name a parent, longest first.
 *
 * Remix assigns a parent from the longest other route id that prefixes this one on a `.`
 * or `/` boundary. Removing the last segment each step is that lookup without the trie.
 *
 * @param {string} id - The child's route id.
 * @returns {ReadonlyArray<string>} Proper prefixes, longest first.
 */
export function parentPrefixes(id: string): ReadonlyArray<string> {
  const prefixes: Array<string> = []
  let current = id
  for (;;) {
    const cut = Math.max(current.lastIndexOf("."), current.lastIndexOf("/"))
    if (cut <= 0) return prefixes
    current = current.slice(0, cut)
    prefixes.push(current)
  }
}

/**
 * A readable path for a finding, relative to the process working directory when possible.
 *
 * @param {string} file - The module's path.
 * @returns {string} The path shown in a message.
 */
export function displayPath(file: string): string {
  const relativePath = normalizePath(relative(process.cwd(), file))
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith("../")) {
    return normalizePath(file)
  }
  return relativePath
}
