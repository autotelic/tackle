import type { Sandbox } from "e2b"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { e2bClient } from "./e2b.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

interface Call {
  readonly call: string
}

const fake = (calls: Call[]) => {
  const sandbox = {
    sandboxId: "sbx-1",
    getHost: (port: number) => port + "-sbx-1.e2b.app",
    commands: {
      run: async (command: string) => {
        calls.push({ call: "run:" + command })
        return { exitCode: 0, stdout: "ok", stderr: "" }
      },
    },
    kill: async () => {
      calls.push({ call: "kill" })
      return true
    },
  }
  const klass = {
    create: async (template: string, opts: { metadata: { key: string }; apiKey?: string }) => {
      calls.push({
        call: "create:" + template + ":" + opts.metadata.key + ":" + (opts.apiKey ?? ""),
      })
      return sandbox
    },
    list: (opts: { query: { metadata: { key: string } } }) => {
      calls.push({ call: "list:" + opts.query.metadata.key })
      return { hasNext: true, nextItems: async () => [sandbox] }
    },
    connect: async (id: string) => {
      calls.push({ call: "connect:" + id })
      return sandbox
    },
  }
  return klass as unknown as typeof Sandbox
}

test("create names the template, the key and the API key, and publishes E2B's URL", async () => {
  const calls: Call[] = []
  const client = e2bClient({ apiKey: "e2b-key", port: 8080, sandboxClass: fake(calls) })
  const sandbox = await run(
    client.create({ key: "perms-1862", template: "bench-shakti", arch: "amd64" }),
  )
  expect(sandbox.url).toBe("https://8080-sbx-1.e2b.app")
  expect(calls[0]?.call).toBe("create:bench-shakti:perms-1862:e2b-key")
})

test("find lists by metadata key and connects to the running sandbox", async () => {
  const calls: Call[] = []
  const client = e2bClient({ apiKey: "e2b-key", sandboxClass: fake(calls) })
  const sandbox = await run(client.find("perms-1862"))
  expect(sandbox?.id).toBe("sbx-1")
  expect(calls.map((call) => call.call)).toEqual(["list:perms-1862", "connect:sbx-1"])
})

test("exec quotes each argv member and stop kills the sandbox", async () => {
  const calls: Call[] = []
  const client = e2bClient({ apiKey: "e2b-key", sandboxClass: fake(calls) })
  const sandbox = await run(client.find("perms-1862"))
  if (sandbox === undefined) return
  expect(await run(sandbox.exec(["sh", "-lc", "echo hi"]))).toEqual({
    code: 0,
    stdout: "ok",
    stderr: "",
  })
  await run(sandbox.stop)
  expect(calls.at(-2)?.call).toBe("run:'sh' '-lc' 'echo hi'")
  expect(calls.at(-1)?.call).toBe("kill")
})
