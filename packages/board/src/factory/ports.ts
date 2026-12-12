/**
 * Port ledger for a workstream's stack.
 *
 * A workstream owns a block of four reserved ports — ui, rest, db, proxy — and
 * owns it for life. Allocation is once, at claim time, and the block is stored
 * on the workstream record so a later restart cannot hand the same port to a
 * second workstream. Two workstreams must never share a port: a preview router
 * (a later slice) routes by port, so a collision is a misroute, not a bind
 * error.
 *
 * Nothing here knows about a database. The caller passes the blocks already
 * recorded, and persists the one that comes back.
 */

export interface PortBlock {
  readonly ui: number
  readonly rest: number
  readonly db: number
  readonly proxy: number
}

/** Fields in the order they are allocated, so a block always reads the same. */
export const PORT_FIELDS = ["ui", "rest", "db", "proxy"] as const

export type PortField = (typeof PORT_FIELDS)[number]

/** First port a block may occupy. Kept above the ephemeral floor's common ranges. */
export const PORT_BLOCK_BASE = 21000

/** Every block is this wide, so the block index is arithmetic, not a search. */
export const PORT_BLOCK_STRIDE = 4

export class PortExhausted extends Error {
  readonly limit: number

  constructor(limit: number) {
    super(`no free port block below ${limit}`)
    this.limit = limit
    this.name = "PortExhausted"
  }
}

export class PortCollision extends Error {
  readonly port: number

  constructor(port: number) {
    super(`port ${port} is already reserved by another workstream`)
    this.port = port
    this.name = "PortCollision"
  }
}

const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535

/** The block a slot hands out. Deterministic, and independent of what is in use. */
export const blockForSlot = (slot: number): PortBlock => {
  if (!Number.isInteger(slot) || slot < 0) throw new RangeError(`bad port slot ${slot}`)
  const base = PORT_BLOCK_BASE + slot * PORT_BLOCK_STRIDE
  return { ui: base, rest: base + 1, db: base + 2, proxy: base + 3 }
}

export const blockPorts = (block: PortBlock): readonly number[] =>
  PORT_FIELDS.map((field) => block[field])

/**
 * Whether nothing answers on a port, asked by connecting rather than by `docker ps`.
 *
 * colima's host forward drops while the container still reports healthy, so the only question
 * worth asking is the one the pass will ask in twenty minutes: does the port answer?
 */
export const portRefuses = async (input: {
  readonly port: number
  readonly host?: string | undefined
  readonly timeoutMs?: number | undefined
}): Promise<boolean> => {
  const { connect } = await import("node:net")
  return new Promise((resolve) => {
    const socket = connect({
      port: input.port,
      host: input.host ?? "127.0.0.1",
      timeout: input.timeoutMs ?? 800,
    })
    let settled = false
    const finish = (refused: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(refused)
    }
    socket.once("connect", () => finish(false))
    socket.once("timeout", () => finish(true))
    socket.once("error", () => finish(true))
  })
}

/** The refusal a pass gets when its fixture is silent: the state, the port, and the fix. */
export const fixtureRefusal = (fixture: {
  readonly host?: string | undefined
  readonly port: number
  readonly start?: string | undefined
}): string =>
  "FixtureUnreachable: " +
  (fixture.host ?? "127.0.0.1") +
  ":" +
  String(fixture.port) +
  " refused — run `" +
  (fixture.start ?? "pnpm test:start") +
  "` (colima publish can drop while the container reports healthy; see AUT-667)"

const overlaps = (a: PortBlock, b: PortBlock): boolean => {
  const taken = new Set(blockPorts(a))
  return blockPorts(b).some((port) => taken.has(port))
}

/**
 * The first slot whose block touches nothing already reserved.
 *
 * Slots are scanned, not hashed: a workstream that goes away frees its block for
 * the next one, and the ledger stays small because it is a list of live blocks.
 */
export const allocatePortBlock = (reserved: Iterable<PortBlock>, limit = 1000): PortBlock => {
  const blocks = [...reserved]
  for (let slot = 0; slot < limit; slot += 1) {
    const candidate = blockForSlot(slot)
    if (!blocks.some((block) => overlaps(block, candidate))) return candidate
  }
  throw new PortExhausted(PORT_BLOCK_BASE + limit * PORT_BLOCK_STRIDE)
}

/**
 * True when every port in the block is inside it and nothing is shared with
 * another block. A stored block that fails this is corrupt: read it as absent.
 */
export const isPortBlock = (value: unknown): value is PortBlock => {
  if (typeof value !== "object" || value === null) return false
  const block = value as Record<string, unknown>
  const ports = PORT_FIELDS.map((field) => block[field])
  if (!ports.every((port) => typeof port === "number" && isPort(port))) return false
  return new Set(ports).size === ports.length
}

/**
 * Confirm a block is free, then hand it back. Used where the block was read from
 * storage rather than allocated, so the reservation is checked before use.
 */
export const claimPortBlock = (candidate: PortBlock, reserved: Iterable<PortBlock>): PortBlock => {
  if (!isPortBlock(candidate)) throw new TypeError("malformed port block")
  for (const block of reserved) {
    if (overlaps(block, candidate)) {
      const taken = new Set(blockPorts(block))
      const port = blockPorts(candidate).find((p) => taken.has(p))!
      throw new PortCollision(port)
    }
  }
  return candidate
}

/**
 * The port a reader reaches for a workstream's front door.
 *
 * Placement wins: a bench publishes its own host port, and the proxy route follows it. The
 * reserved `ports.ui` block is the legacy host-services path and remains the fallback for
 * records written before placement existed. Undefined means neither fact is recorded.
 */
export const hostPortOf = (record: {
  readonly bench?: { readonly hostPort?: number | undefined } | undefined
  readonly ports?: PortBlock | undefined
}): number | undefined => record.bench?.hostPort ?? record.ports?.ui
