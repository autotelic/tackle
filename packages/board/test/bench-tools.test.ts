import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openConversation, type Msb } from "../src/provider.ts"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { benchGlobals } from "../src/factory/bench-tools.ts"

/**
 * The conversation's bench tools are host functions: everything the program can do must cross
 * this boundary, and every call must name the bench. These tests run a real psychoscript session
 * so the host-function contract is exercised, not just the wrapper.
 */

const recording = (calls: Array<ReadonlyArray<string>>, stdout = "hi\n"): Msb =>
  ({
    exec: (_id: string, argv: ReadonlyArray<string>) =>
      Effect.sync(() => {
        calls.push(argv)
        return { code: 0, stdout, stderr: "" }
      }),
  }) as unknown as Msb

const session = async (msb: Msb) =>
  openConversation({
    key: "test/bench-tools",
    generation: "g1",
    home: await mkdtemp(join(tmpdir(), "bench-tools-")),
    globals: () => benchGlobals(msb, "perms-1862"),
  })

test("bench.exec runs a shell line and returns its code and output", async () => {
  const calls: Array<ReadonlyArray<string>> = []
  const opened = await session(recording(calls))
  const result = await opened.evaluate("return await bench.exec('echo hi')")
  expect(result.ok).toBe(true)
  if (result.ok) expect(result.value).toEqual({ code: 0, stdout: "hi\n", stderr: "" })
  expect(calls[0]).toEqual(["sh", "-lc", "echo hi"])
})

test("bench.read returns the file's text", async () => {
  const calls: Array<ReadonlyArray<string>> = []
  const opened = await session(recording(calls, "file body"))
  const result = await opened.evaluate("return await bench.read('/repo/a.txt')")
  expect(result.ok).toBe(true)
  if (result.ok) expect(result.value).toBe("file body")
  expect(calls[0]?.join(" ")).toContain("/repo/a.txt")
})

test("bench.write decodes base64 inside the bench, so the value is not in argv", async () => {
  const calls: Array<ReadonlyArray<string>> = []
  const opened = await session(recording(calls))
  const result = await opened.evaluate("return await bench.write('/repo/b.txt', 'hello')")
  expect(result.ok).toBe(true)
  const command = calls[0]?.[2] ?? ""
  expect(command).toContain(Buffer.from("hello", "utf8").toString("base64"))
  expect(command).not.toContain("hello")
  expect(command).toContain("/repo/b.txt")
})
