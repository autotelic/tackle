import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { acquireFleetSlot, releaseFleetSlot } from "../src/factory/limit.ts"

test("the recorded shop limit binds every starter, not the caller's environment", async () => {
  const home = await mkdtemp(join(tmpdir(), "fleet-limit-"))
  // The daemon says four; a CLI started with a larger limit must still stop at four.
  await writeFile(join(home, "shop.lock"), JSON.stringify({ pid: process.pid, limit: 4 }))
  const slots = []
  for (const limit of [4, 9, 9, 9, 9]) {
    const slot = await acquireFleetSlot({ home, limit })
    if (slot !== null) slots.push(slot)
  }
  expect(slots.length).toBe(4)
  for (const slot of slots) await releaseFleetSlot(slot)
  const spare = await acquireFleetSlot({ home, limit: 9 })
  expect(spare !== null).toBe(true)
  if (spare !== null) await releaseFleetSlot(spare)
  await rm(home, { recursive: true, force: true })
})
