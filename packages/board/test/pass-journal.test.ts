import { describe, expect, test } from "vitest"
import { passHandoff, passHandoffLimit, passJournalKey } from "../src/factory/pass-journal.ts"

describe("passJournalKey", () => {
  test("names the journal by workstream and pass", () => {
    expect(passJournalKey({ workstream: "permissions-1862", pass: 105 })).toBe(
      "permissions-1862.pass-105",
    )
  })

  test("a different pass is a different journal", () => {
    const first = passJournalKey({ workstream: "permissions-1862", pass: 104 })
    const second = passJournalKey({ workstream: "permissions-1862", pass: 105 })
    expect(first).not.toBe(second)
  })

  test("the same pass is the same journal, so a replayed pass resumes", () => {
    expect(passJournalKey({ workstream: "tackle-room-bridge", pass: 106 })).toBe(
      passJournalKey({ workstream: "tackle-room-bridge", pass: 106 }),
    )
  })

  test("a name cannot escape the durable directory", () => {
    // A workstream id is not trusted to be a safe file name; a slash would nest the journal.
    expect(passJournalKey({ workstream: "../../etc/passwd", pass: 1 })).toBe("etc-passwd.pass-1")
    expect(passJournalKey({ workstream: "", pass: 2 })).toBe("unknown.pass-2")
  })
})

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
