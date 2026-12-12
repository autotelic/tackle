/* oxlint-disable plumb/prefer-property-tests -- a route table has history; the model drives the real store through it. */
/*
 * The live route table is one JSON file, and a round of benches reconciles together.
 *
 * `upsertRoute` reads the whole table, replaces one row and writes it back. The file write is
 * atomic (unique temp name, then rename), so two writers cannot half-merge the bytes — but
 * neither can the second read see the first write. Two benches that start in the same round
 * therefore each write a table built without the other, and one route disappears even though
 * the proxy still owes both. That is the bug this model asks for: upsert only, so the only
 * fact at stake is "a row I wrote is still routed".
 *
 * What it deliberately does not do: remove rows, check `updatedAt`, or touch the proxy. A
 * removal would make the expected table depend on the order of actions inside a round, and
 * tear does not promise one. Removing rows is the next pass.
 */
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { readRoutes, routesFile, upsertRoute, type RouteRecord } from "../src/provider/routes.ts"

const IDS = ["alpha", "beta", "gamma"] as const

type Id = (typeof IDS)[number]

/** One port per workstream, so a lost row — never a shared port — is what a failure means. */
const PORT: Record<Id, number> = { alpha: 31_001, beta: 31_002, gamma: 31_003 }

const rowOf = (id: Id): RouteRecord => ({
  id,
  host: "bench.example.test",
  port: PORT[id],
  url: "https://bench.example.test:" + String(PORT[id]),
  backend: "local",
  updatedAt: "2026-01-01T00:00:00.000Z",
})

type Act = { op: "upsert"; id: Id }

interface Snap {
  readonly rows: ReadonlyArray<{ readonly id: string; readonly port: number }>
}

/** What the table should hold: every id a step has upserted, and the port it wrote. */
type Live = Record<Id, number | null>

const routes = host<{ home: string }, Act, void, Snap>({
  async open(ctx) {
    const home = join(ctx.dataDir, "factory")
    // `writeRoutes` creates the directory, but the first trial may observe before any write.
    await mkdir(home, { recursive: true })
    // A trial's data dir can outlive the previous run; start from an empty table.
    await rm(routesFile(home), { force: true })
    return { home }
  },
  async act(app, action) {
    await upsertRoute(rowOf(action.id), app.home)
  },
  async observe(app) {
    const rows = await readRoutes(app.home)
    return {
      rows: rows
        .map((row) => ({ id: row.id, port: row.port }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    }
  },
})

export default test<Act, Live, { routes: typeof routes }>({
  id: "factory-routes",
  description: "every bench upserted into the live route table keeps its row",
  maxSteps: 8,
  concurrency: 2,
  hosts: { routes },
  state: (): Live => ({ alpha: null, beta: null, gamma: null }),
  choices(): Choice<Act>[] {
    return IDS.map((id) => choice<Act>({ op: "upsert", id }, 2))
  },
  act(w, action) {
    w.state[action.id] = PORT[action.id]
    w.hosts.routes.send(action)
  },
  check(w) {
    const rows = w.snapshots.routes.rows
    const ids = rows.map((row) => row.id)
    expect(new Set(ids).size, "one-row-per-workstream").toEqual(ids.length)
    const ports = rows.map((row) => row.port)
    expect(new Set(ports).size, "one-route-per-port").toEqual(ports.length)
    for (const id of IDS) {
      const port = w.state[id]
      const row = rows.find((candidate) => candidate.id === id)
      if (port === null) {
        assert(
          row === undefined,
          "unwritten-row-is-absent",
          id + " is routed before it was upserted",
        )
        continue
      }
      assert(
        row !== undefined,
        "written-row-survives",
        id + " was upserted but is no longer routed",
      )
      expect(row.port, "row-keeps-its-port").toEqual(port)
    }
  },
})
