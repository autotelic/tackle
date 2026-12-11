import { Effect } from "effect"
import { expect, test } from "vitest"
import { execOk, fakeMsb } from "./fake-msb.ts"
import { MsbError, type Msb } from "./msb.ts"
import { makeSandboxes } from "./sandboxes.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const boxes = (
  log: string[],
  overrides: Partial<Msb> = {},
  input: { boot?: ReadonlyArray<string> } = {},
) =>
  makeSandboxes({
    golden: "golden",
    frontDoor: { guestPort: 8080, appPort: 3000 },
    hostPortOf: () => 32100,
    ...input,
    msb: fakeMsb({
      inspect: () => Effect.succeed(undefined),
      fork: (input) =>
        Effect.sync(() => {
          log.push("fork:" + input.id + ":" + input.hostPort)
        }),
      create: (input) =>
        Effect.sync(() => {
          log.push("create:" + input.id)
        }),
      exec: (id, argv) =>
        Effect.sync(() => {
          log.push("exec:" + id + ":" + argv.join(" "))
          return execOk()
        }),
      ...overrides,
    }),
  })

test("open forks the golden onto the key's leased port", async () => {
  const log: string[] = []
  const handle = await run(boxes(log).open("a"))
  expect(log).toEqual(["fork:sbx-a:32100"])
  await run(handle.exec(["ls", "/repo"]))
  expect(log[1]).toBe("exec:sbx-a:ls /repo")
})

test("a fork that fails falls back to a cold create and the boot command", async () => {
  const log: string[] = []
  const handle = await run(
    boxes(
      log,
      { fork: () => Effect.fail(new MsbError({ message: "no golden" })) },
      { boot: ["supervisord -c /etc/supervisor/supervisord.conf"] },
    ).open("b"),
  )
  expect(log).toEqual([
    "create:sbx-b",
    "exec:sbx-b:sh -lc supervisord -c /etc/supervisor/supervisord.conf",
  ])
  expect(handle).toBeDefined()
})

test("an existing stopped sandbox is started, not recreated", async () => {
  const log: string[] = []
  await run(
    boxes(log, {
      inspect: () =>
        Effect.succeed({
          name: "sbx-c",
          status: "Stopped",
          image: undefined,
          ports: [],
          cpus: undefined,
          memoryMib: undefined,
        }),
      start: (id) =>
        Effect.sync(() => {
          log.push("start:" + id)
        }),
    }).open("c"),
  )
  expect(log).toEqual(["start:sbx-c"])
})

test("suspend pauses and remove deletes the key's sandbox", async () => {
  const log: string[] = []
  const sandboxes = boxes(log, {
    pause: (id) =>
      Effect.sync(() => {
        log.push("pause:" + id)
      }),
    remove: (id) =>
      Effect.sync(() => {
        log.push("remove:" + id)
      }),
  })
  await run(sandboxes.suspend("d"))
  await run(sandboxes.remove("d"))
  expect(log).toEqual(["pause:sbx-d", "remove:sbx-d"])
})
