/**
 * The preview surface for a workstream's UI service.
 *
 * ENVIRONMENT 3/4. `factory up` already starts the workstream's services on its
 * reserved ports (`services.ts`); this module turns the `ui` service into a URL
 * a human can open from another machine on the tailnet, with a fresh dev token
 * and an idle TTL that stops the stack again unless someone pins it.
 *
 * Three decisions are worth recording:
 *
 * - The URL is absolute and uses the tailnet's own MagicDNS name for the local
 *   machine, not `localhost`. A preview is for a reader on another device; a
 *   loopback URL is a preview of nothing they can reach.
 * - The token comes from the application's own generator, run in the
 *   workstream's worktree, because only the app knows what its dev auth accepts.
 *   This module never invents a credential — a made-up token is a preview that
 *   renders a login wall, which is worse than a refusal with a reason.
 * - The TTL is recorded, not slept on. `createPreview` writes an expiry, a
 *   sweeper stops idle stacks, and `pin` removes the expiry for a preview a
 *   human is still using. A detached sleep would die with the process that
 *   started it and leave a port bound with nothing watching it.
 *
 * Refusals are the point. A missing workstream record, no `ui` service, no port,
 * no healthy probe, or no tailnet address each produce a `PreviewRefused` with
 * the missing fact named — never a URL that does not resolve.
 */

import { execFile } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { discoverTailnet } from "../tailnet.ts"
import {
  downHostServices,
  environmentDir,
  readEnvironment,
  type EnvironmentRecord,
} from "./services.ts"
import { factoryHome, readWorkstream } from "./store.ts"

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
  /** Absolute, tailnet-reachable URL including the token. */
  readonly url: string
  /** The MagicDNS name the URL is bound to. */
  readonly host: string
  /** The `ui` port the URL resolves to. */
  readonly port: number
  /** The fresh dev token the URL carries. */
  readonly token: string
  readonly createdAt: string
  /** Last time a reader touched the preview; refreshed by `touchPreview`. */
  readonly lastActivityAt: string
  readonly idleTtlSeconds: number
  /** A pinned preview never expires; only an explicit `unpin` restores the TTL. */
  readonly pinned: boolean
  /** `null` when pinned. */
  readonly expiresAt: string | null
  /** The generator that minted the token, persisted for the next refresh. */
  readonly tokenCommand?: string
}

/** Default idle TTL: a preview nobody opens for fifteen minutes stops its stack. */
export const DEFAULT_IDLE_TTL_SECONDS = 15 * 60

/** The token generator an app exposes, when the workstream record does not name one. */
export const DEFAULT_TOKEN_COMMAND = "pnpm -s dev:token"

export interface PreviewOptions {
  readonly id: string
  readonly home?: string | undefined
  /** The app's own dev-token generator, run in the worktree. */
  readonly tokenCommand?: string | undefined
  readonly idleTtlSeconds?: number | undefined
  readonly pin?: boolean | undefined
  /** Injected in tests: the tailnet name to bind to. */
  readonly host?: string | undefined
  /** Injected in tests: replace the child-process token generator. */
  readonly mint?:
    | ((input: {
        readonly id: string
        readonly command: string
        readonly path: string
        readonly port: number
      }) => Promise<string>)
    | undefined
  readonly now?: string | undefined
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
    typeof record["token"] === "string" &&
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

const mintWith = async (input: {
  readonly id: string
  readonly command: string
  readonly path: string
  readonly port: number
}): Promise<string> => {
  const result = await promisify(execFile)("/bin/sh", ["-c", input.command], {
    cwd: input.path,
    timeout: 30_000,
    maxBuffer: 1_000_000,
    env: {
      ...process.env,
      PORT: String(input.port),
      PORT_UI: String(input.port),
      FACTORY_WORKSTREAM: input.id,
    },
  }).catch((error: unknown) => {
    throw new PreviewRefused(`token generator failed: ${String(error)}`)
  })
  // Some generators print a banner line before the token; the token is the last line.
  const token = result.stdout.trim().split("\n").at(-1)?.trim() ?? ""
  if (token === "") throw new PreviewRefused(`token generator printed no token: ${input.command}`)
  return token
}

const expiryOf = (input: {
  readonly lastActivityAt: string
  readonly idleTtlSeconds: number
}): string => new Date(Date.parse(input.lastActivityAt) + input.idleTtlSeconds * 1000).toISOString()

/**
 * Create (or refresh) the workstream's preview.
 *
 * A refresh always mints a new token: a preview left behind by an earlier pass
 * carries a credential the app has since rotated, and reusing a stale one is how
 * a working URL turns into a 401 nobody can explain.
 */
export const createPreview = async (options: PreviewOptions): Promise<Preview> => {
  const workstream = await readWorkstream({ id: options.id, home: options.home })
  if (workstream === undefined) throw new PreviewRefused(`no workstream record for ${options.id}`)

  const environment = await readEnvironment({ id: options.id, home: options.home })
  const service = uiServiceOf(environment, options.id)

  const host = options.host ?? (await discoverTailnet()).self?.dnsName?.replace(/\.$/u, "")
  if (host === undefined || host === "")
    throw new PreviewRefused("no tailnet address for this machine; is tailscale up?")

  const previous = await readPreview({ id: options.id, home: options.home })
  const command =
    options.tokenCommand ??
    previous?.tokenCommand ??
    process.env["FACTORY_TOKEN_COMMAND"] ??
    DEFAULT_TOKEN_COMMAND
  const mint = options.mint ?? mintWith
  const token = await mint({
    id: options.id,
    command,
    path: workstream.path,
    port: service.port,
  })
  // Guard again at the seam: an injected generator can return an empty string, and
  // `?token=` is a preview of a login wall, not a refusal with a reason.
  if (token.trim() === "") throw new PreviewRefused(`token generator printed no token: ${command}`)

  const now = options.now ?? new Date().toISOString()
  const idleTtlSeconds = options.idleTtlSeconds ?? DEFAULT_IDLE_TTL_SECONDS
  if (!Number.isFinite(idleTtlSeconds) || idleTtlSeconds <= 0)
    throw new PreviewRefused(`idle TTL must be a positive number of seconds, got ${idleTtlSeconds}`)

  const pinned = options.pin ?? false
  const url = `http://${host}:${service.port}/?token=${encodeURIComponent(token)}`
  return writePreview({
    home: options.home,
    preview: {
      version: 1,
      workstream: options.id,
      url,
      host,
      port: service.port,
      token,
      createdAt: now,
      lastActivityAt: now,
      idleTtlSeconds,
      pinned,
      expiresAt: pinned ? null : expiryOf({ lastActivityAt: now, idleTtlSeconds }),
      ...(options.tokenCommand === undefined ? {} : { tokenCommand: command }),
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
 * breath — a sweep never leaves a record claiming `up` after its pids are gone.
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
    stopped.push(preview.workstream)
  }
  return stopped
}
