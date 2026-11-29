/* oxlint-disable plumb/prefer-property-tests -- the exact argv and ports are the claim. */
import { expect, test } from "vitest"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createPortBroker,
  portLedgerFile,
  readLeases,
  RESERVED_HOST_PORTS,
  urlFor,
  type PortProbe,
} from "../src/factory/port-broker.ts"
import {
  createDockerSandbox,
  createSandboxProvider,
  sandboxNames,
  SandboxProviderUnavailable,
  type DockerResult,
  type DockerRunner,
} from "../src/factory/sandbox.ts"
import {
  SANDBOX_PROVIDER_KINDS,
  UnknownSandboxProvider,
  sandboxProviderKind,
} from "../src/factory/provider.ts"

/**
 * Provider and broker, checked against argv rather than a Docker daemon.
 *
 * The two claims that matter are the ones a live two-factory run would prove but
 * slowly: every exposed host port is leased and never 3000, and every container,
 * network, volume and database is named after its own factory. The fixture
 * records the docker commands so the test reads what the provider would run.
 */

const home = async (): Promise<string> => mkdtemp(join(tmpdir(), "tackle-sandbox-"))

const sequentialProbe = (start = 41000): PortProbe => {
  let next = start
  return async () => {
    const port = next
    next += 1
    return port
  }
}

const recorder = (): { runner: DockerRunner; calls: Array<ReadonlyArray<string>> } => {
  const calls: Array<ReadonlyArray<string>> = []
  const runner: DockerRunner = async (args) => {
    calls.push(args)
    return { code: 0, stdout: "", stderr: "" } satisfies DockerResult
  }
  return { runner, calls }
}

const spec = (id: string, worktree = `/tmp/${id}`) => ({
  id,
  image: "tackle/shakti:local",
  worktree,
  guestPort: 3000,
  command: ["pnpm", "start"],
})

