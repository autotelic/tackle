/**
 * The board's live route rows.
 *
 * A preview proxy needs one fact per workstream: which host and port answer now. The board
 * owns that fact because it owns the environment record, so a route lives beside the
 * environment under `environments/`, not in a second ledger with its own lifecycle.
 *
 * A row is written when a preview comes up and removed when it stops. Reads are defensive:
 * a malformed or half-written row is no route, never a URL that forwards somewhere wrong.
 */

import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { environmentDir } from "./services.ts"

export interface RouteRow {
  readonly id: string
  readonly host: string
  readonly port: number
  readonly url: string
  readonly updatedAt: string
}

export interface RouteSink {
  list(): Promise<ReadonlyArray<RouteRow>>
  upsert(row: RouteRow): Promise<void>
  remove(id: string): Promise<void>
}

/** One row's file, beside the workstream's environment record. */
export const routeFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(environmentDir(input.home), input.id + ".route.json")

const isRoute = (value: unknown): value is RouteRow => {
  if (typeof value !== "object" || value === null) return false
  const row = value as Record<string, unknown>
  return (
    typeof row["id"] === "string" &&
    row["id"] !== "" &&
    typeof row["host"] === "string" &&
    row["host"] !== "" &&
    typeof row["port"] === "number" &&
    Number.isInteger(row["port"]) &&
    row["port"] > 0 &&
    row["port"] <= 65_535 &&
    typeof row["url"] === "string" &&
    typeof row["updatedAt"] === "string"
  )
}

const readRoute = async (path: string): Promise<RouteRow | undefined> => {
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const decoded = JSON.parse(text) as unknown
    return isRoute(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** One sink per factory home; previews create it with the same home they read the record from. */
export const createRouteSink = (options?: {
  readonly home?: string | undefined
}): RouteSink => {
  const home = options?.home
  return {
    list: async () => {
      const names = await readdir(environmentDir(home)).catch(() => [] as Array<string>)
      const rows: Array<RouteRow> = []
      for (const name of names.sort((left, right) => left.localeCompare(right))) {
        if (!name.endsWith(".route.json")) continue
        const row = await readRoute(join(environmentDir(home), name))
        if (row !== undefined) rows.push(row)
      }
      return rows
    },
    upsert: async (row) => {
      if (!isRoute(row)) throw new TypeError("malformed route row")
      const path = routeFile({ id: row.id, home })
      await mkdir(environmentDir(home), { recursive: true })
      const temporary = path + ".tmp-" + process.pid
      await writeFile(temporary, JSON.stringify(row, null, 2) + "\n")
      await rename(temporary, path)
    },
    remove: async (id) => {
      await unlink(routeFile({ id, home })).catch((cause: unknown) => {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return
        throw cause
      })
    },
  }
}
