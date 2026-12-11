import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { Host } from "psychoscript"
import { GenerationMismatch, openConversation } from "./session.ts"

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "stack-session-"))
  try {
    await body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const globals = () => ({
  double: Host.fn(([n]) => Number(n) * 2),
})

test("a helper defined in one turn is there in the next, after a save and reopen", () =>
  withHome(async (home) => {
    const first = await openConversation({
      key: "perms-1862/chief",
      generation: "g1",
      globals,
      home,
    })
    const defined = await first.evaluate("const helper = (n) => double(n) + 1")
    expect(defined.ok).toBe(true)
    expect(await first.evaluate("return helper(20)")).toMatchObject({ ok: true, value: 41 })
    const bytes = await first.save()
    expect(bytes.length).toBeGreaterThan(0)

    const resumed = await openConversation({
      key: "perms-1862/chief",
      generation: "g1",
      globals,
      home,
    })
    expect(await resumed.evaluate("return helper(2)")).toMatchObject({ ok: true, value: 5 })
    expect(resumed.bindings().map((binding) => binding.name)).toContain("helper")
  }))

test("a snapshot from another generation is refused, not silently resumed", () =>
  withHome(async (home) => {
    const first = await openConversation({ key: "c", generation: "g1", globals, home })
    await first.evaluate("const kept = 1")
    await first.save()
    const mismatch = await openConversation({ key: "c", generation: "g2", globals, home }).catch(
      (error: unknown) => error,
    )
    expect(mismatch).toBeInstanceOf(GenerationMismatch)
    expect((mismatch as GenerationMismatch).found).toBe("g1")
  }))

test("trim unloads a large binding and using it faults it back in", () =>
  withHome(async (home) => {
    const session = await openConversation({ key: "c", generation: "g1", globals, home })
    await session.evaluate("const big = 'x'.repeat(20000)")
    const trimmed = await session.trim({ all: true })
    expect((trimmed as { unloaded: ReadonlyArray<unknown> }).unloaded.length).toBeGreaterThan(0)
    expect(await session.evaluate("return big.length")).toMatchObject({ ok: true, value: 20000 })
  }))
