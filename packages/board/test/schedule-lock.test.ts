import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { readScheduleState, recordPassStart } from "../src/factory/scheduler.ts"

test("ten concurrent starter stamps all survive the merge", async () => {
  // Two starters wrote the same schedule.json.tmp and one renamed nothing: the daemon log's
  // ENOENT. Per-process temp plus the lock is the fix, and every stamp must be there.
  const home = await mkdtemp(join(tmpdir(), "schedule-"))
  await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      recordPassStart({ id: "ws-" + String(index), at: "2026-12-09T00:00:00.000Z", home }),
    ),
  )
  const state = await readScheduleState({ home })
  expect(Object.keys(state.lastStarted).length).toBe(10)
  await rm(home, { recursive: true, force: true })
})
