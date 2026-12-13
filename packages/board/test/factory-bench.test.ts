import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test, vi } from "vitest"
import { benchCommand, parseBenchEnv } from "../src/factory/cli.ts"
import { execOk, fakeMsb } from "../src/provider/fake-msb.ts"
import type { Msb, SandboxInfo } from "../src/provider/msb.ts"
import type { BenchProps } from "../src/provider/spec.ts"
import type { Workstream } from "../src/factory/store.ts"

/**
 * `factory bench up` is the factory's path to the provider's `ensureBench`: it builds a
 * BenchSpec, leases or accepts a port, binds the workstream and writes the route. The module
 * seam takes a fake msb and fake store writers so the shapes are checked without a sandbox.
 */

const record = (id: string): Workstream => ({
  version: 1,
  id,
  project: "factory",
  label: "wiring",
  repo: "autotelic/tackle",
  path: "/tmp/" + id,
  branch: "factory/wiring",
  head: "a".repeat(40),
  delivery: "trunk",
  base: "main",
  baseSha: "a".repeat(40),
  prHead: "a".repeat(40),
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
  checkpoint: {
    sha: "a".repeat(40),
    ref: "refs/bench/" + id,
    at: "2026-01-01T00:00:00.000Z",
    pushed: false,
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
})

const attrs = {
  id: "ws",
  backend: "local" as const,
  status: "Running",
  hostPort: 32150,
  url: "https://apps.test:32150",
  home: "/tmp/factory",
}

const seams = (input: { readonly seen?: Array<BenchProps> } = {}) => {
  const bound: Array<{ readonly id: string; readonly bench: unknown }> = []
  const routes: Array<unknown> = []
  return {
    bound,
    routes,
    deps: {
      msb: fakeMsb() as Msb,
      ensure: (_msb: Msb, spec: BenchProps) =>
        Effect.sync(() => {
          input.seen?.push(spec)
          return attrs
        }),
      bind: async (value: { readonly id: string; readonly bench: unknown }) => {
        bound.push(value)
        return record(value.id)
      },
      read: async () => record("ws"),
      route: async (route: unknown) => {
        routes.push(route)
        return true
      },
    },
  }
}

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "factory-bench-cli-"))
  const previous = process.env["FACTORY_HOME"]
  process.env["FACTORY_HOME"] = join(root, "factory")
  try {
    await body(join(root, "factory"))
  } finally {
    if (previous === undefined) delete process.env["FACTORY_HOME"]
    else process.env["FACTORY_HOME"] = previous
    await rm(root, { recursive: true, force: true })
  }
}

test("bench up builds the control defaults and lets the provider lease", async () => {
  const seen: Array<BenchProps> = []
  const seamsForTest = seams({ seen })

  await benchCommand(["up", "--id", "ws", "--golden", "tackle-golden"], seamsForTest.deps)

  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({
    id: "ws",
    golden: "tackle-golden",
    image: "node:26-bookworm",
    backend: "local",
    arch: "arm64",
    repo: { url: "autotelic/tackle", sha: "a".repeat(40) },
    resources: { cpus: 2, memoryMib: 2048, rootDiskMib: 8192 },
    snapshots: { maxFilesystemStateMib: 64 },
  })
  // No port flag and no env file: ensureBench owns the lease.
  expect(seen[0]?.hostPort).toBeUndefined()
  expect(seamsForTest.bound[0]).toMatchObject({
    id: "ws",
    bench: { id: "ws", backend: "local", arch: "arm64", hostPort: 32150 },
  })
  expect(seamsForTest.routes[0]).toMatchObject({
    id: "ws",
    backend: "local",
    host: "127.0.0.1",
    port: 32150,
  })
})

test("bench up forwards every flag into one BenchProps", async () => {
  const seen: Array<BenchProps> = []
  const seamsForTest = seams({ seen })

  await benchCommand(
    [
      "up",
      "--id",
      "ws",
      "--bench",
      "shared",
      "--golden",
      "g",
      "--image",
      "bench:custom",
      "--backend",
      "local",
      "--arch",
      "amd64",
      "--port",
      "3333",
      "--domain",
      "apps.test",
      "--seed",
      "seed one",
      "--seed",
      "seed two",
      "--boot",
      "boot one",
      "--front-door",
      "8080:3000",
      "--cpus",
      "4",
      "--memory",
      "4096",
      "--root-disk",
      "20000",
    ],
    seamsForTest.deps,
  )

  expect(seen[0]).toMatchObject({
    id: "shared",
    golden: "g",
    image: "bench:custom",
    backend: "local",
    arch: "amd64",
    hostPort: 3333,
    domain: "apps.test",
    seed: ["seed one", "seed two"],
    boot: ["boot one"],
    frontDoor: { guestPort: 8080, appPort: 3000 },
    resources: { cpus: 4, memoryMib: 4096, rootDiskMib: 20000 },
  })
  expect(seamsForTest.bound[0]).toMatchObject({
    id: "ws",
    bench: { id: "shared", backend: "local", arch: "amd64", hostPort: 32150, domain: "apps.test" },
  })
  expect(seamsForTest.routes[0]).toMatchObject({ id: "shared", host: "apps.test", port: 32150 })
})

