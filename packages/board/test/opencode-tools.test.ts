import { expect, test } from "vitest"
import * as AI from "@alchemy.run/ai"
import * as OpenCode from "@alchemy.run/opencode"
import { factoryTools } from "../src/factory/opencode.ts"

/**
 * `AI.CodingTools` does not include OpenCode's own tools, so the harness list is the only
 * thing that makes `subagent` callable. Pin it here: removing it silently removes a
 * capability that no ordinary prompt exercises.
 */
test("the factory harness lists OpenCode's subagent tool", () => {
  expect(factoryTools).toContain(OpenCode.Subagent)
  expect(factoryTools).toContain(AI.CodingTools)
  expect(OpenCode.Subagent.toolName).toBe("subagent")
})
