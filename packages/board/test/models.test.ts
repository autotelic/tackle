import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  availableAccounts,
  chooseAccount,
  modelsFile,
  readModels,
  type ModelsArtifact,
} from "../src/factory/models.ts"

const artifact = (overrides: Partial<ModelsArtifact> = {}): ModelsArtifact => ({
  id: "opencode-go",
  provider: "opencode",
  inference: { apiUrl: "https://example.test/v1" },
  accounts: [
    { id: "a", keyEnv: "KEY_A" },
    { id: "b", keyEnv: "KEY_B" },
  ],
  limits: { usageUrl: null },
  routing: "least-used",
  present: ["a", "b"],
  ready: true,
  ...overrides,
})

test("a missing or malformed artifact reads as absent, not as a default endpoint", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-models-"))
  try {
    expect(await readModels({ id: "none", home })).toBeUndefined()
    mkdirSync(join(home, "models"), { recursive: true })
    writeFileSync(modelsFile("bad", home), JSON.stringify({ id: "bad" }))
    expect(await readModels({ id: "bad", home })).toBeUndefined()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a declared artifact is read from the stack's file", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-models-"))
  try {
    mkdirSync(join(home, "models"), { recursive: true })
    writeFileSync(modelsFile("declared", home), JSON.stringify(artifact({ id: "declared" })))
    const read = await readModels({ id: "declared", home })
    expect(read?.inference.apiUrl).toBe("https://example.test/v1")
    expect(read?.accounts.map((account) => account.id)).toEqual(["a", "b"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("available accounts are the ones whose key this process has", () => {
  expect(availableAccounts(artifact(), { KEY_B: "b", KEY_A: "  " }).map((a) => a.id)).toEqual(["b"])
  expect(availableAccounts(artifact(), {})).toEqual([])
})

test("least-used picks the lowest readable meter", async () => {
  const chosen = await chooseAccount({
    models: artifact(),
    env: { KEY_A: "key-a", KEY_B: "key-b" },
    usage: async (key) => (key === "key-a" ? 90 : 10),
  })
  expect(chosen?.account.id).toBe("b")
  expect(chosen?.key).toBe("key-b")
})

test("an unreadable meter is not a vote, and no meters means the first present", async () => {
  const one = await chooseAccount({
    models: artifact(),
    env: { KEY_A: "key-a", KEY_B: "key-b" },
    usage: async (key) => (key === "key-a" ? undefined : 10),
  })
  expect(one?.account.id).toBe("b")

  const none = await chooseAccount({
    models: artifact(),
    env: { KEY_A: "key-a", KEY_B: "key-b" },
    usage: async () => undefined,
  })
  expect(none?.account.id).toBe("a")
})

test("routing first never reads a meter", async () => {
  let reads = 0
  const chosen = await chooseAccount({
    models: artifact({ routing: "first" }),
    env: { KEY_A: "key-a", KEY_B: "key-b" },
    usage: async () => {
      reads += 1
      return 0
    },
  })
  expect(chosen?.account.id).toBe("a")
  expect(reads).toBe(0)
})
