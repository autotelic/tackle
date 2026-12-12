import { expect, test } from "vitest"
import type { RunSessionOptions } from "@autotelic/treadle"
import { harnessKind, HarnessUnavailable, runHarness } from "../src/factory/harness.ts"

test("a harness worker names its kind, and nothing else is one", () => {
  expect(harnessKind("harness:pi")).toBe("pi")
  expect(harnessKind("harness:opencode")).toBe("opencode")
  expect(harnessKind("harness:treadle")).toBeUndefined()
  expect(harnessKind("intercom:session")).toBeUndefined()
  expect(harnessKind("node run-session.ts")).toBeUndefined()
})

test("OpenCode without a bench is a named refusal, not a host run", async () => {
  await expect(runHarness("opencode", {} as RunSessionOptions)).rejects.toBeInstanceOf(
    HarnessUnavailable,
  )
  await expect(runHarness("opencode", {} as RunSessionOptions)).rejects.toThrow("needs a bench")
})