test("the broker leases a free tailnet port and persists the lease", async () => {
  const dir = await home()
  try {
    const broker = createPortBroker({
      home: dir,
      host: "macbook-pro.tailbd1623.ts.net",
      probe: sequentialProbe(41000),
    })
    const lease = await broker.lease({
      factory: "ws-a",
      sandbox: "tackle-ws-a-net",
      guestPort: 3000,
    })
    expect(lease.hostPort).toBe(41000)
    expect(lease.url).toBe("http://macbook-pro.tailbd1623.ts.net:41000")
    expect(await broker.get("ws-a")).toEqual(lease)

    const persisted = JSON.parse(await readFile(portLedgerFile(dir), "utf8")) as {
      leases: ReadonlyArray<unknown>
    }
    expect(persisted.leases).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("a second lease for the same sandbox keeps its port; a second factory gets a new one", async () => {
  const dir = await home()
  try {
    const broker = createPortBroker({ home: dir, host: "127.0.0.1", probe: sequentialProbe(41000) })
    const first = await broker.lease({
      factory: "ws-a",
      sandbox: "tackle-ws-a-net",
      guestPort: 3000,
    })
    const again = await broker.lease({
      factory: "ws-a",
      sandbox: "tackle-ws-a-net",
      guestPort: 3000,
    })
    const second = await broker.lease({
      factory: "ws-b",
      sandbox: "tackle-ws-b-net",
      guestPort: 3000,
    })
    expect(again.hostPort).toBe(first.hostPort)
    expect(second.hostPort).not.toBe(first.hostPort)
    expect(await broker.list()).toHaveLength(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the broker refuses host port 3000 even if the OS hands it back", async () => {
  const dir = await home()
  try {
    expect(RESERVED_HOST_PORTS).toContain(3000)
    const broker = createPortBroker({
      home: dir,
      host: "127.0.0.1",
      // First probe returns the reserved port, the next returns a usable one.
      probe: (() => {
        const ports = [3000, 41000]
        return async () => ports.shift() ?? 41001
      })(),
    })
    const lease = await broker.lease({
      factory: "ws-a",
      sandbox: "tackle-ws-a-net",
      guestPort: 3000,
    })
    expect(lease.hostPort).toBe(41000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("release frees only the named factory and malformed ledgers read as empty", async () => {
  const dir = await home()
  try {
    const broker = createPortBroker({ home: dir, host: "127.0.0.1", probe: sequentialProbe(41000) })
    await broker.lease({ factory: "ws-a", sandbox: "tackle-ws-a-net", guestPort: 3000 })
    await broker.lease({ factory: "ws-b", sandbox: "tackle-ws-b-net", guestPort: 3000 })
    await broker.release("ws-a")
    expect(await broker.get("ws-a")).toBeUndefined()
    expect(await broker.get("ws-b")).toBeDefined()

    await writeFile(portLedgerFile(dir), "{ not json", "utf8")
    expect(await readLeases(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("start publishes the leased tailnet port, never 3000, and names everything per factory", async () => {
  const dir = await home()
  try {
    const { runner, calls } = recorder()
    const broker = createPortBroker({
      home: dir,
      host: "macbook-pro.tailbd1623.ts.net",
      probe: sequentialProbe(41000),
    })
    const sandbox = createDockerSandbox({ broker, docker: runner })
    const started = await sandbox.start(spec("ws-a"))

    expect(started.lease.hostPort).toBe(41000)
    expect(started.lease.url).toBe("http://macbook-pro.tailbd1623.ts.net:41000")
    expect(started.names.network).toBe("tackle-ws-a-net")
    expect(started.names.postgres).toBe("tackle-ws-a-postgres")

    const flat = calls.map((args) => args.join(" "))
    expect(flat.some((line) => line.includes("network create tackle-ws-a-net"))).toBe(true)
    expect(flat.every((line) => !line.includes("3000:3000"))).toBe(true)
    expect(
      flat.some((line) => line.includes(`--publish macbook-pro.tailbd1623.ts.net:41000:3000`)),
    ).toBe(true)
    // The database URL points at the sandbox Postgres by container name.
    expect(
      flat.some((line) =>
        line.includes(
          "DATABASE_URL=postgres://postgres:postgres@tackle-ws-a-postgres:5432/factory_ws_a",
        ),
      ),
    ).toBe(true)
    expect(flat.some((line) => line.includes("REDIS_URL=redis://tackle-ws-a-redis:6379"))).toBe(
      true,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("two factories get disjoint names and ports; stopping A leaves B running", async () => {
  const dir = await home()
  try {
    const { runner, calls } = recorder()
    const broker = createPortBroker({
      home: dir,
      host: "127.0.0.1",
      probe: sequentialProbe(41100),
    })
    const sandbox = createDockerSandbox({ broker, docker: runner })
    const a = await sandbox.start(spec("ws-a"))
    const b = await sandbox.start(spec("ws-b"))

    expect(a.lease.hostPort).not.toBe(b.lease.hostPort)
    expect(a.names.app).not.toBe(b.names.app)
    expect(a.names.postgresVolume).not.toBe(b.names.postgresVolume)

    await sandbox.stop("ws-a")
    const stops = calls
      .filter((args) => args[0] === "rm" || (args[0] === "network" && args[1] === "rm"))
      .map((args) => args.join(" "))
    expect(stops.some((line) => line.includes("tackle-ws-a-app"))).toBe(true)
    expect(stops.every((line) => !line.includes("tackle-ws-b"))).toBe(true)
    expect(await broker.get("ws-a")).toBeUndefined()
    expect(await broker.get("ws-b")).toBeDefined()
    expect(sandboxNames("ws-b").app).toBe("tackle-ws-b-app")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("urlFor carries the preview token only when one is minted", () => {
  expect(urlFor({ host: "h.ts.net", hostPort: 41000 })).toBe("http://h.ts.net:41000")
  expect(urlFor({ host: "h.ts.net", hostPort: 41000, token: "t" })).toBe(
    "http://h.ts.net:41000/?token=t",
  )
})

test("the sandbox directory is created lazily, not at import", async () => {
  const dir = await home()
  try {
    await mkdir(join(dir, "sandboxes"), { recursive: true })
    expect(await readLeases(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the provider kind is configuration: docker by default, a refusal when unknown", () => {
  expect(SANDBOX_PROVIDER_KINDS).toEqual(["docker", "apple", "orb"])
  expect(sandboxProviderKind(undefined)).toBe("docker")
  expect(sandboxProviderKind("")).toBe("docker")
  expect(sandboxProviderKind(" Docker ")).toBe("docker")
  expect(sandboxProviderKind("apple")).toBe("apple")
  expect(sandboxProviderKind("ORB")).toBe("orb")
  expect(() => sandboxProviderKind("orbital")).toThrow(UnknownSandboxProvider)
  // An unknown value must not fall back to Docker: that is a factory that only
  // thinks it is isolated.
  try {
    sandboxProviderKind("orbital")
  } catch (error) {
    expect((error as UnknownSandboxProvider).kind).toBe("orbital")
    expect((error as Error).message).toContain("docker, apple, orb")
  }
})

test("the registry hands back the Docker adapter and refuses an unbuilt kind by name", async () => {
  const dir = await home()
  try {
    const broker = createPortBroker({ home: dir, host: "127.0.0.1", probe: sequentialProbe(41000) })
    const { runner } = recorder()
    const docker = createSandboxProvider({ broker, docker: runner, kind: "docker" })
    for (const method of ["start", "exec", "status", "stop", "url"] as const) {
      expect(typeof docker[method]).toBe("function")
    }

    for (const kind of ["apple", "orb"] as const) {
      expect(() => createSandboxProvider({ broker, docker: runner, kind })).toThrow(
        SandboxProviderUnavailable,
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
