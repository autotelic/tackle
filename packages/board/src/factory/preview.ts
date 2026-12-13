/**
 * The preview surface for a workstream's UI service.
 *
 * ENVIRONMENT 3/4. `factory up` starts the workstream's services on its reserved ports
 * (`services.ts`); this module turns the `ui` service into a URL a human can open from another
 * machine on the tailnet, and records the proxy route that answers it.
 *
 * Three decisions are worth recording:
 *
 * - The URL is absolute and uses the bench's domain when the record carries placement, else the
 *   tailnet's own MagicDNS name. A preview is for a reader on another device; a loopback URL is
 *   a preview of nothing they can reach. When `stack host up` recorded a proxy, the URL names its
 *   public port; the route still points at the bench's own port.
 * - Placement is an environment. A bench-bound workstream already carries the host port a reader
 *   dials, so it needs no host-services `EnvironmentRecord`; that record remains the source for
 *   the older non-bench stack.
 * - There is no token here. A dev token minted by this module would be a second credential
 *   authority beside the stack's capability resolver; the app's own auth and the route are the
 *   facts the preview owns. The CLI still accepts `--token-command` so old commands parse, but
 *   the option is ignored.
 * - The TTL is recorded, not slept on. `createPreview` writes an expiry, a sweeper stops idle
 *   stacks, and `pin` removes the expiry for a preview a human is still using.
 * - The route is re-probed, not trusted. `upsertRoute` writes a row only while the UI port
 *   answers, so a record that says `healthy` but whose process died cannot leave a live route.
 *
 * Refusals are the point. A missing workstream record, no `ui` service, no port, no healthy
 * probe, or no host each produce a `PreviewRefused` with the missing fact named — never a URL
 * that does not resolve.
 */

import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { discoverTailnet } from "../tailnet.ts"
import { hostPortOf } from "./ports.ts"
import { readHostConfig, removeRoute, upsertRoute, type RouteRecord } from "../provider/routes.ts"
import {
  downHostServices,
  environmentDir,
  readEnvironment,
  type EnvironmentRecord,
} from "./services.ts"
import { readWorkstream } from "./store.ts"

/** A refused preview, naming the fact that was missing. */
export class PreviewRefused extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(reason)
    this.reason = reason
    this.name = "PreviewRefused"
  }
}

export interface Preview {
  readonly version: 1
  readonly workstream: string
  /** Absolute URL for the bench's domain and host port. */
  readonly url: string
  /** The domain (or tailnet name) the URL is bound to. */
  readonly host: string
  /** The bench's host port, or the legacy `ui` port when no placement is recorded. */
  readonly port: number
  readonly createdAt: string
  /** Last time a reader touched the preview; refreshed by `touchPreview`. */
  readonly lastActivityAt: string
  readonly idleTtlSeconds: number
  /** A pinned preview never expires; only an explicit `unpin` restores the TTL. */
  readonly pinned: boolean
  /** `null` when pinned. */
  readonly expiresAt: string | null
}

/** Default idle TTL: a preview nobody opens for fifteen minutes stops its stack. */
export const DEFAULT_IDLE_TTL_SECONDS = 15 * 60

export interface PreviewOptions {
  readonly id: string
  readonly home?: string | undefined
  readonly idleTtlSeconds?: number | undefined
  readonly pin?: boolean | undefined
  /** Injected in tests: the host to bind to when the record carries no bench domain. */
  readonly host?: string | undefined
  /**
   * The machine proxy's public port. Defaults to the port `stack host up` recorded; when neither
   * exists the URL names the bench port directly.
   */
  readonly proxyPort?: number | undefined
  readonly now?: string | undefined
  /** Injected in tests: whether the route answers; the default probes the UI port. */
  readonly probe?: ((record: RouteRecord) => Promise<boolean>) | undefined
}

export const previewFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(environmentDir(input.home), input.id + ".preview.json")

const isPreview = (value: unknown): value is Preview => {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record["version"] === 1 &&
    typeof record["workstream"] === "string" &&
    typeof record["url"] === "string" &&
    typeof record["host"] === "string" &&
    typeof record["port"] === "number" &&
    typeof record["createdAt"] === "string" &&
    typeof record["lastActivityAt"] === "string" &&
    typeof record["idleTtlSeconds"] === "number" &&
    typeof record["pinned"] === "boolean" &&
    (record["expiresAt"] === null || typeof record["expiresAt"] === "string")
  )
}

