import { expect, test } from "vitest"
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Sandboxes } from "@alchemy.run/ai"
import type * as SandboxApi from "alchemy/Sandbox"
import { MsbSandboxes } from "./msb-sandboxes.ts"
import { databasePathOf } from "./opencode-storage.ts"

/** `AI.Sandboxes` names `RuntimeContext` in its effect types; this test is not a deployment. */
const RuntimeStub = Layer.succeed(RuntimeContext, {
  Type: "test",
  id: "test",
  env: {},
  get: () => Effect.succeed(undefined),
  set: (id: string) => Effect.succeed(id),
} satisfies BaseRuntimeContext)

const fake = (
  result: (argv: ReadonlyArray<string>) => {
    code?: number
    stdout?: string
    stderr?: string
  } = () => ({}),
) => {
  const calls: Array<ReadonlyArray<string>> = []
  const runner = async (argv: ReadonlyArray<string>) => {
    calls.push([...argv])
    return { code: 0, stdout: "", stderr: "", ...result(argv) }
  }
  return { calls, runner }
}

const runWith = <A, E>(
  layer: Layer.Layer<Sandboxes>,
  effect: Effect.Effect<A, E, Sandboxes | RuntimeContext>,
): Promise<A> => Effect.runPromise(Effect.provide(effect, Layer.mergeAll(layer, RuntimeStub)))

const handleOf = (layer: Layer.Layer<Sandboxes>) =>
  runWith(
    layer,
    Effect.gen(function* () {
      const sandboxes = yield* Sandboxes
      return yield* sandboxes.open("k")
    }),
  )

const execOf = (
  handle: Awaited<ReturnType<typeof handleOf>>,
  command: SandboxApi.Command,
  options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
) =>
  Effect.runPromise(
    Effect.provide(handle.exec(command, options), RuntimeStub) as Effect.Effect<
      { readonly exitCode: number | undefined; readonly stdout?: string; readonly stderr?: string },
      unknown,
      never
    >,
  )

test("a string command runs through the bench's bash", async () => {
  const { calls, runner } = fake()
  const handle = await handleOf(MsbSandboxes({ name: "bench-a", runner }))
  await execOf(handle, "echo hi")

  expect(calls[0]).toEqual(["exec", "bench-a", "--", "bash", "-lc", "echo hi"])
})

test("cwd, env and a millisecond timeout become msb flags", async () => {
  const { calls, runner } = fake()
  const handle = await handleOf(MsbSandboxes({ name: "bench-a", runner }))
  await execOf(handle, ["ls", "-l"], { cwd: "/repo", env: { A: "1" }, timeout: 1500 })

  expect(calls[0]).toEqual([
    "exec",
    "--env",
    "A=1",
    "--workdir",
    "/repo",
    "--timeout",
    "2",
    "bench-a",
    "--",
    "ls",
    "-l",
  ])
})

test("a command's non-zero exit is a result, an msb error is a refusal", async () => {
  let reply = { code: 3, stdout: "out", stderr: "" }
  const handle = await handleOf(MsbSandboxes({ name: "bench-a", runner: async () => reply }))
  expect(await execOf(handle, ["false"])).toEqual({
    exitCode: 3,
    stdout: "out",
    stderr: "",
  })

  reply = { code: 1, stdout: "", stderr: "error: sandbox not found" }
  const failing = await handleOf(MsbSandboxes({ name: "bench-a", runner: async () => reply }))
  const error = (await Effect.runPromise(
    Effect.provide(Effect.flip(failing.exec(["ls"])), RuntimeStub) as Effect.Effect<
      { readonly _tag: string },
      never,
      never
    >,
  )) as { readonly _tag: string }
  expect(error._tag).toBe("SandboxError")
})

test("suspend and remove inspect first, so an absent bench is a no-op", async () => {
  const { calls, runner } = fake((argv) =>
    argv[0] === "inspect" ? { code: 1, stderr: "error: sandbox not found" } : {},
  )
  const service = await Effect.runPromise(
    Effect.provide(
      Effect.service(Sandboxes),
      Layer.mergeAll(MsbSandboxes({ name: "bench-a", runner }), RuntimeStub),
    ),
  )
  await Effect.runPromise(Effect.provide(service.suspend("k"), RuntimeStub))
  await Effect.runPromise(Effect.provide(service.remove("k"), RuntimeStub))

  expect(calls).toEqual([
    ["inspect", "bench-a", "--format", "json"],
    ["inspect", "bench-a", "--format", "json"],
  ])
})

test("a workstream's database is one file under the factory's opencode directory", () => {
  expect(databasePathOf({ directory: "/home/x/.factory/opencode", id: "ws-1" })).toBe(
    "/home/x/.factory/opencode/ws-1.sqlite",
  )
})
