import { Effect } from "effect"
import { expect, test } from "vitest"
import { ensureBench, retainBench } from "./bench.ts"
import { execOk, fakeMsb } from "./fake-msb.ts"
import type { SandboxInfo } from "./msb.ts"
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
    }),
  )
  expect(log[0]?.startsWith("snapshot:perms-1862:")).toBe(true)
  expect(log[1]).toBe("stop:perms-1862")
})
