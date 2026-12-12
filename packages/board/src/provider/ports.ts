import { createServer } from "node:net"
import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Data } from "effect"

/**
 * Host-port leases.
 *
 * A bench names a port that must not move between reconcile and publish, and two benches starting
 * at once must never be handed the same one. The record is a small file next to the route table;
 * the collision refusal is the point, not a side effect.
 */

export interface PortRange {
  readonly start: number
  readonly end: number
}

export interface PortLease {
  readonly id: string
  readonly port: number
  readonly leasedAt: string
}

export class PortConflict extends Data.TaggedError("PortConflict")<{
  readonly message: string
}> {}

/** How long a lock may sit before we assume its owner died mid-write. */
const LOCK_STALE_MS = 5_000
const LOCK_ATTEMPTS = 50
const LOCK_DELAY_MS = 20

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const errorCode = (cause: unknown): string | undefined =>
  cause !== null && typeof cause === "object" && "code" in cause
    ? ((cause as { readonly code?: unknown }).code as string | undefined)
    : undefined

/**
 * The default probe. A port is free when a loopback listener can take it; the listener is closed
 * again before the caller allocates, so the answer is a hint, not a reservation.
 */
const probePort = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })

export const portsFile = (home: string): string => join(home, "ports.json")

const lockFile = (home: string): string => portsFile(home) + ".lock"

/**
 * Read defensively: a missing, truncated or hand-edited file is an empty table. A stale lease
 * must not turn into a false conflict, and a corrupt one must not crash a reconcile.
 */
export const readPorts = async (home: string): Promise<ReadonlyArray<PortLease>> => {
  const text = await readFile(portsFile(home), "utf8").catch(() => undefined)
  if (text === undefined) return []
  try {
    const value = JSON.parse(text) as unknown
    if (value === null || typeof value !== "object") return []
    const rows = (value as { ports?: unknown }).ports
    if (!Array.isArray(rows)) return []
    return rows.filter(
      (row): row is PortLease =>
        row !== null &&
        typeof row === "object" &&
        typeof (row as PortLease).id === "string" &&
        typeof (row as PortLease).port === "number" &&
        typeof (row as PortLease).leasedAt === "string",
    )
  } catch {
    return []
  }
}

const writePorts = async (home: string, rows: ReadonlyArray<PortLease>): Promise<void> => {
  const path = portsFile(home)
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp"
  await writeFile(temporary, JSON.stringify({ version: 1, ports: rows }, null, 2) + "\n")
  await rename(temporary, path)
}

const stale = async (path: string): Promise<boolean> => {
  const info = await stat(path).catch(() => undefined)
  if (info === undefined) return true
  return Date.now() - info.mtimeMs > LOCK_STALE_MS
}

/**
 * Take the writer lock, or fail after roughly a second of retries. The lock is a file created
 * exclusively; an old one is removed because a crashed writer leaves nothing else behind.
 */
const acquireLock = async (path: string): Promise<() => Promise<void>> => {
  await mkdir(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      const handle = await open(path, "wx")
      await handle.close()
      return async () => {
        await unlink(path).catch(() => undefined)
      }
    } catch (cause) {
      if (errorCode(cause) !== "EEXIST") throw cause
      if (await stale(path)) await unlink(path).catch(() => undefined)
      else await sleep(LOCK_DELAY_MS)
    }
  }
  throw new PortConflict({
    message: "could not lock " + path + " after " + LOCK_ATTEMPTS + " tries",
  })
}

const withLock = async <A>(home: string, body: () => Promise<A>): Promise<A> => {
  const release = await acquireLock(lockFile(home))
  try {
    return await body()
  } finally {
    await release()
  }
}

export const allocate = async (input: {
  readonly range: PortRange
  readonly taken: ReadonlyArray<number>
  readonly probe: (port: number) => Promise<boolean>
}): Promise<number> => {
  for (let port = input.range.start; port <= input.range.end; port += 1) {
    if (input.taken.includes(port)) continue
    if (await input.probe(port)) return port
  }
  throw new PortConflict({
    message:
      "no free port in " +
      input.range.start +
      "-" +
      input.range.end +
      " (" +
      input.taken.length +
      " leased)",
  })
}

/**
 * Lease one port for one id. The check-and-write pair runs under the lock, and an id that already
 * holds a lease keeps it: re-reconciling a bench must not move its front door.
 */
export const leasePort = async (input: {
  readonly home: string
  readonly id: string
  readonly range: PortRange
  readonly probe?: (port: number) => Promise<boolean>
}): Promise<PortLease> =>
  withLock(input.home, async () => {
    const rows = await readPorts(input.home)
    const existing = rows.find((row) => row.id === input.id)
    if (existing !== undefined) return existing
    const probe = input.probe ?? probePort
    const port = await allocate({ range: input.range, taken: rows.map((row) => row.port), probe })
    const lease: PortLease = { id: input.id, port, leasedAt: new Date().toISOString() }
    await writePorts(input.home, [...rows, lease])
    return lease
  })

/** Release is idempotent: releasing an id that never leased anything is a successful no-op. */
export const releasePort = async (input: {
  readonly home: string
  readonly id: string
}): Promise<void> =>
  withLock(input.home, async () => {
    const rows = await readPorts(input.home)
    const kept = rows.filter((row) => row.id !== input.id)
    if (kept.length === rows.length) return
    await writePorts(input.home, kept)
  })
