import { expect, test } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PORT_FIELDS, blockPorts, type PortBlock } from "../src/factory/ports.ts"
import { type Workstream, recordOf, reservePortBlock } from "../src/factory/store.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

const recordFor = (id: string, path: string): Workstream =>
  recordOf({
    id,
    facts: {
      project: "factory",
      label: "environment",
      repo: "autotelic/tackle",
      path,
      branch: "environment/" + id,
      head: "abc",
      delivery: "pr",
      pr: undefined,
      base: "main",
      baseSha: "abc",
      prHead: "abc",
      phase: "build",
      at: clock.iso(),
      checkpoint: { sha: "abc", ref: "refs/bench/" + id, at: "…", pushed: false },
    },
  })

const noOverlap = (left: PortBlock, right: PortBlock): boolean => {
  const taken = new Set(blockPorts(left))
  return blockPorts(right).every((port) => !taken.has(port))
}

test("a workstream's block is four distinct ports, ui, rest, db, proxy", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-ports-"))
  try {
    const reserved = await reservePortBlock({ record: recordFor("one", "/tmp/one"), home })
    expect(Object.keys(reserved.ports ?? {})).toEqual([...PORT_FIELDS])
    expect(new Set(blockPorts(reserved.ports!)).size).toBe(4)
    // Every port names a real, bindable port.
    for (const port of blockPorts(reserved.ports!)) {
      expect(port).toBeGreaterThan(0)
      expect(port).toBeLessThan(65536)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("two workstreams cannot receive the same port", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-ports-"))
  try {
    const one = await reservePortBlock({ record: recordFor("one", "/tmp/one"), home })
    const two = await reservePortBlock({ record: recordFor("two", "/tmp/two"), home })

    expect(noOverlap(one.ports!, two.ports!)).toBe(true)

    // A block is allocated once: reserving again returns the same block, not a new one.
    const again = await reservePortBlock({ record: one, home })
    expect(again.ports).toEqual(one.ports)

    // A hand-written record cannot steal a port that is already reserved.
    const thief: Workstream = { ...recordFor("three", "/tmp/three"), ports: one.ports }
    await expect(reservePortBlock({ record: thief, home })).rejects.toThrow(/already reserved/)

    // Three more workstreams still find four disjoint blocks.
    const blocks = [one.ports!, two.ports!]
    for (const id of ["three", "four", "five"]) {
      const next = await reservePortBlock({ record: recordFor(id, "/tmp/" + id), home })
      expect(blocks.every((block) => noOverlap(block, next.ports!))).toBe(true)
      blocks.push(next.ports!)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