test("an env file gains the leased CONSTRAINT_PORT and no value is printed", async () => {
  await withHome(async () => {
    const file = join(tmpdir(), "bench-env-" + process.pid + "-" + Date.now() + ".env")
    await writeFile(
      file,
      ["# bench env", "DATABASE_URL=postgres://user:secret@db/app", "", "FOO=bar"].join("\n"),
    )
    try {
      const seen: Array<BenchProps> = []
      const seamsForTest = seams({ seen })
      const logged = vi.spyOn(console, "log").mockImplementation(() => {})

      await benchCommand(
        ["up", "--id", "ws", "--golden", "g", "--env-file", file],
        seamsForTest.deps,
      )

      const spec = seen[0]
      expect(spec?.env).toMatchObject({
        DATABASE_URL: "postgres://user:secret@db/app",
        FOO: "bar",
      })
      expect(spec?.hostPort).toBeGreaterThanOrEqual(32100)
      expect(spec?.hostPort).toBeLessThanOrEqual(32200)
      expect(spec?.env?.["CONSTRAINT_PORT"]).toBe(String(spec?.hostPort))
      // The map is a secret sink; the command prints the bench, never the environment.
      expect(logged.mock.calls.flat().join("\n")).not.toContain("secret")
      logged.mockRestore()
    } finally {
      await rm(file, { force: true })
    }
  })
})

test("an env file that already names CONSTRAINT_PORT keeps it", async () => {
  await withHome(async () => {
    const file = join(tmpdir(), "bench-env-port-" + process.pid + "-" + Date.now() + ".env")
    await writeFile(file, "CONSTRAINT_PORT=9999\nFOO=bar\n")
    try {
      const seen: Array<BenchProps> = []
      await benchCommand(
        ["up", "--id", "ws", "--golden", "g", "--env-file", file],
        seams({ seen }).deps,
      )
      expect(seen[0]?.env).toEqual({ CONSTRAINT_PORT: "9999", FOO: "bar" })
      // The caller fixed the port in the contract; the provider still leases the host port.
      expect(seen[0]?.hostPort).toBeUndefined()
    } finally {
      await rm(file, { force: true })
    }
  })
})

test("parseBenchEnv reads KEY=VALUE lines and reports a bad line without its text", () => {
  expect(parseBenchEnv("A=1\n# note\n\nB=two=three\n")).toEqual({ A: "1", B: "two=three" })
  expect(() => parseBenchEnv("GOOD=1\nnot-an-assignment\n")).toThrow("line 2")
  expect(() => parseBenchEnv("lower=1\n")).toThrow("line 1")
})

test("omitting --port does not throw when ensureBench leases from a fake msb", async () => {
  await withHome(async () => {
    let inspections = 0
    const running: SandboxInfo = {
      name: "ws",
      status: "Running",
      image: "node:26-bookworm",
      ports: [{ hostPort: 32100, guestPort: 8080, hostBind: "127.0.0.1", protocol: "tcp" }],
      cpus: 2,
      memoryMib: 2048,
    }
    const msb = fakeMsb({
      inspect: () => {
        inspections += 1
        return Effect.succeed(inspections === 1 ? undefined : running)
      },
      exec: () => Effect.succeed(execOk()),
    })

    await expect(
      benchCommand(["up", "--id", "ws", "--golden", "g"], {
        msb,
        read: async () => record("ws"),
        bind: async () => record("ws"),
        route: async () => true,
      }),
    ).resolves.toBeUndefined()
  })
})

test("bind-only still requires --port and writes the placement", async () => {
  const bound: Array<unknown> = []
  const deps = {
    bind: async (value: unknown) => {
      bound.push(value)
      return record("ws")
    },
  }
  await benchCommand(
    ["--id", "ws", "--bench", "shared", "--port", "8089", "--domain", "apps.test"],
    deps,
  )
  expect(bound[0]).toMatchObject({
    id: "ws",
    bench: { id: "shared", backend: "local", arch: "arm64", hostPort: 8089, domain: "apps.test" },
  })
})
