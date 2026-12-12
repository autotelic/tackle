import { mkdtempSync, rmSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  bindBench,
  readWorkstream,
  workstreamFile,
  writeWorkstream,
  type Workstream,
} from "../src/factory/store.ts"

/**
 * `bindBench` is what `factory bench` writes: the control repo's deployed bench becomes a fact
 * on the record. Absence or a half-written field must read as "no bench yet", never as an
 * unreadable workstream, because codemode and OpenCode need the record's other fields to work.
 */

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "factory-bench-binding-"))
  try {
    await body(join(root, "factory"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const at = "2026-01-01T00:00:00.000Z"

const record = (id: string): Workstream => ({
  version: 1,
  id,
  project: "factory",
  label: "wiring",
  repo: "autotelic/tackle",
  path: "/tmp/" + id,
  branch: "factory/wiring",
  head: "0".repeat(40),
  delivery: "trunk",
  base: "main",
  baseSha: "0".repeat(40),
  prHead: "0".repeat(40),
  diverged: false,
  phase: "build",
  deps: [],
  lease: { holder: "test", generation: 1 },
  cursors: { github: "", linear: "" },
  budgets: {
    passesPerPhase: 5,
    wallMinutesPerPass: 30,
    tokensPerDay: 0,
    roundsOfChanges: 2,
  },
  autonomy: [],
  desk: [],
  checkpoint: { sha: "0".repeat(40), ref: "refs/bench/" + id, at, pushed: false },
  createdAt: at,
  updatedAt: at,
})

test("a record binds to a bench and keeps its other fields", () =>
  withHome(async (home) => {
    await writeWorkstream({ record: record("ws"), home })
    const bench = {
      id: "factory-wiring-bench",
      backend: "local" as const,
      arch: "arm64" as const,
      hostPort: 8089,
      domain: "wiring.test",
    }

    const bound = await bindBench({
      id: "ws",
      bench,
      home,
      at: "2026-01-02T00:00:00.000Z",
    })

    expect(bound).toBeDefined()
    expect(bound?.bench).toEqual(bench)
    expect(bound).toMatchObject({
      id: "ws",
      label: "wiring",
      branch: "factory/wiring",
      phase: "build",
      updatedAt: "2026-01-02T00:00:00.000Z",
    })

    const reread = await readWorkstream({ id: "ws", home })
    expect(reread?.bench).toEqual(bench)
    expect(reread?.label).toBe("wiring")
  }))

test("an unknown id binds nothing", () =>
  withHome(async (home) => {
    const bound = await bindBench({
      id: "missing",
      bench: { id: "b", backend: "local", arch: "arm64", hostPort: 8080 },
      home,
    })
    expect(bound).toBeUndefined()
    expect(await readWorkstream({ id: "missing", home })).toBeUndefined()
  }))

test("a bound bench survives a later stale pass write", () =>
  withHome(async (home) => {
    // A pass reads its start record, holds it for minutes, then writes it back. If an operator
    // bound a bench in between, the pass's stale copy must merge the binding back, not clobber
    // it: `bench` is operator-owned, so a write with no `control` keeps the file's placement.
    const start = record("ws")
    await writeWorkstream({ record: start, home })
    const bench = {
      id: "factory-wiring-bench",
      backend: "local" as const,
      arch: "arm64" as const,
      hostPort: 8089,
      domain: "wiring.test",
    }
    await bindBench({ id: "ws", bench, home, at: "2026-01-02T00:00:00.000Z" })

    // The pass's copy predates the binding and carries no bench of its own. A non-control write
    // is a pass write, so `updatedAt` is older than the file's and the stale-merge path runs.
    await writeWorkstream({ record: start, home })

    const reread = await readWorkstream({ id: "ws", home })
    expect(reread?.bench).toEqual(bench)
    expect(reread?.updatedAt).toBe(start.updatedAt)

    // The binding is keyed by id: an unknown id binds to nothing rather than inventing a record.
    expect(
      await bindBench({
        id: "missing",
        bench,
        home,
        at: "2026-01-02T00:00:00.000Z",
      }),
    ).toBeUndefined()
  }))

test("an absent or malformed bench field still decodes as no bench", () =>
  withHome(async (home) => {
    const malformed: ReadonlyArray<unknown> = [
      undefined,
      "not-a-bench",
      { id: "", backend: "local", arch: "arm64", hostPort: 8080 },
      { id: "b", backend: "local", arch: "arm64", hostPort: 70_000 },
      { id: "b", backend: "other", arch: "arm64", hostPort: 8080 },
    ]

    for (const bench of malformed) {
      const file = workstreamFile({ id: "ws", home })
      await writeWorkstream({ record: record("ws"), home })
      // Spread rather than parse-and-mutate: the point is a raw file the schema must survive,
      // and the typed record is the honest source of the other fields.
      const raw = bench === undefined ? record("ws") : { ...record("ws"), bench }
      await writeFile(file, JSON.stringify(raw, null, 2) + "\n")

      const reread = await readWorkstream({ id: "ws", home })
      expect(reread?.id).toBe("ws")
      expect(reread?.bench).toBeUndefined()
    }

    // A defensively-read record is still bindable; that is the whole point of decoding it.
    const bound = await bindBench({
      id: "ws",
      bench: { id: "b", backend: "local", arch: "arm64", hostPort: 8080 },
      home,
      at: "2026-01-03T00:00:00.000Z",
    })
    expect(bound?.bench?.id).toBe("b")
  }))
