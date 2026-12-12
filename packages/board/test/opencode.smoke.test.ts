import { expect, test } from "vitest"
import type { RunSessionOptions } from "@autotelic/treadle"
import { openCodeHarness } from "../src/factory/opencode.ts"

/**
 * The one claim the layers cannot prove by themselves: that `@alchemy.run/opencode`'s
 * harness starts on the Node storage, answers through the model layer, and keeps its
 * transcript in the workstream's SQLite file.
 *
 * Gated because it needs a running bench and a provider key:
 *
 *   OPENCODE_SMOKE=1 OPENCODE_BENCH=<name> pnpm vitest run test/opencode.smoke.test.ts
 */
test.skipIf(process.env["OPENCODE_SMOKE"] !== "1")(
  "answers one prompt inside a bench",
  async () => {
    const bench = process.env["OPENCODE_BENCH"] ?? ""
    expect(bench).not.toBe("")
    const outcome = await openCodeHarness({ bench, home: "/tmp/opencode-smoke" }, {
      cwd: "/repo",
      prompt: "Reply with the single word: pong",
      maxTurns: 2,
      timeoutMs: 180_000,
      askHumanTimeoutMs: 1000,
      askHuman: async () => "",
      logPath: "/tmp/opencode-smoke/turn.jsonl",
    } as RunSessionOptions)
    expect(outcome.terminal).toBe("completed")
    expect(outcome.lastAssistantText?.toLowerCase()).toContain("pong")
  },
  240_000,
)
