import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"

test("a fleet-full refusal leaves no pass lock behind", async () => {
  // The leak: runPass took the pass lock, found no fleet slot, returned, and never removed it —
  // so the stream read `PassRunning: lock held by <daemon>` until the 35-minute ceiling.
  const home = mkdtempSync(join(tmpdir(), "passlock-"))
  mkdirSync(join(home, "workstreams"), { recursive: true })
  mkdirSync(join(home, "fleet"), { recursive: true })
  // Fill every slot the shop allows so the next acquisition must fail.
  const lock = JSON.stringify({ pid: process.pid, limit: 1 })
  writeFileSync(join(home, "shop.lock"), lock)
  writeFileSync(join(home, "fleet", "slot-0.pid"), String(process.pid))
  const { runPass } = await import("../src/factory/kernel.ts")
  const outcome = await runPass({
    id: "w",
    worker: "true",
    at: new Date().toISOString(),
    phase: "build",
    home,
  } as never)
  expect(outcome.ok).toBe(false)
  expect(String((outcome as { reason: string }).reason)).toContain("FleetBusy")
  expect(existsSync(join(home, "workstreams", "w.pass.lock"))).toBe(false)
  rmSync(home, { recursive: true, force: true })
})
