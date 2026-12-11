import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { Data, Effect } from "effect"
import { factoryHome } from "./config.ts"
import type { Backend } from "./spec.ts"
import { routeOf, type Route } from "./preview.ts"
import type { Preview } from "./spec.ts"

/**
 * The live route table.
 *
 * The ledger is the board's; this is the stack's view of the same fact for the proxy: one row per
 * bench whose front door answers. A row is written after reconcile and removed on retain, so a
 * stopped bench stops resolving. Writes use a unique temp name; two benches starting together
 * must not rename each other's file.
 */

export interface RouteRecord extends Route {
  readonly id: string
  readonly backend: Backend
  readonly updatedAt: string
}

export class RoutesError extends Data.TaggedError("RoutesError")<{ readonly message: string }> {}

export const routesFile = (home = factoryHome()): string => join(home, "routes.json")

export const readRoutes = async (home = factoryHome()): Promise<ReadonlyArray<RouteRecord>> => {
  const text = await readFile(routesFile(home), "utf8").catch(() => undefined)
  if (text === undefined) return []
  try {
    const value = JSON.parse(text) as unknown
    if (value === null || typeof value !== "object") return []
    const rows = (value as { routes?: unknown }).routes
    if (!Array.isArray(rows)) return []
    return rows.filter(
      (row): row is RouteRecord =>
        row !== null &&
        typeof row === "object" &&
        typeof (row as RouteRecord).id === "string" &&
        typeof (row as RouteRecord).host === "string" &&
        typeof (row as RouteRecord).port === "number" &&
        typeof (row as RouteRecord).url === "string" &&
        typeof (row as RouteRecord).backend === "string",
    )
  } catch {
    return []
  }
}

export const writeRoutes = async (
  rows: ReadonlyArray<RouteRecord>,
  home = factoryHome(),
): Promise<void> => {
  const path = routesFile(home)
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp"
  await writeFile(temporary, JSON.stringify({ routes: rows }, null, 2) + "\n")
  await rename(temporary, path)
}

export const upsertRoute = async (record: RouteRecord, home = factoryHome()): Promise<void> => {
  const rows = await readRoutes(home)
  await writeRoutes([...rows.filter((row) => row.id !== record.id), record], home)
}

export const removeRoute = async (id: string, home = factoryHome()): Promise<void> => {
  const rows = await readRoutes(home)
  await writeRoutes(
    rows.filter((row) => row.id !== id),
    home,
  )
}

/** The proxy's source: the live rows as routes, ignoring the bookkeeping fields. */
export const routesFor = async (home = factoryHome()): Promise<ReadonlyArray<Route>> => {
  const rows = await readRoutes(home)
  return rows.map(({ id: _id, backend: _backend, updatedAt: _updatedAt, ...route }) => route)
}

export const recordOf = (input: {
  readonly id: string
  readonly backend: Backend
  readonly preview: Preview
  readonly now?: Date | undefined
}): RouteRecord | undefined => {
  const route = routeOf(input.preview)
  if (route === undefined) return undefined
  return {
    ...route,
    id: input.id,
    backend: input.backend,
    updatedAt: (input.now ?? new Date()).toISOString(),
  }
}

export const attemptRoutes = <A>(thunk: () => Promise<A>) =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) => new RoutesError({ message: String(cause) }),
  })
