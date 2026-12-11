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

test("an unwired harness is a named refusal, not a Pi fallback", async () => {
  await expect(
    runHarness("opencode", {} as RunSessionOptions),
  ).rejects.toBeInstanceOf(HarnessUnavailable)
  await expect(runHarness("opencode", {} as RunSessionOptions)).rejects.toThrow(
    "@alchemy.run/opencode",
  )
})
