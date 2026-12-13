import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { readWorkstream, writeWorkstream, type Workstream } from "../factory/store.ts"
import { ensureEnvironment, removeEnvironment, type EnvironmentProps } from "./environment.ts"
import { execOk, fakeMsb } from "./fake-msb.ts"
import { readRoutes } from "./routes.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const at = "2026-01-01T00:00:00.000Z"

const record = (id: string): Workstream => ({
  version: 1,
  id,
  project: "factory",
  label: "wiring",
  repo: "autotelic/tackle",
  path: "/tmp/" + id,
  branch: "factory/wiring",
  head: "0".repeat(40),
  delivery: "trunk",
  base: "main",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
  diverged: false,
  phase: "build",
  deps: [],
  lease: { holder: "test", generation: 1 },
  cursors: { github: "", linear: "" },
  budgets: {
    passesPerPhase: 5,
    wallMinutesPerPass: 30,
    tokensPerDay: 0,
    roundsOfChanges: 2,
  },
  autonomy: [],
  desk: [],
  checkpoint: { sha: "0".repeat(40), ref: "refs/bench/" + id, at, pushed: false },
  createdAt: at,
  updatedAt: at,
})

const withFactoryHome = async (body: (home: string) => Promise<void>) => {
  const home = await mkdtemp(join(tmpdir(), "environment-"))
  const previous = process.env["FACTORY_HOME"]
  process.env["FACTORY_HOME"] = home
  try {
    await body(home)
  } finally {
    if (previous === undefined) delete process.env["FACTORY_HOME"]
    else process.env["FACTORY_HOME"] = previous
    await rm(home, { recursive: true, force: true })
  }
}

const props: EnvironmentProps = {
  id: "env-wiring",
  workstream: "ws",
  bench: { id: "factory-wiring", hostPort: 34_001, domain: "wiring.test" },
  env: { BENCH_VARIANT: "wiring" },
  seed: ["benches/seed.sh"],
}

test("an environment applies its variant, binds the record and writes the route", () =>
  withFactoryHome(async (home) => {
    await writeWorkstream({ record: record("ws"), home })
    const exec: string[] = []
    const msb = fakeMsb({
      inspect: () =>
        Effect.succeed({
          name: "factory-wiring",
          status: "Running",
          image: "bench:shakti",
          ports: [],
          cpus: 2,
          memoryMib: 1536,
        }),
      exec: (_id, argv) =>
        Effect.sync(() => {
          exec.push(argv.join(" "))
          return execOk()
        }),
    })

    const attributes = await run(ensureEnvironment(msb, props, { probe: async () => true }))

    const bound = await readWorkstream({ id: "ws", home })
    expect(bound?.bench).toEqual({
      id: "factory-wiring",
      backend: "local",
      arch: "arm64",
      hostPort: 34_001,
      domain: "wiring.test",
    })
    expect(attributes).toEqual({
      id: "env-wiring",
      workstream: "ws",
      bench: {
        id: "factory-wiring",
        backend: "local",
        arch: "arm64",
        hostPort: 34_001,
        domain: "wiring.test",
      },
      url: "https://wiring.test:34001",
    })

    // The variant environment is installed before the seed runs, with no restart in between.
    expect(exec[0]?.startsWith("sh -lc printf ")).toBe(true)
    expect(exec[1]).toBe("sh -lc benches/seed.sh")

    const routes = await readRoutes(home)
    expect(routes).toEqual([
      {
        id: "factory-wiring",
        backend: "local",
        host: "wiring.test",
        port: 34_001,
        url: "https://wiring.test:34001",
        updatedAt: expect.any(String),
      },
    ])

    // Ending the lease removes the route and leaves the bench retained.
    await run(removeEnvironment(attributes, home))
    expect(await readRoutes(home)).toEqual([])
  }))

test("a dead probe leaves no route behind", () =>
  withFactoryHome(async (home) => {
    await writeWorkstream({ record: record("ws"), home })
    const msb = fakeMsb({
      inspect: () =>
        Effect.succeed({
          name: "factory-wiring",
          status: "Running",
          image: "bench:shakti",
          ports: [],
          cpus: 2,
          memoryMib: 1536,
        }),
    })

    await run(ensureEnvironment(msb, props, { probe: async () => false }))
    expect(await readRoutes(home)).toEqual([])
  }))

test("a bench outside the pool is a refusal, not a private fork", () =>
  withFactoryHome(async (home) => {
    await writeWorkstream({ record: record("ws"), home })
    const msb = fakeMsb()
    await expect(run(ensureEnvironment(msb, props))).rejects.toThrow(/is not in the pool/)
  }))
