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
  setPreviewPinned,
  sweepIdlePreviews,
  touchPreview,
} from "../src/factory/preview.ts"
import {
  environmentDir,
  environmentFile,
  type EnvironmentRecord,
  type ServiceStatus,
} from "../src/factory/services.ts"
import { recordOf, reservePortBlock, writeWorkstream } from "../src/factory/store.ts"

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
      at: "2026-11-22T00:00:00.000Z",
      checkpoint: { sha: "abc", ref: "refs/bench/" + id, at: "…", pushed: false },
    },
  })

const uiService = (port: number, overrides: Partial<ServiceStatus> = {}): ServiceStatus => ({
  name: "ui",
  field: "ui",
  command: "node server.js",
  port,
  pid: 4242,
  health: { state: "healthy", checkedAt: "2026-11-22T00:00:00.000Z" },
  ...overrides,
})

/** A workstream whose `up` record exists, without spawning anything. */
const makeWorkstream = async (input: {
  readonly home: string
  readonly id: string
  readonly services?: ReadonlyArray<ServiceStatus>
}): Promise<EnvironmentRecord> => {
  const path = join(input.home, "trees", input.id)
  await mkdir(path, { recursive: true })
  const record = await reservePortBlock({ record: recordFor(input.id, path), home: input.home })
  await writeWorkstream({ record, home: input.home })
  const environment: EnvironmentRecord = {
    version: 1,
    workstream: input.id,
    state: "up",
    database: "factory_" + input.id,
    schema: "ws_" + input.id,
    ports: record.ports!,
    services: input.services ?? [uiService(record.ports!.ui)],
    startedAt: "2026-11-22T00:00:00.000Z",
  }
  await mkdir(environmentDir(input.home), { recursive: true })
  await writeFile(environmentFile({ id: input.id, home: input.home }), JSON.stringify(environment))
  return environment
}

const mint = async (): Promise<string> => "tok-1"

test("a preview is an absolute tailnet URL carrying a fresh dev token from the app's generator", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const environment = await makeWorkstream({ home, id: "one" })
    const preview = await createPreview({
      id: "one",
      home,
      host: "macbook-pro.tailbd1623.ts.net",
      mint,
      now: "2026-11-22T12:00:00.000Z",
    })
    expect(preview.url).toBe(
      `http://macbook-pro.tailbd1623.ts.net:${environment.ports.ui}/?token=tok-1`,
    )
    expect(preview.port).toBe(environment.ports.ui)
    expect(preview.pinned).toBe(false)
    expect(preview.expiresAt).toBe("2026-11-22T12:15:00.000Z")
    expect(await readPreview({ id: "one", home })).toEqual(preview)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("the generator is the app's own, run in the worktree with the ui port, and every call mints anew", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const environment = await makeWorkstream({ home, id: "one" })
    const seen: Array<{ command: string; path: string; port: number }> = []
    let n = 0
    const spy = async (input: {
      readonly id: string
      readonly command: string
      readonly path: string
      readonly port: number
    }): Promise<string> => {
      seen.push({ command: input.command, path: input.path, port: input.port })
      n += 1
      return "tok-" + String(n)
    }
    await createPreview({
      id: "one",
      home,
      host: "host.ts.net",
      mint: spy,
      tokenCommand: "app token",
    })
    // A refresh without the flag must reuse the generator persisted by the first create.
    const second = await createPreview({
      id: "one",
      home,
      host: "host.ts.net",
      mint: spy,
    })
    expect(seen).toEqual([
      { command: "app token", path: join(home, "trees", "one"), port: environment.ports.ui },
      { command: "app token", path: join(home, "trees", "one"), port: environment.ports.ui },
    ])
    expect(second.token).toBe("tok-2")
    expect(second.url).toContain("token=tok-2")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a preview refuses a workstream with no record, no ui service, no port or no tailnet", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    await expect(
      createPreview({ id: "absent", home, host: "host.ts.net", mint }),
    ).rejects.toBeInstanceOf(PreviewRefused)

    await makeWorkstream({
      home,
      id: "rest-only",
      services: [uiService(1, { field: "rest", name: "rest" })],
    })
    await expect(
      createPreview({ id: "rest-only", home, host: "host.ts.net", mint }),
    ).rejects.toThrow(/declares no ui service/u)

    await makeWorkstream({ home, id: "no-port", services: [uiService(0)] })
    await expect(createPreview({ id: "no-port", home, host: "host.ts.net", mint })).rejects.toThrow(
      /has no port/u,
    )

    await makeWorkstream({ home, id: "down" })
    const down = JSON.parse(await readFile(environmentFile({ id: "down", home }), "utf8"))
    await writeFile(
      environmentFile({ id: "down", home }),
      JSON.stringify({ ...down, state: "down" }),
    )
    await expect(createPreview({ id: "down", home, host: "host.ts.net", mint })).rejects.toThrow(
      /no running environment/u,
    )

    await makeWorkstream({ home, id: "no-tailnet" })
    await expect(createPreview({ id: "no-tailnet", home, host: "", mint })).rejects.toThrow(
      /no tailnet address/u,
    )

    // An empty token is a refusal too: the generated URL would be a login wall.
    await expect(
      createPreview({ id: "no-tailnet", home, host: "host.ts.net", mint: async () => "" }),
    ).rejects.toThrow(/printed no token/u)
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
      mint,
      idleTtlSeconds: 60,
      now: "2026-11-22T12:00:00.000Z",
    })
    expect(isIdleExpired({ preview: created, now: "2026-11-22T12:00:59.000Z" })).toBe(false)
    expect(isIdleExpired({ preview: created, now: "2026-11-22T12:01:00.000Z" })).toBe(true)

    const touched = await touchPreview({ id: "one", home, now: "2026-11-22T12:00:50.000Z" })
    expect(touched.expiresAt).toBe("2026-11-22T12:01:50.000Z")
    expect(isIdleExpired({ preview: touched, now: "2026-11-22T12:01:00.000Z" })).toBe(false)

    const pinned = await setPreviewPinned({
      id: "one",
      pinned: true,
      home,
      now: "2026-11-22T13:00:00.000Z",
    })
    expect(pinned.expiresAt).toBeNull()
    expect(isIdleExpired({ preview: pinned, now: "2030-01-01T00:00:00.000Z" })).toBe(false)

    const unpinned = await setPreviewPinned({
      id: "one",
      pinned: false,
      home,
      now: "2026-11-22T13:00:00.000Z",
    })
    expect(unpinned.expiresAt).toBe("2026-11-22T13:01:00.000Z")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("the sweeper stops only expired, unpinned previews and leaves the rest up", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-preview-"))
  try {
    const idle = await makeWorkstream({ home, id: "idle" })
    await makeWorkstream({ home, id: "pinned" })
    await createPreview({
      id: "idle",
      home,
      host: "host.ts.net",
      mint,
      idleTtlSeconds: 60,
      now: "2026-11-22T12:00:00.000Z",
    })
    await createPreview({
      id: "pinned",
      home,
      host: "host.ts.net",
      mint,
      idleTtlSeconds: 60,
      pin: true,
      now: "2026-11-22T12:00:00.000Z",
    })
    const stopped: Array<string> = []
    const swept = await sweepIdlePreviews({
      home,
      now: "2026-11-22T12:05:00.000Z",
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
    expect(previewFile({ id: "idle", home })).toContain("idle.preview.json")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
