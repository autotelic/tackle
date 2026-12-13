/* oxlint-disable plumb/prefer-property-tests -- fixed fixtures; the exact refusal and URL are the claim. */
import { expect, test } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createPreview,
  isIdleExpired,
  listPreviews,
  PreviewRefused,
  previewFile,
  readPreview,
  removePreview,
  setPreviewPinned,
  sweepIdlePreviews,
  touchPreview,
} from "../src/factory/preview.ts"
import { readRoutes, writeHostConfig } from "../src/provider/routes.ts"
import {
  environmentDir,
  environmentFile,
  type EnvironmentRecord,
  type ServiceStatus,
} from "../src/factory/services.ts"
import {
  recordOf,
  reservePortBlock,
  writeWorkstream,
  type BenchPlacement,
} from "../src/factory/store.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/** The fixture's stack is data, not a listener; the route probe is the one fact it stubs. */
const answers = async (): Promise<boolean> => true

const recordFor = (id: string, path: string) =>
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

const uiService = (port: number, overrides: Partial<ServiceStatus> = {}): ServiceStatus => ({
  name: "ui",
  field: "ui",
  command: "node server.js",
  port,
  pid: 4242,
  health: { state: "healthy", checkedAt: clock.iso() },
  ...overrides,
})

/** A workstream whose `up` record exists, without spawning anything. */
const makeWorkstream = async (input: {
  readonly home: string
  readonly id: string
  readonly services?: ReadonlyArray<ServiceStatus>
  readonly bench?: BenchPlacement
}): Promise<EnvironmentRecord> => {
  const path = join(input.home, "trees", input.id)
  await mkdir(path, { recursive: true })
  const reserved = await reservePortBlock({ record: recordFor(input.id, path), home: input.home })
  const record = input.bench === undefined ? reserved : { ...reserved, bench: input.bench }
  await writeWorkstream({ record, home: input.home, control: true })
  const environment: EnvironmentRecord = {
    version: 1,
    workstream: input.id,
    state: "up",
    database: "factory_" + input.id,
    schema: "ws_" + input.id,
    ports: record.ports!,
    services: input.services ?? [uiService(record.ports!.ui)],
    startedAt: clock.iso(),
  }
  await mkdir(environmentDir(input.home), { recursive: true })
  await writeFile(environmentFile({ id: input.id, home: input.home }), JSON.stringify(environment))
  return environment
}

/** A workstream with placement and no host-services environment record at all. */
const makeBenchOnly = async (input: {
  readonly home: string
  readonly id: string
  readonly bench: BenchPlacement
}): Promise<void> => {
  const path = join(input.home, "trees", input.id)
  await mkdir(path, { recursive: true })
  const reserved = await reservePortBlock({
    record: recordFor(input.id, path),
    home: input.home,
  })
  await writeWorkstream({
    record: { ...reserved, bench: input.bench },
    home: input.home,
    control: true,
  })
}

