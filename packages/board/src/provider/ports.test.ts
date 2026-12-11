import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { leasePort, portsFile, readPorts, releasePort, PortConflict } from "./ports.ts"

const range = { start: 32100, end: 32109 }
const always = async () => true

const withHome = async (body: (home: string) => Promise<void>) => {
  const home = await mkdtemp(join(tmpdir(), "stack-ports-"))
  try {
    await body(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test("the first lease takes the start of the range and persists it", () =>
  withHome(async (home) => {
    const lease = await leasePort({ home, id: "bench-a", range, probe: always })
    expect(portsFile(home)).toBe(join(home, "ports.json"))
    expect(lease.id).toBe("bench-a")
    expect(lease.port).toBe(32100)
    expect(Number.isNaN(Date.parse(lease.leasedAt))).toBe(false)
    expect(await readPorts(home)).toEqual([lease])
  }))

test("leasing the same id twice returns the first port and writes no second row", () =>
  withHome(async (home) => {
    const first = await leasePort({ home, id: "bench-a", range, probe: always })
    const second = await leasePort({ home, id: "bench-a", range, probe: always })
    expect(second).toEqual(first)
    expect(await readPorts(home)).toHaveLength(1)
  }))

test("a second id gets the next free port", () =>
  withHome(async (home) => {
    const a = await leasePort({ home, id: "bench-a", range, probe: always })
    const b = await leasePort({ home, id: "bench-b", range, probe: always })
    expect(a.port).toBe(32100)
    expect(b.port).toBe(32101)
  }))

test("an exhausted range raises PortConflict instead of reusing a port", () =>
  withHome(async (home) => {
    const single = { start: 32100, end: 32100 }
    await leasePort({ home, id: "bench-a", range: single, probe: always })
    await expect(
      leasePort({ home, id: "bench-b", range: single, probe: always }),
    ).rejects.toBeInstanceOf(PortConflict)
    expect(await readPorts(home)).toHaveLength(1)
  }))

test("releasing a lease frees its port for the next id", () =>
  withHome(async (home) => {
    await leasePort({ home, id: "bench-a", range, probe: always })
    await releasePort({ home, id: "bench-a" })
    expect(await readPorts(home)).toEqual([])
    const b = await leasePort({ home, id: "bench-b", range, probe: always })
    expect(b.port).toBe(32100)
  }))

test("a malformed ports file reads as an empty table, never a throw", () =>
  withHome(async (home) => {
    await writeFile(portsFile(home), "{oops")
    expect(await readPorts(home)).toEqual([])
  }))

test("concurrent leases never return the same port", () =>
  withHome(async (home) => {
    const ids = Array.from({ length: 5 }, (_, index) => "bench-" + index)
    const leases = await Promise.all(
      ids.map((id) => leasePort({ home, id, range, probe: always })),
    )
    expect(new Set(leases.map((lease) => lease.port)).size).toBe(ids.length)
    expect(await readPorts(home)).toHaveLength(ids.length)
  }))
