import { describe, expect, test } from "vitest"
import { passHandoff, passHandoffLimit } from "../src/factory/continuity.ts"

describe("passHandoff", () => {
  test("summarises the previous receipt in one line", () => {
    expect(
      passHandoff({
        pass: 104,
        status: "failed",
        phase: "build",
        exit: 1,
        commit: "d4aa8b88aaaaaaaa",
        events: ["task-1795908966334"],
      }),
    ).toBe(
      "pass 104: status failed; exit 1; phase build; commit d4aa8b88aaaa; events task-1795908966334",
    )
  })

  test("absent facts are absent, not empty", () => {
    expect(passHandoff({ pass: 3, status: "done" })).toBe("pass 3: status done")
    expect(passHandoff({ pass: 3, status: "running", events: [] })).toBe("pass 3: status running")
  })

  test("a long receipt is truncated to the bound", () => {
    const handoff = passHandoff({
      pass: 9,
      status: "failed",
      events: Array.from({ length: 200 }, (_unused, index) => "event-" + String(index)),
    })
    expect(handoff).toBeDefined()
    expect((handoff ?? "").length).toBeLessThanOrEqual(passHandoffLimit + 1)
  })
})
