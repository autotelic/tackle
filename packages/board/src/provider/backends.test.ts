import { Effect } from "effect"
import { expect, test } from "vitest"
import { engineFor, localOnly, missingEngine, UnsupportedBackend } from "./backends.ts"
import { execOk, fakeMsb } from "./fake-msb.ts"
import type { BenchProps } from "./spec.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const spec: BenchProps = {
  id: "perms-1862",
  golden: "golden",
  image: "bench:shakti",
  repo: { url: "github.com/x/y", sha: "abc" },
  backend: "local",
  arch: "arm64",
  hostPort: 32100,
  resources: { cpus: 2, memoryMib: 1536 },
  snapshots: { maxFilesystemStateMib: 64 },
}

test("a backend without an engine is a refusal, never a local fallback", async () => {
  const registry = localOnly(fakeMsb())
  const error = await run(
    Effect.flip(engineFor(registry, "archil").ensure({ ...spec, backend: "archil" })),
  )
  expect(error).toBeInstanceOf(UnsupportedBackend)
  expect((error as UnsupportedBackend).backend).toBe("archil")
})

test("local read reflects the engine, not the declaration", async () => {
  const registry = localOnly(
    fakeMsb({
      inspect: () =>
        Effect.succeed({
          name: "perms-1862",
          status: "Running",
          image: "bench:shakti",
          ports: [],
          cpus: 2,
          memoryMib: 1536,
        }),
      exec: () => Effect.succeed(execOk()),
    }),
  )
  expect(await run(engineFor(registry, "local").read(spec))).toEqual({
    id: "perms-1862",
    backend: "local",
    status: "Running",
    hostPort: 32100,
    url: "https://127.0.0.1:32100",
    home: expect.any(String),
  })
})

test("a missing engine reads as absence", async () => {
  expect(await run(missingEngine("e2b").read(spec))).toBeUndefined()
})
