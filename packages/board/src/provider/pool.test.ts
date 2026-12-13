import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { execOk, fakeMsb } from "./fake-msb.ts"
import {
  benchDomainOf,
  benchIdOf,
  ensureBenchPool,
  poolBenchSpec,
  type BenchPoolProps,
} from "./pool.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const withHome = async (body: (home: string) => Promise<void>) => {
  const home = await mkdtemp(join(tmpdir(), "bench-pool-"))
  try {
    await body(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

const pool = (home: string, size: number): BenchPoolProps => ({
  id: "factory-wiring",
  golden: "golden-wiring",
  size,
  image: "bench:shakti",
  backend: "local",
  arch: "arm64",
  resources: { cpus: 2, memoryMib: 1536 },
  snapshots: { maxFilesystemStateMib: 64 },
  portRange: { start: 45_000, end: 45_100 },
  domain: "dev.test",
  home,
})

test("a single-bench pool keeps the deployed name", () => {
  const props = pool("/tmp/none", 1)
  expect(benchIdOf(props, 0)).toBe("factory-wiring")
  expect(benchDomainOf(props, 0)).toBe("factory-wiring.dev.test")
  expect(poolBenchSpec(props, 0).id).toBe("factory-wiring")
})

test("a multi-bench pool names each lane by index", () => {
  const props = pool("/tmp/none", 3)
  expect([0, 1, 2].map((index) => benchIdOf(props, index))).toEqual([
    "factory-wiring-0",
    "factory-wiring-1",
    "factory-wiring-2",
  ])
  expect([0, 1, 2].map((index) => benchDomainOf(props, index))).toEqual([
    "factory-wiring-0.dev.test",
    "factory-wiring-1.dev.test",
    "factory-wiring-2.dev.test",
  ])
  expect([0, 1, 2].map((index) => poolBenchSpec(props, index).id)).toEqual([
    "factory-wiring-0",
    "factory-wiring-1",
    "factory-wiring-2",
  ])
})

test("reconcile forks every lane from the golden and keeps the declared ids and domains", () =>
  withHome(async (home) => {
    const forks: Array<{ readonly source: string; readonly id: string }> = []
    const snapshots: Array<number> = []
    const msb = fakeMsb({
      configureSnapshots: (mib) =>
        Effect.sync(() => {
          snapshots.push(mib)
        }),
      inspect: () => Effect.succeed(undefined),
      fork: (input) =>
        Effect.sync(() => {
          forks.push({ source: input.source, id: input.id })
        }),
      exec: () => Effect.succeed(execOk()),
    })

    const attributes = await run(ensureBenchPool(msb, pool(home, 3)))

    expect(forks).toEqual([
      { source: "golden-wiring", id: "factory-wiring-0" },
      { source: "golden-wiring", id: "factory-wiring-1" },
      { source: "golden-wiring", id: "factory-wiring-2" },
    ])
    expect(snapshots).toEqual([64, 64, 64])
    expect(attributes.id).toBe("factory-wiring")
    expect(attributes.size).toBe(3)
    expect(attributes.benches.map((bench) => bench.id)).toEqual([
      "factory-wiring-0",
      "factory-wiring-1",
      "factory-wiring-2",
    ])
    expect(attributes.benches.map((bench) => bench.domain)).toEqual([
      "factory-wiring-0.dev.test",
      "factory-wiring-1.dev.test",
      "factory-wiring-2.dev.test",
    ])
    for (const bench of attributes.benches) {
      expect(bench.url).toBe("https://" + bench.domain + ":" + bench.hostPort)
      expect(bench.hostPort).toBeGreaterThanOrEqual(45_000)
      expect(bench.hostPort).toBeLessThanOrEqual(45_100)
    }
  }))

test("a one-bench reconcile forks the pool name itself", () =>
  withHome(async (home) => {
    const ids: string[] = []
    const msb = fakeMsb({
      inspect: () => Effect.succeed(undefined),
      fork: (input) =>
        Effect.sync(() => {
          ids.push(input.id)
        }),
    })
    const attributes = await run(ensureBenchPool(msb, pool(home, 1)))
    expect(ids).toEqual(["factory-wiring"])
    expect(attributes.benches[0]?.id).toBe("factory-wiring")
    expect(attributes.benches[0]?.domain).toBe("factory-wiring.dev.test")
  }))

test("a single-lane pool can keep a fixed host port", () =>
  withHome(async (home) => {
    const forks: Array<{ readonly id: string; readonly hostPort: number }> = []
    const msb = fakeMsb({
      inspect: () => Effect.succeed(undefined),
      fork: (input) =>
        Effect.sync(() => {
          forks.push({ id: input.id, hostPort: input.hostPort })
        }),
    })
    const attributes = await run(ensureBenchPool(msb, { ...pool(home, 1), hostPort: 32_200 }))
    expect(forks[0]?.hostPort).toBe(32_200)
    expect(attributes.benches[0]?.hostPort).toBe(32_200)
  }))