test("a bench-bound workstream previews without a host environment record", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await makeBenchOnly({
      home,
      id: "bench-only",
      bench: {
        id: "bench-only",
        backend: "local",
        arch: "arm64",
        hostPort: 32100,
        domain: "apps.test",
      },
    })
    const preview = await createPreview({
      id: "bench-only",
      home,
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(preview.host).toBe("apps.test")
    expect(preview.port).toBe(32100)
    expect(preview.url).toBe("https://apps.test:32100")
    expect(await readRoutes(home)).toEqual([
      {
        id: "bench-only",
        backend: "local",
        host: "apps.test",
        port: 32100,
        url: "https://apps.test:32100",
        updatedAt: clock.iso(43200000),
      },
    ])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a configured proxy gives the preview its public URL without moving the route", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await makeWorkstream({
      home,
      id: "one",
      bench: {
        id: "one",
        backend: "local",
        arch: "arm64",
        hostPort: 32100,
        domain: "apps.test",
      },
    })
    const direct = await createPreview({
      id: "one",
      home,
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(direct.url).toBe("https://apps.test:32100")

    await writeHostConfig({ domain: "apps.test", proxyPort: 32080 }, home)
    const proxied = await createPreview({
      id: "one",
      home,
      probe: answers,
      now: clock.iso(43210000),
    })
    expect(proxied.url).toBe("https://apps.test:32080")
    expect(proxied.port).toBe(32100)
    // The route still probes and forwards to the bench's own port; only the reader's URL changes.
    expect(await readRoutes(home)).toEqual([
      {
        id: "one",
        backend: "local",
        host: "apps.test",
        port: 32100,
        url: "https://apps.test:32100",
        updatedAt: clock.iso(43210000),
      },
    ])

    const overridden = await createPreview({
      id: "one",
      home,
      proxyPort: 32081,
      probe: answers,
      now: clock.iso(43220000),
    })
    expect(overridden.url).toBe("https://apps.test:32081")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a preview uses the bench's domain and host port, and writes one route row", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const environment = await makeWorkstream({
      home,
      id: "one",
      bench: {
        id: "one",
        backend: "local",
        arch: "arm64",
        hostPort: 32100,
        domain: "apps.test",
      },
    })
    const preview = await createPreview({
      id: "one",
      home,
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(preview.host).toBe("apps.test")
    expect(preview.port).toBe(32100)
    expect(preview.port).not.toBe(environment.ports.ui)
    expect(preview.url).toBe("https://apps.test:32100")
    expect(preview.pinned).toBe(false)
    expect(preview.expiresAt).toBe(clock.iso(44100000))
    expect(await readPreview({ id: "one", home })).toEqual(preview)
    expect(await readFile(previewFile({ id: "one", home }), "utf8")).not.toContain("token")

    expect(await readRoutes(home)).toEqual([
      {
        id: "one",
        backend: "local",
        host: "apps.test",
        port: 32100,
        url: "https://apps.test:32100",
        updatedAt: clock.iso(43200000),
      },
    ])

    // A moved bench replaces the row; the proxy never sees two ports for one workstream.
    const moved = { ...preview, port: 32200, url: "https://apps.test:32200" }
    await writeFile(
      previewFile({ id: "one", home }),
      JSON.stringify({ ...moved, workstream: "one" }),
    )
    await writeWorkstream({
      home,
      control: true,
      record: {
        ...(await (async () => {
          const { readWorkstream } = await import("../src/factory/store.ts")
          return (await readWorkstream({ id: "one", home }))!
        })()),
        bench: {
          id: "one",
          backend: "local",
          arch: "arm64",
          hostPort: 32200,
          domain: "apps.test",
        },
      },
    })
    await createPreview({ id: "one", home, probe: answers, now: clock.iso(43210000) })
    expect((await readRoutes(home)).map((row) => row.port)).toEqual([32200])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a preview re-probes its route, and a dead port removes the stale row and record", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await makeWorkstream({ home, id: "one" })
    await createPreview({
      id: "one",
      home,
      host: "host.ts.net",
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(await readRoutes(home)).toHaveLength(1)

    await expect(
      createPreview({
        id: "one",
        home,
        host: "host.ts.net",
        probe: async () => false,
        now: clock.iso(43210000),
      }),
    ).rejects.toThrow(/does not answer/u)
    expect(await readRoutes(home)).toEqual([])
    expect(await readPreview({ id: "one", home })).toBeUndefined()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a record without placement falls back to the legacy ui block, and removePreview removes the route", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const environment = await makeWorkstream({ home, id: "legacy" })
    const preview = await createPreview({
      id: "legacy",
      home,
      host: "host.ts.net",
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(preview.host).toBe("host.ts.net")
    expect(preview.port).toBe(environment.ports.ui)
    expect(preview.url).toBe(`https://host.ts.net:${environment.ports.ui}`)
    expect(await readRoutes(home)).toHaveLength(1)

    await removePreview({ id: "legacy", home })
    expect(await readRoutes(home)).toEqual([])
    expect(await readPreview({ id: "legacy", home })).toBeUndefined()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a preview refuses a workstream with no record, no ui service, no port or no host", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await expect(createPreview({ id: "absent", home, host: "host.ts.net" })).rejects.toBeInstanceOf(
      PreviewRefused,
    )

    await makeWorkstream({
      home,
      id: "rest-only",
      services: [uiService(1, { field: "rest", name: "rest" })],
    })
    await expect(createPreview({ id: "rest-only", home, host: "host.ts.net" })).rejects.toThrow(
      /declares no ui service/u,
    )

    await makeWorkstream({ home, id: "no-port", services: [uiService(0)] })
    await expect(createPreview({ id: "no-port", home, host: "host.ts.net" })).rejects.toThrow(
      /has no port/u,
    )

    await makeWorkstream({ home, id: "down" })
    const down = JSON.parse(await readFile(environmentFile({ id: "down", home }), "utf8"))
    await writeFile(
      environmentFile({ id: "down", home }),
      JSON.stringify({ ...down, state: "down" }),
    )
    await expect(createPreview({ id: "down", home, host: "host.ts.net" })).rejects.toThrow(
      /no running environment/u,
    )

    await makeWorkstream({ home, id: "no-host" })
    await expect(createPreview({ id: "no-host", home, host: "" })).rejects.toThrow(
      /no tailnet address/u,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("an idle preview expires unless it is pinned, and touching restarts the clock", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await makeWorkstream({ home, id: "one" })
    const created = await createPreview({
      id: "one",
      home,
      host: "host.ts.net",
      idleTtlSeconds: 60,
      probe: answers,
      now: clock.iso(43200000),
    })
    expect(isIdleExpired({ preview: created, now: clock.iso(43259000) })).toBe(false)
    expect(isIdleExpired({ preview: created, now: clock.iso(43260000) })).toBe(true)

    const touched = await touchPreview({ id: "one", home, now: clock.iso(43250000) })
    expect(touched.expiresAt).toBe(clock.iso(43310000))
    expect(isIdleExpired({ preview: touched, now: clock.iso(43260000) })).toBe(false)

    const pinned = await setPreviewPinned({
      id: "one",
      pinned: true,
      home,
      now: clock.iso(46800000),
    })
    expect(pinned.expiresAt).toBeNull()
    expect(isIdleExpired({ preview: pinned, now: "2030-01-01T00:00:00.000Z" })).toBe(false)

    const unpinned = await setPreviewPinned({
      id: "one",
      pinned: false,
      home,
      now: clock.iso(46800000),
    })
    expect(unpinned.expiresAt).toBe(clock.iso(46860000))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("the sweeper stops only expired, unpinned previews and removes exactly their routes", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const idle = await makeWorkstream({ home, id: "idle" })
    await makeWorkstream({ home, id: "pinned" })
    await createPreview({
      id: "idle",
      home,
      host: "host.ts.net",
      idleTtlSeconds: 60,
      probe: answers,
      now: clock.iso(43200000),
    })
    await createPreview({
      id: "pinned",
      home,
      host: "host.ts.net",
      idleTtlSeconds: 60,
      pin: true,
      probe: answers,
      now: clock.iso(43200000),
    })
    const stopped: Array<string> = []
    const swept = await sweepIdlePreviews({
      home,
      now: clock.iso(43500000),
      down: async (options) => {
        stopped.push(options.id)
      },
    })
    expect(swept).toEqual(["idle"])
    expect(stopped).toEqual(["idle"])
    expect(idle.services[0]?.port).toBeGreaterThan(0)
    expect((await listPreviews({ home })).map((preview) => preview.workstream)).toEqual([
      "idle",
      "pinned",
    ])
    expect((await readRoutes(home)).map((row) => row.id)).toEqual(["pinned"])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
