/* oxlint-disable plumb/prefer-property-tests -- two fixed tabs; the exact ports and URLs are the claim. */
import { expect, test } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { blockPorts, type PortBlock } from "../src/factory/ports.ts"
import { createPreview, isIdleExpired, readPreview, touchPreview } from "../src/factory/preview.ts"
import {
  databaseNameOf,
  environmentDir,
  environmentFile,
  schemaNameOf,
  type EnvironmentRecord,
} from "../src/factory/services.ts"
import { recordOf, reservePortBlock, type Workstream } from "../src/factory/store.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/** The fixture's services are records, not listeners; the route probe is the one fact it stubs. */
const answers = async (): Promise<boolean> => true

/**
 * The two-tab proof: two workstream records, allocated by the real ledger, get
 * disjoint port blocks and preview URLs that each name their own tab's port.
 *
 * The fixture is data, not a live server. What two tabs actually collide on is
 * the record — a port handed out twice or a URL copied between them — so that is
 * what the test exercises.
 */

const recordFor = (id: string, path: string): Workstream =>
  recordOf({
    id,
    facts: {
      project: "factory",
      label: "environment",
      repo: "autotelic/tackle",
      path,
      branch: "environment/" + id,
      head: "abc",
      delivery: "pr",
      pr: undefined,
      base: "main",
      baseSha: "abc",
      prHead: "abc",
      phase: "build",
      at: clock.iso(),
      checkpoint: { sha: "abc", ref: "refs/bench/" + id, at: "…", pushed: false },
    },
  })

/** Claim a block through the ledger, then write the environment record a live `up` would write. */
const makeTab = async (input: {
  readonly home: string
  readonly id: string
}): Promise<{ readonly workstream: Workstream; readonly environment: EnvironmentRecord }> => {
  const path = join(input.home, "trees", input.id)
  await mkdir(path, { recursive: true })
  const workstream = await reservePortBlock({
    record: recordFor(input.id, path),
    home: input.home,
  })
  const ports = workstream.ports as PortBlock
  const environment: EnvironmentRecord = {
    version: 1,
    workstream: input.id,
    state: "up",
    database: databaseNameOf(input.id),
    schema: schemaNameOf(input.id),
    ports,
    services: [
      {
        name: "ui",
        field: "ui",
        command: "node server.js",
        port: ports.ui,
        pid: 4242,
        health: { state: "healthy", checkedAt: clock.iso() },
      },
    ],
    startedAt: clock.iso(),
  }
  await mkdir(environmentDir(input.home), { recursive: true })
  await writeFile(
    environmentFile({ id: input.id, home: input.home }),
    `${JSON.stringify(environment, null, 2)}\n`,
  )
  return { workstream, environment }
}

const noOverlap = (left: PortBlock, right: PortBlock): boolean => {
  const taken = new Set(blockPorts(left))
  return blockPorts(right).every((port) => !taken.has(port))
}

test("two tabs hold different port blocks, preview URLs and databases", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-environment-"))
  try {
    const alpha = await makeTab({ home, id: "ws-alpha" })
    const beta = await makeTab({ home, id: "ws-beta" })

    // The ledger hands out disjoint blocks: one tab's dev server cannot land on
    // the other's port.
    expect(noOverlap(alpha.workstream.ports!, beta.workstream.ports!)).toBe(true)
    expect(alpha.workstream.ports).not.toEqual(beta.workstream.ports)

    // Each preview is derived from its own tab's ui port and nobody else's.
    const alphaPreview = await createPreview({
      id: "ws-alpha",
      home,
      host: "macbook-pro.tailbd1623.ts.net",
      probe: answers,
      now: clock.iso(43200000),
    })
    const betaPreview = await createPreview({
      id: "ws-beta",
      home,
      host: "macbook-pro.tailbd1623.ts.net",
      probe: answers,
      now: clock.iso(43200000),
    })

    expect(alphaPreview.port).toBe(alpha.workstream.ports!.ui)
    expect(betaPreview.port).toBe(beta.workstream.ports!.ui)
    expect(alphaPreview.port).not.toBe(betaPreview.port)
    expect(alphaPreview.url).toBe(
      `https://macbook-pro.tailbd1623.ts.net:${alpha.workstream.ports!.ui}`,
    )
    expect(betaPreview.url).toBe(
      `https://macbook-pro.tailbd1623.ts.net:${beta.workstream.ports!.ui}`,
    )
    expect(alphaPreview.url).not.toBe(betaPreview.url)

    // The URL lives in the record, so a second reader sees it without the first tab's output.
    expect(await readPreview({ id: "ws-alpha", home })).toEqual(alphaPreview)
    expect(await readPreview({ id: "ws-beta", home })).toEqual(betaPreview)

    // Host services are namespaced, not shared: one database and one schema each.
    expect(alpha.environment.database).not.toBe(beta.environment.database)
    expect(alpha.environment.schema).not.toBe(beta.environment.schema)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("touching one tab ages only that tab, and an idle tab keeps its block and URL", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-environment-"))
  try {
    const alpha = await makeTab({ home, id: "ws-alpha" })
    const beta = await makeTab({ home, id: "ws-beta" })
    const at = clock.iso(43200000)

    const alphaPreview = await createPreview({
      id: "ws-alpha",
      home,
      host: "host.ts.net",
      probe: answers,
      now: at,
      idleTtlSeconds: 60,
    })
    const betaPreview = await createPreview({
      id: "ws-beta",
      home,
      host: "host.ts.net",
      probe: answers,
      now: at,
      idleTtlSeconds: 60,
    })

    // Alpha is opened again; beta is not.
    const touched = await touchPreview({
      id: "ws-alpha",
      home,
      now: clock.iso(43250000),
    })
    expect(touched.lastActivityAt).toBe(clock.iso(43250000))
    expect((await readPreview({ id: "ws-beta", home }))!.lastActivityAt).toBe(at)

    const later = clock.iso(43270000)
    expect(isIdleExpired({ preview: touched, now: later })).toBe(false)
    expect(isIdleExpired({ preview: betaPreview, now: later })).toBe(true)

    // Going idle is not teardown: the block and URL are unchanged, so the next
    // `up` brings the same tab back on the same ports.
    const idle = await readPreview({ id: "ws-beta", home })
    expect(idle!.port).toBe(beta.workstream.ports!.ui)
    expect(idle!.url).toBe(betaPreview.url)
    expect((await readPreview({ id: "ws-alpha", home }))!.lastActivityAt).not.toBe(
      idle!.lastActivityAt,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
