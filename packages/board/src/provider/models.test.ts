import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { ensureModels, modelsAttributes, modelsFile, type ModelsProps } from "./models.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect))

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "stack-models-"))
  try {
    await body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const props = (home: string): ModelsProps => ({
  id: "opencode-go",
  provider: "opencode",
  apiUrl: "https://opencode.ai/inference/go/openai/v1",
  usageUrl: "https://opencode.ai/inference/go/v1/usage",
  accounts: [{ id: "default", keyEnv: "OPENCODE_API_KEY" }],
  routing: "least-used",
  home,
})

test("reconcile writes the runtime contract with names, never values", () =>
  withHome(async (home) => {
    const secret = "sk-test-do-not-store-0001"
    const attributes = await run(ensureModels(props(home), { env: { OPENCODE_API_KEY: secret } }))

    expect(attributes).toEqual({
      id: "opencode-go",
      provider: "opencode",
      inference: { apiUrl: "https://opencode.ai/inference/go/openai/v1" },
      accounts: [{ id: "default", keyEnv: "OPENCODE_API_KEY" }],
      limits: { usageUrl: "https://opencode.ai/inference/go/v1/usage" },
      routing: "least-used",
      present: ["default"],
      ready: true,
      file: join(home, "models", "opencode-go.json"),
    })

    const text = readFileSync(modelsFile(props(home)), "utf8")
    expect(text).not.toContain(secret)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(attributes)))
    expect(JSON.parse(text).present).toEqual(["default"])
    expect(statSync(modelsFile(props(home))).mode & 0o777).toBe(0o600)
  }))

test("absent keys leave ready false without failing reconcile", () =>
  withHome(async (home) => {
    const attributes = await run(ensureModels(props(home), { env: {} }))
    expect(attributes.ready).toBe(false)
    expect(attributes.present).toEqual([])
    const text = readFileSync(modelsFile(props(home)), "utf8")
    expect(text).not.toContain("OPENCODE_API_KEY=")
    expect(JSON.parse(text).ready).toBe(false)
  }))

test("an empty value counts as absent, and multiple accounts report only present names", () =>
  withHome(async (home) => {
    const attributes = await run(
      modelsAttributes(
        {
          ...props(home),
          accounts: [
            { id: "one", keyEnv: "ONE_KEY" },
            { id: "two", keyEnv: "TWO_KEY" },
          ],
        },
        { ONE_KEY: "", TWO_KEY: "value" },
      ),
    )
    expect(attributes.present).toEqual(["two"])
    expect(attributes.ready).toBe(true)
  }))

test("an empty apiUrl is a named refusal", () =>
  withHome(async (home) => {
    const error = await flip(ensureModels({ ...props(home), apiUrl: "  " }, { env: {} }))
    expect(error._tag).toBe("ModelsError")
    expect(error.message).toContain("empty apiUrl")
  }))

test("a relative apiUrl is a named refusal", () =>
  withHome(async (home) => {
    const error = await flip(ensureModels({ ...props(home), apiUrl: "/inference/go" }, { env: {} }))
    expect(error._tag).toBe("ModelsError")
    expect(error.message).toContain("not an absolute URL")
  }))

test("an empty account list is a named refusal", () =>
  withHome(async (home) => {
    const error = await flip(ensureModels({ ...props(home), accounts: [] }, { env: {} }))
    expect(error._tag).toBe("ModelsError")
    expect(error.message).toContain("no accounts")
  }))

test("duplicate account ids are a named refusal", () =>
  withHome(async (home) => {
    const error = await flip(
      ensureModels(
        {
          ...props(home),
          accounts: [
            { id: "default", keyEnv: "ONE_KEY" },
            { id: "default", keyEnv: "TWO_KEY" },
          ],
        },
        { env: {} },
      ),
    )
    expect(error._tag).toBe("ModelsError")
    expect(error.message).toContain("repeats account id default")
  }))
