import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { ensureBench, retainBench } from "./bench.ts"
import { execOk, fakeMsb } from "./fake-msb.ts"
import { MsbError, type SandboxInfo } from "./msb.ts"
import { readPorts } from "./ports.ts"
import type { BenchProps } from "./spec.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const running = (id: string): SandboxInfo => ({
  name: id,
  status: "Running",
  image: "bench:shakti",
  ports: [{ hostPort: 32100, guestPort: 8080, hostBind: "127.0.0.1", protocol: "tcp" }],
  cpus: 2,
  memoryMib: 1536,
})

const spec: BenchProps = {
  id: "perms-1862",
  golden: "golden",
  image: "bench:shakti",
  repo: { url: "github.com/Shakti-Reforestation/forestbuilder", sha: "55aa5293a" },
  backend: "local",
  arch: "arm64",
  hostPort: 32100,
  domain: "shaktitrees.localhost",
  resources: { cpus: 2, memoryMib: 1536 },
  snapshots: { maxFilesystemStateMib: 64 },
}

test("a missing bench is forked from the golden, booted, and served", async () => {
  const log: string[] = []
  let inspections = 0
  const msb = fakeMsb({
    configureSnapshots: (mib) =>
      Effect.sync(() => {
        log.push("snapshots:" + mib)
      }),
    inspect: () => {
      inspections += 1
      return Effect.succeed(inspections === 1 ? undefined : running("perms-1862"))
    },
    fork: (input) =>
      Effect.sync(() => {
        log.push("fork:" + input.source + "->" + input.id)
      }),
    exec: (id, argv) =>
      Effect.sync(() => {
        log.push("exec:" + argv.join(" "))
        return execOk()
      }),
  })
  const attributes = await run(ensureBench(msb, spec))
  expect(log[0]).toBe("snapshots:64")
  expect(log[1]).toBe("fork:golden->perms-1862")
  // A fork of a warm golden inherits its services; only a cold create runs boot.
  expect(log.some((line) => line.startsWith("exec:sh -lc supervisord"))).toBe(false)
  expect(attributes).toEqual({
    id: "perms-1862",
    backend: "local",
    status: "Running",
    hostPort: 32100,
    url: "https://shaktitrees.localhost:32100",
    home: expect.any(String),
  })
})

test("a stopped bench is started and booted, never reforked", async () => {
  const log: string[] = []
  let inspections = 0
  const msb = fakeMsb({
    inspect: () => {
      inspections += 1
      return Effect.succeed(
        inspections === 1 ? { ...running("perms-1862"), status: "Stopped" } : running("perms-1862"),
      )
    },
    start: (id) =>
      Effect.sync(() => {
        log.push("start:" + id)
      }),
    fork: () =>
      Effect.sync(() => {
        log.push("fork")
      }),
    exec: () =>
      Effect.sync(() => {
        log.push("exec")
        return execOk()
      }),
  })
  await run(ensureBench(msb, spec))
  expect(log).toEqual(["start:perms-1862", "exec"])
})

test("retain snapshots before it stops", async () => {
  const log: string[] = []
  const msb = fakeMsb({
    snapshot: (id, checkpoint) =>
      Effect.sync(() => {
        log.push("snapshot:" + id + ":" + checkpoint.length)
      }),
    stop: (id) =>
      Effect.sync(() => {
        log.push("stop:" + id)
      }),
  })
  await run(
    retainBench(msb, {
      id: "perms-1862",
      backend: "local",
      status: "Running",
      hostPort: 32100,
      url: "https://x",
      home: "/tmp/none",
    }),
  )
  expect(log[0]?.startsWith("snapshot:perms-1862:")).toBe(true)
  expect(log[1]).toBe("stop:perms-1862")
})

test("a front door that never answers is a failure, not a reconcile", async () => {
  const msb = fakeMsb({
    inspect: () => Effect.succeed(running("perms-1862")),
    exec: () => Effect.succeed({ code: 1, stdout: "", stderr: "" }),
  })
  const withDoor: BenchProps = { ...spec, frontDoor: { guestPort: 8080, appPort: 3000 } }
  await expect(run(ensureBench(msb, withDoor))).rejects.toBeInstanceOf(MsbError)
})

test("retain refuses to stop when the snapshot fails", async () => {
  const log: string[] = []
  const msb = fakeMsb({
    snapshot: () => Effect.fail(new MsbError({ message: "no space" })),
    stop: (id) =>
      Effect.sync(() => {
        log.push("stop:" + id)
      }),
  })
  await expect(
    run(
      retainBench(msb, {
        id: "perms-1862",
        backend: "local",
        status: "Running",
        hostPort: 32100,
        url: "https://x",
        home: "/tmp/none",
      }),
    ),
  ).rejects.toBeInstanceOf(MsbError)
  expect(log).toEqual([])
})

test("a cold create without install or seed is refused", async () => {
  const log: string[] = []
  const msb = fakeMsb({
    inspect: () => Effect.succeed(undefined),
    fork: () => Effect.fail(new MsbError({ message: "no golden" })),
    create: () =>
      Effect.sync(() => {
        log.push("create")
      }),
  })
  await expect(run(ensureBench(msb, spec))).rejects.toBeInstanceOf(MsbError)
  expect(log).toEqual([])
})

test("an omitted port is leased once and recorded", async () => {
  const home = await mkdtemp(join(tmpdir(), "bench-port-"))
  const leased: BenchProps = { ...spec, home }
  delete (leased as { hostPort?: number }).hostPort
  let inspections = 0
  const msb = fakeMsb({
    inspect: () => {
      inspections += 1
      return Effect.succeed(inspections === 1 ? undefined : running("perms-1862"))
    },
  })
  const attributes = await run(ensureBench(msb, leased))
  expect(attributes.hostPort).toBeGreaterThanOrEqual(32100)
  expect(attributes.hostPort).toBeLessThanOrEqual(32200)
  const rows = await readPorts(home)
  expect(rows.find((row) => row.id === "perms-1862")?.port).toBe(attributes.hostPort)
})
