import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { openWorkstreamConversation } from "../src/factory/conversation.ts"
import { writeWorkstream, type Workstream } from "../src/factory/store.ts"

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "factory-conversation-"))
  try {
    await body(join(root, "factory"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const record = (id: string, at: string): Workstream => ({
  version: 1,
  id,
  project: "factory",
  label: id,
  repo: "autotelic/tackle",
  path: "/tmp/" + id,
  branch: "main",
  head: "0".repeat(40),
  delivery: "trunk",
  base: "main",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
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
  checkpoint: { sha: "0".repeat(40), ref: "refs/bench/" + id, at, pushed: false },
  createdAt: at,
  updatedAt: at,
})

test("a conversation sees the workstream record through its only capability", () =>
  withHome(async (home) => {
    const at = new Date().toISOString()
    await writeWorkstream({ record: record("ws", at), home })
    const opened = await openWorkstreamConversation({ id: "ws", home, generation: "g1" })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(await opened.session.evaluate("return workstream().id")).toMatchObject({
      ok: true,
      value: "ws",
    })
    expect(await opened.session.evaluate("return workstream().phase")).toMatchObject({
      ok: true,
      value: "build",
    })
  }))

test("a helper written once survives save and reopen", () =>
  withHome(async (home) => {
    const at = new Date().toISOString()
    await writeWorkstream({ record: record("ws", at), home })
    const first = await openWorkstreamConversation({ id: "ws", home, generation: "g1" })
    if (!first.ok) return
    await first.session.evaluate("const mine = () => workstream().repo")
    await first.session.save()

    const again = await openWorkstreamConversation({ id: "ws", home, generation: "g1" })
    if (!again.ok) return
    expect(await again.session.evaluate("return mine()")).toMatchObject({
      ok: true,
      value: "autotelic/tackle",
    })
  }))

test("a snapshot from another generation is refused", () =>
  withHome(async (home) => {
    const at = new Date().toISOString()
    await writeWorkstream({ record: record("ws", at), home })
    const first = await openWorkstreamConversation({ id: "ws", home, generation: "g1" })
    if (!first.ok) return
    await first.session.save()
    const mismatch = await openWorkstreamConversation({ id: "ws", home, generation: "g2" }).catch(
      (error: unknown) => error,
    )
    expect(mismatch).toBeInstanceOf(Error)
    expect(String(mismatch)).toContain("GenerationMismatch")
  }))

test("an unknown workstream is a refusal, not an empty conversation", () =>
  withHome(async (home) => {
    const opened = await openWorkstreamConversation({ id: "nope", home })
    expect(opened).toEqual({ ok: false, reason: "UnknownWorkstream: nope" })
  }))
