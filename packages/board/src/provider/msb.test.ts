import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { Effect } from "effect"
import { makeMsb, type ExecResult, type Runner } from "./msb.ts"

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" })

const recorder = (respond: (argv: ReadonlyArray<string>) => ExecResult = () => ok()) => {
  const calls: Array<ReadonlyArray<string>> = []
  const runner: Runner = async (argv) => {
    calls.push([...argv])
    return respond(argv)
  }
  return { calls, runner }
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

test("create publishes one port and turns on the host network group", async () => {
  const { calls, runner } = recorder()
  const msb = makeMsb({ runner })
  await run(
    msb.create({
      id: "bench-a",
      image: "node:26-bookworm",
      hostPort: 32100,
      guestPort: 8080,
      cpus: 2,
      memoryMib: 1536,
      rootDiskMib: 8192,
    }),
  )
  expect(calls[0]).toEqual([
    "create",
    "node:26-bookworm",
    "--name",
    "bench-a",
    "-c",
    "2",
    "-m",
    "1536M",
    "--root-disk",
    "8192M",
    "--port",
    "32100:8080",
    "--net",
    "public,host",
  ])
})

test("char: a golden has no published port", async () => {
  const { calls, runner } = recorder()
  const msb = makeMsb({ runner })
  await run(
    msb.create({
      id: "golden",
      image: "node:26-bookworm",
      guestPort: 8080,
      cpus: 2,
      memoryMib: 1536,
    }),
  )
  expect(calls[0]).not.toContain("--port")
  expect(calls[0]).not.toContain("--root-disk")
})

test("create from a golden snapshot names the checkpoint", async () => {
  const { calls, runner } = recorder()
  const msb = makeMsb({ runner })
  await run(
    msb.create({
      id: "bench-b",
      image: "bench:shakti",
      hostPort: 32104,
      guestPort: 8080,
      cpus: 2,
      memoryMib: 1536,
      from: { name: "golden", checkpoint: "ready" },
    }),
  )
  expect(calls[0]?.slice(0, 5)).toEqual([
    "create",
    "--from-snapshot",
    "golden",
    "--checkpoint",
    "ready",
  ])
})

test("fork names the source and the child's own port", async () => {
  const { calls, runner } = recorder()
  const msb = makeMsb({ runner })
  await run(msb.fork({ source: "golden", id: "bench-c", hostPort: 32108, guestPort: 8080 }))
  expect(calls[0]).toEqual([
    "fork",
    "golden",
    "-n",
    "bench-c",
    "-p",
    "32108:8080",
    // A golden inherits the local host-backed resources; msb needs the explicit grant.
    "--dangerously-inherit-resources",
  ])
})

test("exec passes env and workdir before the sandbox name", async () => {
  const { calls, runner } = recorder()
  const msb = makeMsb({ runner })
  await run(
    msb.exec("bench-a", ["sh", "-lc", "true"], {
      env: { GH_TOKEN: "placeholder" },
      cwd: "/repo",
    }),
  )
  expect(calls[0]).toEqual([
    "exec",
    "--env",
    "GH_TOKEN=placeholder",
    "--workdir",
    "/repo",
    "bench-a",
    "--",
    "sh",
    "-lc",
    "true",
  ])
})

test("inspect reads ports and resources from the engine's JSON", async () => {
  const payload = JSON.stringify({
    name: "bench-a",
    status: "Running",
    config: {
      image: "bench:shakti",
      network: { ports: [{ host_port: 32100, guest_port: 8080, host_bind: "127.0.0.1" }] },
      resources: { cpus: 2, memory_mib: 1536 },
    },
  })
  const { runner } = recorder(() => ok(payload))
  const msb = makeMsb({ runner })
  expect(await run(msb.inspect("bench-a"))).toEqual({
    name: "bench-a",
    status: "Running",
    image: "bench:shakti",
    ports: [{ hostPort: 32100, guestPort: 8080, hostBind: "127.0.0.1", protocol: undefined }],
    cpus: 2,
    memoryMib: 1536,
  })
})

test("a missing sandbox is an absence, not a failure", async () => {
  const { runner } = recorder(() => ({ code: 1, stdout: "", stderr: "no such sandbox" }))
  const msb = makeMsb({ runner })
  expect(await run(msb.inspect("nope"))).toBeUndefined()
})

test("a failing command is a MsbError with the argv in it", async () => {
  const { runner } = recorder(() => ({ code: 2, stdout: "", stderr: "boom" }))
  const msb = makeMsb({ runner })
  const error = await run(Effect.flip(msb.start("bench-a")))
  expect(error.message).toContain("msb start bench-a exited 2: boom")
})

test("the snapshot budget is read at create, so it is written before one", async () => {
  const root = mkdtempSync(join(tmpdir(), "msb-config-"))
  try {
    const path = join(root, "config.json")
    writeFileSync(path, JSON.stringify({ sandbox_defaults: { cpus: 2 } }))
    process.env["MSB_CONFIG_PATH"] = path
    const msb = makeMsb({ runner: async () => ok() })
    await run(msb.configureSnapshots(64))
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      sandbox_defaults: { cpus: number }
      snapshots: { max_filesystem_state_mib: number }
    }
    expect(parsed.sandbox_defaults.cpus).toBe(2)
    expect(parsed.snapshots.max_filesystem_state_mib).toBe(64)
  } finally {
    delete process.env["MSB_CONFIG_PATH"]
    rmSync(root, { recursive: true, force: true })
  }
})
