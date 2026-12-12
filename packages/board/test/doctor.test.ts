import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { fleetSlots, renderDoctor } from "../src/factory/doctor.ts"

test("fleet slots report the pid and whether it is alive", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-doctor-"))
  try {
    mkdirSync(join(home, "fleet"), { recursive: true })
    writeFileSync(join(home, "fleet", "slot-0.pid"), String(process.pid))
    writeFileSync(join(home, "fleet", "slot-1.pid"), "999999")
    expect(await fleetSlots(home)).toEqual([
      { index: 0, pid: process.pid, alive: true },
      { index: 1, pid: 999999, alive: false },
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a failed check is visible in the rendered report", () => {
  const text = renderDoctor({
    ok: false,
    checks: [{ name: "fleet", ok: false, detail: "2/2 slots held" }],
  })
  expect(text).toContain("FAIL fleet: 2/2 slots held")
  expect(text).toContain("doctor found a problem")
})
