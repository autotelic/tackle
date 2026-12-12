/* oxlint-disable plumb/prefer-property-tests -- a route table has history; the model drives the real store through it. */
/*
 * The live route table is one JSON file, and a round of benches reconciles together.
 *
 * `upsertRoute` and `removeRoute` each read the whole table, change one row and write it back.
 * The file write is atomic (unique temp name, then rename), so two writers cannot half-merge the
 * bytes; a per-home lock file serialises the read-modify-write across processes, so two benches
 * that start in the same round take turns instead of overwriting one another. What the lock does
 * NOT tell the model is *which* turn came first: tear acts a round's sends in the same tick and
 * fixes no order between them, so the row that survives is the one whose locked write ran last.
 *
 * This model therefore keeps a per-workstream status that is the *set* of outcomes any serial
 * order of a round can produce, and asserts the observed table is one of them:
 *
 *   - a row touched only by upserts this round is present, with its port;
 *   - a row touched only by removes this round is absent;
 *   - a row touched by both this round — a start and a stop reconciled together — is either
 *     present or absent. The client cannot promise one, because the two locked writes may land
 *     in either order; asserting a single winner would be asserting an order tear never gave.
 *
 * Once a round settles, its set folds into a carried status; a later round that leaves a row
 * untouched keeps that set, and one that touches it replaces it (the last locked write wins
 * regardless of what came before). Across workstreams the table stays a set: one row per id,
 * one route per port.
 *
 * What it deliberately does not do: check `updatedAt`, or touch the proxy. A stop is a remove
 * here; whether the proxy has drained the old route is the proxy's own test.
 */
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import {
  readRoutes,
  removeRoute,
  routesFile,
  upsertRoute,
  type RouteRecord,
} from "../src/provider/routes.ts"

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

type Op = "upsert" | "remove"

type Act = { op: Op; id: Id }

interface Snap {
  readonly rows: ReadonlyArray<{ readonly id: string; readonly port: number }>
}

/** Whether a row may be present or absent: the set of outcomes a serial order of a round can make. */
interface Status {
  readonly present: boolean
  readonly absent: boolean
}

type Ops = ReadonlyArray<Op>

interface Live {
  /** The status carried from earlier rounds, before the current round is folded in. */
  readonly status: Record<Id, Status>
  /** The operations seen in the current round, per workstream, still unordered. */
  readonly tickOps: Record<Id, Ops>
  /** The step whose operations are in `tickOps`; a new step folds the last one into `status`. */
  lastStep: number
}

/** The outcomes any serial order of one round's operations can leave for a single id. */
const statusOf = (ops: Ops): Status => {
  const upserts = ops.filter((op) => op === "upsert").length
  const removes = ops.length - upserts
  // The last locked write wins; if both kinds ran, either could have been last.
  return { present: upserts > 0, absent: removes > 0 }
}

const emptyStatus = (): Status => ({ present: false, absent: true })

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
    if (action.op === "upsert") {
      await upsertRoute(rowOf(action.id), app.home)
    } else {
      await removeRoute(action.id, app.home)
    }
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
  description:
    "every bench the table says is routed keeps its row, and a stopped bench stops resolving",
  maxSteps: 10,
  concurrency: 2,
  hosts: { routes },
  state: (): Live => ({
    status: { alpha: emptyStatus(), beta: emptyStatus(), gamma: emptyStatus() },
    tickOps: { alpha: [], beta: [], gamma: [] },
    lastStep: 0,
  }),
  choices(): Choice<Act>[] {
    return IDS.flatMap((id) => [
      choice<Act>({ op: "upsert", id }, 3),
      choice<Act>({ op: "remove", id }, 2),
    ])
  },
  act(w, action) {
    // A new round: fold the round that just settled into the carried status, then start fresh.
    if (w.step !== w.state.lastStep) {
      for (const id of IDS) {
        const ops = w.state.tickOps[id]
        if (ops.length > 0) w.state.status[id] = statusOf(ops)
        w.state.tickOps[id] = []
      }
      w.state.lastStep = w.step
    }
    // Same round: keep the operations unordered; the check reads them as a set.
    w.state.tickOps[action.id] = [...w.state.tickOps[action.id], action.op]
    w.hosts.routes.send(action)
  },
  check(w) {
    const rows = w.snapshots.routes.rows
    const ids = rows.map((row) => row.id)
    expect(new Set(ids).size, "one-row-per-workstream").toEqual(ids.length)
    const ports = rows.map((row) => row.port)
    expect(new Set(ports).size, "one-route-per-port").toEqual(ports.length)
    for (const id of IDS) {
      // This round's unordered operations, if any, are the truth; otherwise the carried status.
      const ops = w.state.tickOps[id]
      const status = ops.length > 0 ? statusOf(ops) : w.state.status[id]
      const row = rows.find((candidate) => candidate.id === id)
      if (status.present && status.absent) {
        // A start and a stop touched this row this round; either locked order may have won.
        if (row !== undefined) expect(row.port, "ambiguous-row-keeps-its-port").toEqual(PORT[id])
        continue
      }
      if (status.present) {
        assert(
          row !== undefined,
          "started-row-survives",
          id + " was upserted but is no longer routed",
        )
        expect(row.port, "row-keeps-its-port").toEqual(PORT[id])
        continue
      }
      assert(row === undefined, "stopped-row-stays-absent", id + " was removed but is still routed")
    }
  },
})
