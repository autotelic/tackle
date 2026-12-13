import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  readHostConfig,
  readRoutes,
  recordOf,
  removeRoute,
  reprobeRoutes,
  routeAnswers,
  routesFor,
  upsertRoute,
  writeHostConfig,
} from "./routes.ts"

/** The fixture writes rows for ports nothing listens on; the probe is the one fact it stubs. */
const answers = async (): Promise<boolean> => true

const withHome = async (body: (home: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "stack-routes-"))
  try {
    await body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("a reconciled bench writes one route, and re-reconciling replaces it", () =>
  withHome(async (home) => {
    const route = recordOf({
      id: "a",
      backend: "local",
      preview: { kind: "hostPort", host: "app.test", port: 32100 },
      now: new Date("2026-12-10T00:00:00.000Z"),
    })
    expect(route).toBeDefined()
    if (route === undefined) return
    await upsertRoute(route, home, { probe: answers })
    await upsertRoute({ ...route, updatedAt: "2026-12-10T01:00:00.000Z" }, home, { probe: answers })
    const rows = await readRoutes(home)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.updatedAt).toBe("2026-12-10T01:00:00.000Z")
    expect(await routesFor(home)).toEqual([
      { host: "app.test", port: 32100, url: "https://app.test:32100" },
    ])
  }))

test("a route is written only while its port answers, and a dead row is removed", () =>
  withHome(async (home) => {
    const route = recordOf({
      id: "a",
      backend: "local",
      preview: { kind: "hostPort", host: "app.test", port: 32100 },
    })
    if (route === undefined) return
    let up = true
    const probe = async (): Promise<boolean> => up
    expect(await upsertRoute(route, home, { probe })).toBe(true)
    expect((await readRoutes(home)).map((row) => row.id)).toEqual(["a"])

    up = false
    expect(await upsertRoute(route, home, { probe })).toBe(false)
    expect(await readRoutes(home)).toEqual([])
  }))

test("a hosted route is opaque: the default probe does not touch loopback", async () => {
  expect(
    await routeAnswers({
      id: "hosted",
      backend: "archil",
      host: "8080-x.archil.app",
      port: 443,
      url: "https://8080-x.archil.app",
      updatedAt: "2026-12-10T00:00:00.000Z",
    }),
  ).toBe(true)
})

test("removing a bench's route makes it stop resolving", () =>
  withHome(async (home) => {
    const a = recordOf({
      id: "a",
      backend: "local",
      preview: { kind: "hostPort", host: "a.test", port: 1 },
    })
    const b = recordOf({
      id: "b",
      backend: "local",
      preview: { kind: "providerUrl", url: "https://b.test" },
    })
    if (a === undefined || b === undefined) return
    await upsertRoute(a, home, { probe: answers })
    await upsertRoute(b, home, { probe: answers })
    await removeRoute("a", home)
    expect((await readRoutes(home)).map((row) => row.id)).toEqual(["b"])
  }))

test("re-probing the whole table removes every dead row in one pass", () =>
  withHome(async (home) => {
    const live = recordOf({
      id: "live",
      backend: "local",
      preview: { kind: "hostPort", host: "app.test", port: 32100 },
    })
    const dead = recordOf({
      id: "dead",
      backend: "local",
      preview: { kind: "hostPort", host: "app.test", port: 32200 },
    })
    const hosted = recordOf({
      id: "hosted",
      backend: "archil",
      preview: { kind: "providerUrl", url: "https://8080-x.archil.app" },
    })
    if (live === undefined || dead === undefined || hosted === undefined) return
    await upsertRoute(live, home, { probe: answers })
    await upsertRoute(dead, home, { probe: answers })
    await upsertRoute(hosted, home, { probe: answers })

    const kept = await reprobeRoutes(home, {
      probe: async (record) => record.id === "live" || record.backend !== "local",
    })
    expect(kept.map((row) => row.id)).toEqual(["live", "hosted"])
    expect((await readRoutes(home)).map((row) => row.id)).toEqual(["live", "hosted"])
  }))

test("host config survives a round trip and malformed facts read as absent", () =>
  withHome(async (home) => {
    expect(await readHostConfig(home)).toBeUndefined()
    await writeHostConfig({ domain: "apps.test", proxyPort: 32080 }, home)
    expect(await readHostConfig(home)).toEqual({ domain: "apps.test", proxyPort: 32080 })

    const { writeFileSync } = await import("node:fs")
    writeFileSync(join(home, "host.json"), JSON.stringify({ domain: "x", proxyPort: 0 }))
    expect(await readHostConfig(home)).toBeUndefined()
  }))

test("a malformed route file reads as an empty table, never a crash", () =>
  withHome(async (home) => {
    const { writeFileSync, mkdirSync } = await import("node:fs")
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "routes.json"), "{oops")
    expect(await readRoutes(home)).toEqual([])
  }))

test("a provider URL keeps its own host and port 443", () =>
  withHome(async () => {
    const route = recordOf({
      id: "hosted",
      backend: "archil",
      preview: { kind: "providerUrl", url: "https://8080-x.aws-us-east-1.archil.app" },
    })
    expect(route).toEqual({
      id: "hosted",
      backend: "archil",
      host: "8080-x.aws-us-east-1.archil.app",
      port: 443,
      url: "https://8080-x.aws-us-east-1.archil.app",
      updatedAt: expect.any(String),
    })
  }))

test("concurrent upserts keep every row", () =>
  withHome(async (home) => {
    const row = (id: string, port: number) =>
      recordOf({ id, backend: "local", preview: { kind: "hostPort", host: "bench.test", port } })!
    await Promise.all([
      upsertRoute(row("alpha", 31_001), home, { probe: answers }),
      upsertRoute(row("beta", 31_002), home, { probe: answers }),
      upsertRoute(row("gamma", 31_003), home, { probe: answers }),
    ])
    const ids = (await readRoutes(home))
      .map((route) => route.id)
      .sort((left, right) => left.localeCompare(right))
    expect(ids).toEqual(["alpha", "beta", "gamma"])
  }))
