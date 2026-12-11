import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import {
  conversationFile,
  planConversation,
  readConversation,
  writeConversation,
} from "./conversation.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "stack-conversation-"))
  const previous = process.env["FACTORY_HOME"]
  process.env["FACTORY_HOME"] = root
  try {
    await body(root)
  } finally {
    if (previous === undefined) delete process.env["FACTORY_HOME"]
    else process.env["FACTORY_HOME"] = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test("a conversation id with a role becomes a file outside any tree", () =>
  withHome(async (home) => {
    expect(conversationFile("perms-1862/chief", home)).toBe(
      join(home, "conversations", "perms-1862__chief.json"),
    )
  }))

test("write then read returns the record", () =>
  withHome(async (home) => {
    const stored = {
      id: "perms-1862/chief",
      workstream: "perms-1862",
      role: "chief" as const,
      harness: "pi" as const,
      createdAt: "2026-12-10T00:00:00.000Z",
    }
    await writeConversation(stored, home)
    expect(await readConversation(stored.id, home)).toEqual(stored)
  }))

test("a malformed record reads as absence, never a crash", () =>
  withHome(async (home) => {
    const file = conversationFile("x", home)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "{not json")
    expect(await readConversation("x", home)).toBeUndefined()
  }))

test("a reconcile keeps an existing conversation and refuses a different role", () =>
  withHome(async (home) => {
    const existing = {
      id: "perms-1862/chief",
      workstream: "perms-1862",
      role: "chief" as const,
      harness: "pi" as const,
      createdAt: "2026-12-10T00:00:00.000Z",
    }
    const kept = await run(
      planConversation(existing, {
        id: "perms-1862/chief",
        workstream: "perms-1862",
        role: "chief",
        harness: "opencode",
      }),
    )
    expect(kept.harness).toBe("pi")

    const error = await run(
      Effect.flip(
        planConversation(existing, {
          id: "perms-1862/chief",
          workstream: "perms-1862",
          role: "worker",
          harness: "pi",
        }),
      ),
    )
    expect(error.message).toContain("belongs to perms-1862/chief")
    expect(home).toBeDefined()
  }))

test("a new conversation records the generation time it was created", () =>
  withHome(async (home) => {
    const planned = await run(
      planConversation(
        undefined,
        {
          id: "perms-1862/worker",
          workstream: "perms-1862",
          role: "worker",
          harness: "pi",
        },
        new Date("2026-12-10T01:02:03.000Z"),
      ),
    )
    expect(planned.createdAt).toBe("2026-12-10T01:02:03.000Z")
    expect(planned.file).toBe(conversationFile("perms-1862/worker", home))
    expect(home).toBeDefined()
  }))
