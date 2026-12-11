import { Effect } from "effect"
import { expect, test } from "vitest"
import { hostedEngine, type HostedClient, type HostedSandbox } from "./hosted.ts"
import type { BenchProps } from "./spec.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const spec: BenchProps = {
  id: "perms-1862",
  golden: "golden",
  image: "bench:shakti",
  repo: { url: "github.com/x/y", sha: "abc" },
  backend: "e2b",
  arch: "amd64",
  hostPort: 443,
  resources: { cpus: 2, memoryMib: 1536 },
  snapshots: { maxFilesystemStateMib: 64 },
}

const sandbox = (id: string, url: string, log: string[]): HostedSandbox => ({
  id,
  url,
  exec: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
  stop: Effect.sync(() => {
    log.push("stop:" + id)
  }),
})

const client = (log: string[], existing?: HostedSandbox): HostedClient => ({
  create: (input) =>
    Effect.sync(() => {
      log.push("create:" + input.key + ":" + input.template + ":" + input.arch)
      return sandbox(input.key, "https://" + input.key + ".e2b.dev", log)
    }),
  find: () => Effect.succeed(existing),
})

test("a hosted create maps to the template and arch, and returns the provider URL", async () => {
  const log: string[] = []
  const engine = hostedEngine("e2b", client(log))
  expect(await run(engine.ensure(spec))).toEqual({
    id: "perms-1862",
    backend: "e2b",
    status: "Running",
    hostPort: 443,
    url: "https://perms-1862.e2b.dev",
    home: expect.any(String),
  })
  expect(log).toEqual(["create:perms-1862:bench:shakti:amd64"])
})

test("an existing hosted sandbox is adopted, not recreated", async () => {
  const log: string[] = []
  const engine = hostedEngine(
    "archil",
    client(log, sandbox("perms-1862", "https://archil.test", log)),
  )
  const attributes = await run(engine.ensure({ ...spec, backend: "archil" }))
  expect(attributes.url).toBe("https://archil.test")
  expect(log).toEqual([])
})

test("retain stops the provider's sandbox", async () => {
  const log: string[] = []
  const engine = hostedEngine("e2b", client(log, sandbox("perms-1862", "https://x", log)))
  await run(
    engine.retain({
      id: "perms-1862",
      backend: "e2b",
      status: "Running",
      hostPort: 443,
      url: "https://x",
      home: "/tmp/none",
    }),
  )
  expect(log).toEqual(["stop:perms-1862"])
})
