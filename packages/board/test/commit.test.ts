import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { selectShipPaths } from "../src/factory/commit.ts"
import { appendEvent } from "../src/factory/events.ts"

test("a sweep ships tracked and contract-named paths, and leaves unnamed scratch", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-ship-paths-"))
  try {
    await appendEvent({
      id: "ws",
      home,
      event: {
        id: "task-1",
        kind: "task",
        at: "2026-11-29T00:00:00.000Z",
        payload: { task: "write services/ui/app/parts.tsx" },
        status: "pending",
      },
    })
    const selected = await selectShipPaths({
      id: "ws",
      home,
      status:
        "?? services/ui/app/parts.tsx\n?? __probe.mjs\n M README.md\nR  old/place.ts -> new/place.ts\n",
    })
    expect(selected.paths).toEqual([
      "services/ui/app/parts.tsx",
      "README.md",
      "old/place.ts",
      "new/place.ts",
    ])
    expect(selected.scratch).toEqual(["__probe.mjs"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
