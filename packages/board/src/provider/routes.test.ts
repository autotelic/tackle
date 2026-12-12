import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { readRoutes, recordOf, removeRoute, routesFor, upsertRoute } from "./routes.ts"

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
    await upsertRoute(route, home)
    await upsertRoute({ ...route, updatedAt: "2026-12-10T01:00:00.000Z" }, home)
    const rows = await readRoutes(home)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.updatedAt).toBe("2026-12-10T01:00:00.000Z")
    expect(await routesFor(home)).toEqual([
      { host: "app.test", port: 32100, url: "https://app.test:32100" },
    ])
  }))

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
    await upsertRoute(a, home)
    await upsertRoute(b, home)
    await removeRoute("a", home)
    expect((await readRoutes(home)).map((row) => row.id)).toEqual(["b"])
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
      upsertRoute(row("alpha", 31_001), home),
      upsertRoute(row("beta", 31_002), home),
      upsertRoute(row("gamma", 31_003), home),
    ])
    const ids = (await readRoutes(home)).map((route) => route.id).sort()
    expect(ids).toEqual(["alpha", "beta", "gamma"])
  }))
