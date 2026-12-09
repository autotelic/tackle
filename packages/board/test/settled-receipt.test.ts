import { expect, test } from "vitest"
import { truthOf } from "../src/factory/truth.ts"

const pass = (n: number, status: string, commit: string | null) => ({
  pass: n,
  status,
  at: "2026-12-09T21:33:32.667Z",
  phase: "build",
  events: [],
  checkpoint: undefined,
  ...(commit === null ? {} : { commit }),
  filesTouched: commit === null ? [] : ["a.ts", "b.ts"],
})

test("a running pass does not hide what the last finished pass shipped", () => {
  const truth = truthOf({
    activity: {
      workstream: "w",
      lastPass: pass(29, "running", null),
      lastSettled: pass(28, "done", "9bbf6a2e"),
      pending: [],
      lastEvent: null,
      blockedBy: [],
      phase: "build",
      state: "working",
    } as never,
    desk: [],
  })
  expect(truth.lastReceipt?.commit).toBeNull()
  expect(truth.lastSettledReceipt?.commit).toBe("9bbf6a2e")
  expect(truth.lastSettledReceipt?.pass).toBe(28)
})