/** Read one preview; a malformed record degrades to absent, never to a false URL. */
export const readPreview = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<Preview | undefined> => {
  const text = await readFile(previewFile(input), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const decoded = JSON.parse(text) as unknown
    return isPreview(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** Every decodable preview, in workstream id order. */
export const listPreviews = async (input?: {
  readonly home?: string | undefined
}): Promise<ReadonlyArray<Preview>> => {
  const names = await readdir(environmentDir(input?.home)).catch(() => [] as Array<string>)
  const previews: Array<Preview> = []
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    if (!name.endsWith(".preview.json")) continue
    const preview = await readPreview({
      id: name.slice(0, -".preview.json".length),
      home: input?.home,
    })
    if (preview !== undefined) previews.push(preview)
  }
  return previews
}

const writePreview = async (input: {
  readonly preview: Preview
  readonly home?: string | undefined
}): Promise<Preview> => {
  await mkdir(environmentDir(input.home), { recursive: true })
  await writeFile(
    previewFile({ id: input.preview.workstream, home: input.home }),
    `${JSON.stringify(input.preview, null, 2)}\n`,
  )
  return input.preview
}

/** The `ui` service of a live environment record, or a refusal naming what is missing. */
const uiServiceOf = (record: EnvironmentRecord | undefined, id: string) => {
  if (record === undefined || record.state !== "up")
    throw new PreviewRefused(`no running environment for ${id}; run factory up --id ${id}`)
  const service = record.services.find((candidate) => candidate.field === "ui")
  if (service === undefined)
    throw new PreviewRefused(
      `workstream ${id} declares no ui service; run factory up --id ${id} --service ui=<command>`,
    )
  if (service.health.state !== "healthy")
    throw new PreviewRefused(`ui service for ${id} is ${service.health.state}`)
  if (!Number.isInteger(service.port) || service.port < 1 || service.port > 65535)
    throw new PreviewRefused(`ui service for ${id} has no port`)
  return service
}

const expiryOf = (input: {
  readonly lastActivityAt: string
  readonly idleTtlSeconds: number
}): string => new Date(Date.parse(input.lastActivityAt) + input.idleTtlSeconds * 1000).toISOString()

const routeUrl = (host: string, port: number): string => `https://${host}:${String(port)}`

/**
 * Create (or refresh) the workstream's preview and its one live route.
 *
 * A refresh rewrites the same route row; the route is the proxy's reality, so a second call
 * after a bench moved ports leaves exactly one row at the new port. A refresh whose UI port no
 * longer answers removes the row and the record instead of advertising a dead URL.
 */
export const createPreview = async (options: PreviewOptions): Promise<Preview> => {
  const workstream = await readWorkstream({ id: options.id, home: options.home })
  if (workstream === undefined) throw new PreviewRefused(`no workstream record for ${options.id}`)

  // A bench is its own environment: placement already carries the port a reader dials, so a
  // host-services `EnvironmentRecord` (a different, older stack) must not be required for it.
  const benchPort = workstream.bench?.hostPort
  let port: number
  if (
    benchPort !== undefined &&
    Number.isInteger(benchPort) &&
    benchPort >= 1 &&
    benchPort <= 65_535
  ) {
    port = benchPort
  } else {
    const environment = await readEnvironment({ id: options.id, home: options.home })
    const service = uiServiceOf(environment, options.id)
    port = hostPortOf(workstream) ?? service.port
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new PreviewRefused(`workstream ${options.id} has no usable host port`)

  const host =
    workstream.bench?.domain ??
    options.host ??
    (await discoverTailnet()).self?.dnsName?.replace(/\.$/u, "")
  if (host === undefined || host === "")
    throw new PreviewRefused("no tailnet address for this machine; is tailscale up?")

  const proxyPort = options.proxyPort ?? (await readHostConfig(options.home))?.proxyPort
  if (
    proxyPort !== undefined &&
    (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65_535)
  )
    throw new PreviewRefused(`proxy port must be a valid port, got ${String(proxyPort)}`)

  const now = options.now ?? new Date().toISOString()
  const idleTtlSeconds = options.idleTtlSeconds ?? DEFAULT_IDLE_TTL_SECONDS
  if (!Number.isFinite(idleTtlSeconds) || idleTtlSeconds <= 0)
    throw new PreviewRefused(`idle TTL must be a positive number of seconds, got ${idleTtlSeconds}`)

  const pinned = options.pin ?? false
  // The route is the upstream (bench host and port); the URL is what a reader opens. A configured
  // machine proxy is the public door, so the URL names its port while the row keeps the bench's.
  const url = routeUrl(host, proxyPort ?? port)
  const written = await upsertRoute(
    {
      id: options.id,
      host,
      port,
      url: routeUrl(host, port),
      backend: workstream.bench?.backend ?? "local",
      updatedAt: now,
    },
    options.home,
    options.probe === undefined ? {} : { probe: options.probe },
  )
  // A route is written only when its port answers. A preview that would advertise a dead URL is
  // refused, and the old record goes with the row so `list` cannot show it either.
  if (!written) {
    await removePreview({ id: options.id, home: options.home })
    throw new PreviewRefused(`ui service for ${options.id} does not answer on port ${String(port)}`)
  }
  return writePreview({
    home: options.home,
    preview: {
      version: 1,
      workstream: options.id,
      url,
      host,
      port,
      createdAt: now,
      lastActivityAt: now,
      idleTtlSeconds,
      pinned,
      expiresAt: pinned ? null : expiryOf({ lastActivityAt: now, idleTtlSeconds }),
    },
  })
}

/** Record that a reader opened the preview, which restarts the idle clock. */
export const touchPreview = async (input: {
  readonly id: string
  readonly home?: string | undefined
  readonly now?: string | undefined
}): Promise<Preview> => {
  const preview = await readPreview(input)
  if (preview === undefined) throw new PreviewRefused(`no preview for ${input.id}`)
  const lastActivityAt = input.now ?? new Date().toISOString()
  return writePreview({
    home: input.home,
    preview: {
      ...preview,
      lastActivityAt,
      expiresAt: preview.pinned
        ? null
        : expiryOf({ lastActivityAt, idleTtlSeconds: preview.idleTtlSeconds }),
    },
  })
}

/** Pin or unpin a preview. Pinning clears the expiry; unpinning restarts it from now. */
export const setPreviewPinned = async (input: {
  readonly id: string
  readonly pinned: boolean
  readonly home?: string | undefined
  readonly now?: string | undefined
}): Promise<Preview> => {
  const preview = await readPreview(input)
  if (preview === undefined) throw new PreviewRefused(`no preview for ${input.id}`)
  const now = input.now ?? new Date().toISOString()
  return writePreview({
    home: input.home,
    preview: {
      ...preview,
      pinned: input.pinned,
      lastActivityAt: now,
      expiresAt: input.pinned
        ? null
        : expiryOf({ lastActivityAt: now, idleTtlSeconds: preview.idleTtlSeconds }),
    },
  })
}

/**
 * Whether an idle preview should stop its stack.
 *
 * Pinned previews never stop. An expired preview stops even if nobody looked at
 * its clock: `expiresAt` is derived from the last activity, so a reader that only
 * ever hit the stored record still ages out.
 */
export const isIdleExpired = (input: {
  readonly preview: Preview
  readonly now: string
}): boolean => {
  if (input.preview.pinned) return false
  const expiry = input.preview.expiresAt
  if (expiry === null) return false
  const at = Date.parse(expiry)
  const now = Date.parse(input.now)
  if (Number.isNaN(at) || Number.isNaN(now)) return false
  return now >= at
}

/**
 * Stop every unpinned preview whose idle TTL has passed.
 *
 * The idleness is observed from the record, and stopping goes through
 * `downHostServices`, so the environment record moves to `down` in the same
 * breath. Its route is removed with it: the proxy must not keep forwarding to a
 * stack that no longer answers.
 */
export const sweepIdlePreviews = async (input?: {
  readonly home?: string | undefined
  readonly now?: string | undefined
  readonly down?: (options: {
    readonly id: string
    readonly home?: string | undefined
  }) => Promise<unknown>
}): Promise<ReadonlyArray<string>> => {
  const now = input?.now ?? new Date().toISOString()
  const down = input?.down ?? downHostServices
  const stopped: Array<string> = []
  for (const preview of await listPreviews({ home: input?.home })) {
    if (!isIdleExpired({ preview, now })) continue
    await down({ id: preview.workstream, home: input?.home })
    await removeRoute(preview.workstream, input?.home)
    stopped.push(preview.workstream)
  }
  return stopped
}

/** Remove a preview's route when its workstream is torn down explicitly. */
export const removePreviewRoute = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<void> => {
  await removeRoute(input.id, input.home)
}

/** Remove both the route and the preview row, for a workstream that is going away. */
export const removePreview = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<void> => {
  await removePreviewRoute(input)
  await unlink(previewFile(input)).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return
    throw cause
  })
}
