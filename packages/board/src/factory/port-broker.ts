/**
 * The tailnet port broker.
 *
 * Every exposed product port in the factory comes from here. A sandbox never
 * chooses a number: `lease` asks the OS for a free port, binds it on the tailnet
 * address (not only loopback), and records the lease so the board preview, a
 * restart, and a second factory all resolve the same port from the same file.
 *
 * The ledger is a file under the factory home, not a handle in memory, so a
 * crashed pass leaves something to release and a restart can re-read its lease.
 * Host port 3000 is refused outright: it is the host app's port, and a sandbox
 * that took it would look like success while serving the wrong product.
 *
 * This is the broker half of `docs/sandbox-orbs-plan.md` (port broker); it knows
 * nothing about Docker. A bench provider leases through it; the old Docker-shaped adapter retired
 * with ADR 0022.
 */

import { createServer } from "node:net"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { factoryHome } from "./store.ts"

/** The host port the factory's own web app owns; a sandbox may never take it. */
export const RESERVED_HOST_PORTS: ReadonlyArray<number> = [3000]

export interface PortLease {
  readonly factory: string
  readonly sandbox: string
  readonly hostPort: number
  readonly guestPort: number
  readonly url: string
  readonly leasedAt: string
}

export interface LeaseInput {
  readonly factory: string
  readonly sandbox: string
  readonly guestPort: number
}

/** Ask the OS for a free port on `host`. Injectable so a test never binds a real one. */
export type PortProbe = (host: string) => Promise<number>

export const probeFreePort: PortProbe = (host) =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once("error", reject)
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address()
      if (typeof address !== "object" || address === null) {
        server.close(() => reject(new Error("port probe returned no address")))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })

export interface PortBrokerOptions {
  readonly home?: string | undefined
  /** The tailnet address a sandbox app is bound to and reached through. */
  readonly host?: string | undefined
  readonly probe?: PortProbe | undefined
  readonly now?: (() => Date) | undefined
}

export interface PortBroker {
  lease(input: LeaseInput): Promise<PortLease>
  release(factory: string): Promise<void>
  get(factory: string): Promise<PortLease | undefined>
  list(): Promise<ReadonlyArray<PortLease>>
}

export class PortLeaseRefused extends Error {
  readonly port: number

  constructor(port: number) {
    super(`host port ${port} is reserved and cannot be leased to a sandbox`)
    this.port = port
    this.name = "PortLeaseRefused"
  }
}

export const portLedgerFile = (home: string = factoryHome()): string =>
  join(home, "sandboxes", "ports.json")

const isLease = (value: unknown): value is PortLease => {
  if (typeof value !== "object" || value === null) return false
  const lease = value as Record<string, unknown>
  return (
    typeof lease["factory"] === "string" &&
    typeof lease["sandbox"] === "string" &&
    typeof lease["hostPort"] === "number" &&
    typeof lease["guestPort"] === "number" &&
    typeof lease["url"] === "string" &&
    typeof lease["leasedAt"] === "string"
  )
}

/** Malformed ledger reads as empty: a stale file must degrade to silence. */
export const readLeases = async (
  home: string = factoryHome(),
): Promise<ReadonlyArray<PortLease>> => {
  const text = await readFile(portLedgerFile(home), "utf8").catch(() => undefined)
  if (text === undefined) return []
  try {
    const decoded = JSON.parse(text) as unknown
    if (typeof decoded !== "object" || decoded === null) return []
    const leases = (decoded as Record<string, unknown>)["leases"]
    if (!Array.isArray(leases)) return []
    return leases.filter(isLease)
  } catch {
    return []
  }
}

const writeLeases = async (home: string, leases: ReadonlyArray<PortLease>): Promise<void> => {
  const file = portLedgerFile(home)
  await mkdir(dirname(file), { recursive: true })
  const body = JSON.stringify({ version: 1, leases }, null, 2) + "\n"
  const temporary = file + ".tmp"
  await writeFile(temporary, body, "utf8")
  await rename(temporary, file)
}

const tailnetHost = (): string => process.env["TACKLE_TAILNET_HOST"] ?? "127.0.0.1"

export const urlFor = (input: {
  readonly host: string
  readonly hostPort: number
  readonly token?: string | undefined
}): string => {
  const base = `http://${input.host}:${input.hostPort}`
  return input.token === undefined ? base : `${base}/?token=${input.token}`
}

/**
 * One allocator per factory home. Leases are written under a serial queue so two
 * sandboxes starting in one pass cannot probe the same free port and both win.
 */
export const createPortBroker = (options: PortBrokerOptions = {}): PortBroker => {
  const home = options.home ?? factoryHome()
  const host = options.host ?? tailnetHost()
  const probe = options.probe ?? probeFreePort
  const now = options.now ?? (() => new Date())

  let tail: Promise<unknown> = Promise.resolve()
  const serial = <A>(work: () => Promise<A>): Promise<A> => {
    const next = tail.then(work, work)
    tail = next.catch(() => undefined)
    return next
  }

  const leaseOnce = async (input: LeaseInput): Promise<PortLease> => {
    const leases = await readLeases(home)
    const existing = leases.find(
      (lease) => lease.factory === input.factory && lease.sandbox === input.sandbox,
    )
    // A restart keeps its port; a moved guest port is a new lease.
    if (existing !== undefined && existing.guestPort === input.guestPort) return existing

    const taken = new Set(leases.map((lease) => lease.hostPort))
    let hostPort = 0
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = await probe(host)
      if (RESERVED_HOST_PORTS.includes(candidate)) continue
      if (taken.has(candidate)) continue
      hostPort = candidate
      break
    }
    if (hostPort === 0) throw new Error(`no free tailnet port on ${host}`)
    if (RESERVED_HOST_PORTS.includes(hostPort)) throw new PortLeaseRefused(hostPort)

    const lease: PortLease = {
      factory: input.factory,
      sandbox: input.sandbox,
      hostPort,
      guestPort: input.guestPort,
      url: urlFor({ host, hostPort }),
      leasedAt: now().toISOString(),
    }
    const next = [...leases.filter((one) => one.factory !== input.factory), lease]
    await writeLeases(home, next)
    return lease
  }

  return {
    lease: (input) => serial(() => leaseOnce(input)),
    release: (factory) =>
      serial(async () => {
        const leases = await readLeases(home)
        const next = leases.filter((lease) => lease.factory !== factory)
        if (next.length === leases.length) return
        await writeLeases(home, next)
      }),
    get: async (factory) => (await readLeases(home)).find((lease) => lease.factory === factory),
    list: () => readLeases(home),
  }
}
