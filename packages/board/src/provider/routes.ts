import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { connect } from "node:net"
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

/**
 * A read-modify-write on one JSON file is not safe across processes: two bench reconciles in
 * one deploy read the same table and each writes a copy without the other, so one route
 * disappears. The lock is a separate file created with `wx`; the loser retries. A lock older
 * than ten seconds is stale (a crashed writer) and is removed.
 */
const withRoutesLock = async <A>(home: string, body: () => Promise<A>): Promise<A> => {
  const path = routesFile(home) + ".lock"
  await mkdir(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 500; attempt += 1) {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(path, "wx", 0o600)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
      const info = await stat(path).catch(() => undefined)
      if (info !== undefined && Date.now() - info.mtimeMs > 10_000) {
        await unlink(path).catch(() => {})
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10))
      continue
    }
    try {
      return await body()
    } finally {
      await handle.close().catch(() => {})
      await unlink(path).catch(() => {})
    }
  }
  throw new RoutesError({ message: "routes: timed out waiting for the lock" })
}

/**
 * Whether a local route's front door answers. The proxy forwards to loopback, so that is the
 * address the route claims; a hosted route is opaque and belongs to its provider.
 */
export const routeAnswers = (record: RouteRecord): Promise<boolean> => {
  if (record.backend !== "local") return Promise.resolve(true)
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65_535)
    return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = connect({ port: record.port, host: "127.0.0.1", timeout: 800 })
    let settled = false
    const finish = (answer: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(answer)
    }
    socket.once("connect", () => finish(true))
    socket.once("timeout", () => finish(false))
    socket.once("error", () => finish(false))
  })
}

export interface UpsertRouteOptions {
  /** Injected in tests; the default probes the route's loopback port. */
  readonly probe?: ((record: RouteRecord) => Promise<boolean>) | undefined
}

/**
 * Write a route only while it answers.
 *
 * The ledger is the proxy's reality, so reconcile re-probes before it writes: a bench with no
 * front door (a headless workstream) or a stopped service must not leave a row the proxy will
 * forward into nothing. A dead row for the same id is removed in the same locked write, which is
 * why this is the only place routes are written.
 *
 * @returns whether the route was written; a caller that advertised a URL may need to refuse.
 */
export const upsertRoute = async (
  record: RouteRecord,
  home = factoryHome(),
  options: UpsertRouteOptions = {},
): Promise<boolean> =>
  withRoutesLock(home, async () => {
    const rows = await readRoutes(home)
    const answers = await (options.probe ?? routeAnswers)(record)
    const kept = rows.filter((row) => row.id !== record.id)
    await writeRoutes(answers ? [...kept, record] : kept, home)
    return answers
  })

export const removeRoute = async (id: string, home = factoryHome()): Promise<void> =>
  withRoutesLock(home, async () => {
    const rows = await readRoutes(home)
    await writeRoutes(
      rows.filter((row) => row.id !== id),
      home,
    )
  })

export interface ReprobeRoutesOptions {
  /** Injected in tests; the default probes each local row's loopback port. */
  readonly probe?: ((record: RouteRecord) => Promise<boolean>) | undefined
}

/**
 * Re-probe the whole table and drop every row whose port no longer answers.
 *
 * `upsertRoute` heals the row it was asked to write, but a bench that dies without a reconcile
 * leaves a route nothing revisits. Host-up is the periodic observer: one locked read, every row
 * probed, and the survivors written once. A preview record may not exist for the dead row, so
 * this must not go through the preview surface.
 *
 * @returns the rows that still answer, so a caller can report the ones removed.
 */
export const reprobeRoutes = async (
  home = factoryHome(),
  options: ReprobeRoutesOptions = {},
): Promise<ReadonlyArray<RouteRecord>> =>
  withRoutesLock(home, async () => {
    const rows = await readRoutes(home)
    const probe = options.probe ?? routeAnswers
    const answers = await Promise.all(rows.map((row) => probe(row)))
    const kept = rows.filter((_row, index) => answers[index])
    await writeRoutes(kept, home)
    return kept
  })

/**
 * The machine's proxy facts, written by `stack host up`.
 *
 * `createPreview` needs the public proxy port to record one URL for every reader; without it the
 * only reachable URL is the bench port itself. The file is not a route: it describes the listener
 * that reads the routes, so it lives beside them and is ignored when malformed.
 */
export interface HostConfig {
  readonly domain: string
  readonly proxyPort: number
}

export const hostConfigFile = (home = factoryHome()): string => join(home, "host.json")

export const readHostConfig = async (home = factoryHome()): Promise<HostConfig | undefined> => {
  const text = await readFile(hostConfigFile(home), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text) as unknown
    if (value === null || typeof value !== "object") return undefined
    const config = value as { readonly domain?: unknown; readonly proxyPort?: unknown }
    if (typeof config.domain !== "string" || typeof config.proxyPort !== "number") return undefined
    if (!Number.isInteger(config.proxyPort) || config.proxyPort < 1 || config.proxyPort > 65_535)
      return undefined
    return { domain: config.domain, proxyPort: config.proxyPort }
  } catch {
    return undefined
  }
}

export const writeHostConfig = async (config: HostConfig, home = factoryHome()): Promise<void> => {
  const path = hostConfigFile(home)
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp"
  await writeFile(temporary, JSON.stringify(config, null, 2) + "\n")
  await rename(temporary, path)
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
