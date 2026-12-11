import { expect, test } from "vitest"
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { alive } from "@autotelic/room/run"
import {
  ServiceCollision,
  databaseNameOf,
  downHostServices,
  environmentDir,
  environmentFile,
  listEnvironments,
  parseServiceSpec,
  readEnvironment,
  schemaNameOf,
  upHostServices,
} from "../src/factory/services.ts"
import { blockPorts } from "../src/factory/ports.ts"
import {
  type Workstream,
  recordOf,
  reservePortBlock,
  writeWorkstream,
} from "../src/factory/store.ts"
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

/** A command that answers every path 2xx on the port the factory hands it. */
const server = (body: string): string =>
  "node -e \"require('node:http').createServer((q,s)=>{s.statusCode=200;s.end('" +
  body +
  "')}).listen(process.env.PORT)\""

const makeWorkstream = async (home: string, id: string): Promise<Workstream> => {
  const path = join(home, "trees", id)
  await mkdir(path, { recursive: true })
  const record = await reservePortBlock({ record: recordFor(id, path), home })
  await writeWorkstream({ record, home })
  return record
}

test("up starts a declaration on the workstream's own ports and records pid, port and health", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-services-"))
  try {
    const one = await makeWorkstream(home, "one")
    const record = await upHostServices({
      id: one.id,
      home,
      probeMs: 4_000,
      probeIntervalMs: 50,
      services: [
        { field: "ui", command: server("ui") },
        { field: "rest", command: server("rest") },
      ],
    })

    expect(record.state).toBe("up")
    expect(record.ports).toEqual(one.ports)
    expect(record.database).toBe(databaseNameOf("one"))
    expect(record.schema).toBe(schemaNameOf("one"))
    expect(record.services.map((service) => service.name)).toEqual(["ui", "rest"])
    // Every service listens on the port its workstream reserved, not a number it chose.
    expect(record.services.map((service) => service.port)).toEqual([one.ports!.ui, one.ports!.rest])
    for (const service of record.services) {
      expect(service.pid).not.toBeNull()
      expect(alive(service.pid!)).toBe(true)
      expect(service.health.state).toBe("healthy")
    }

    // The record is the persisted one, readable after the call.
    expect(await readEnvironment({ id: "one", home })).toEqual(record)

    const stopped = await downHostServices({ id: "one", home })
    expect(stopped?.state).toBe("down")
    for (const service of record.services) expect(alive(service.pid!)).toBe(false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("two workstreams never share a port, and a second owner is refused at start", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-services-"))
  try {
    const one = await makeWorkstream(home, "one")
    const two = await makeWorkstream(home, "two")
    expect(blockPorts(one.ports!).some((port) => blockPorts(two.ports!).includes(port))).toBe(false)

    const upOne = await upHostServices({
      id: one.id,
      home,
      probeMs: 4_000,
      probeIntervalMs: 50,
      services: [{ field: "ui", command: server("one") }],
    })
    const upTwo = await upHostServices({
      id: two.id,
      home,
      probeMs: 4_000,
      probeIntervalMs: 50,
      services: [{ field: "ui", command: server("two") }],
    })
    expect(upOne.services[0]!.port).not.toBe(upTwo.services[0]!.port)

    await downHostServices({ id: two.id, home })

    // A hand-written record that claims the port `two` is about to bind is refused before
    // spawn, even though `two`'s own record says it is down.
    const thief = {
      ...upOne,
      workstream: "three",
      ports: two.ports!,
      services: upOne.services.map((service) => ({
        ...service,
        port: two.ports!.ui,
        pid: null,
      })),
    }
    await mkdir(environmentDir(home), { recursive: true })
    await writeFile(environmentFile({ id: "three", home }), JSON.stringify(thief, null, 2))
    await expect(
      upHostServices({
        id: two.id,
        home,
        services: [{ field: "ui", command: server("two") }],
      }),
    ).rejects.toBeInstanceOf(ServiceCollision)

    // The ledger still reports the two distinct owners, never a collision.
    const records = (await listEnvironments({ home })).filter((record) => record.state === "up")
    expect(records.length).toBe(2)

    await downHostServices({ id: one.id, home })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a service declaration must name a reserved port field and a command", () => {
  expect(parseServiceSpec("ui=pnpm dev")).toEqual({ field: "ui", command: "pnpm dev" })
  expect(() => parseServiceSpec("web=pnpm dev")).toThrow(/one of ui, rest, db, proxy/)
  expect(() => parseServiceSpec("ui=")).toThrow(/no command/)
  expect(() => parseServiceSpec("ui")).toThrow(/field.*=.*command/)
})
