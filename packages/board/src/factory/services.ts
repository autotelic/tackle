/**
 * Host services for a workstream.
 *
 * A workstream owns a reserved block of ports (the ledger in `ports.ts`) and a
 * database/schema named after it. This module starts the declarations a
 * workstream asked for on exactly those ports, records the pids, and stops them.
 * It never invents a port and never adopts another workstream's: the block is
 * read from the record, and the environment files are the collision check.
 *
 * The record is a file under the factory home, not a runtime handle, so `up` and
 * `down` are separate processes and a crashed pass leaves something to reap.
 */

import { spawn } from "node:child_process"
import { openSync, closeSync } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { blockPorts, type PortBlock, type PortField } from "./ports.ts"
import { factoryHome, readWorkstream, reservePortBlock } from "./store.ts"

export type ServiceField = PortField

/** A command bound to one of the workstream's reserved port fields. */
export interface ServiceDeclaration {
  readonly field: ServiceField
  readonly command: string
}

export interface ServiceHealth {
  readonly state: "pending" | "healthy" | "unhealthy"
  readonly checkedAt: string
  readonly detail?: string
}

export interface ServiceStatus {
  readonly name: string
  readonly field: ServiceField
  readonly command: string
  readonly port: number
  readonly pid: number | null
  readonly health: ServiceHealth
}

export interface EnvironmentRecord {
  readonly version: 1
  readonly workstream: string
  readonly state: "up" | "down"
  readonly database: string
  readonly schema: string
  readonly ports: PortBlock
  readonly services: ReadonlyArray<ServiceStatus>
  readonly startedAt: string
  readonly stoppedAt?: string
}

export interface UpHostServicesOptions {
  readonly id: string
  readonly services: ReadonlyArray<ServiceDeclaration>
  readonly home?: string | undefined
  /** Path the health check fetches; defaults to `/`. */
  readonly healthPath?: string | undefined
  readonly probeMs?: number | undefined
  readonly probeIntervalMs?: number | undefined
}

export interface DownHostServicesOptions {
  readonly id: string
  readonly home?: string | undefined
}

const FIELDS: ReadonlyArray<ServiceField> = ["ui", "rest", "db", "proxy"]

const slug = (id: string): string => id.replace(/[^a-zA-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "")

/** The per-workstream database name. Namespaced so two workstreams cannot meet. */
export const databaseNameOf = (id: string): string => `factory_${slug(id)}`

/** The per-workstream schema name, for a host that shares one database. */
export const schemaNameOf = (id: string): string => `ws_${slug(id)}`

/** Where environment records and service logs live. */
export const environmentDir = (home: string = factoryHome()): string => join(home, "environments")

export const environmentFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(environmentDir(input.home), input.id + ".json")

const logFile = (input: { readonly id: string; readonly home?: string | undefined }): string =>
  join(environmentDir(input.home), input.id + ".log")

/**
 * Parse `<field>=<command>`.
 *
 * Only the four reserved fields are accepted: a declaration names a port field,
 * never a number, so `up` cannot be told to bind a port the workstream does not
 * own.
 */
export const parseServiceSpec = (spec: string): ServiceDeclaration => {
  const at = spec.indexOf("=")
  if (at < 0) throw new Error(`service spec must be <field>=<command>, got ${spec}`)
  const field = spec.slice(0, at).trim()
  const command = spec.slice(at + 1).trim()
  if (!FIELDS.includes(field as ServiceField))
    throw new Error(`service field must be one of ui, rest, db, proxy; got ${field}`)
  if (command.length === 0) throw new Error(`service ${field} has no command`)
  return { field: field as ServiceField, command }
}

export class ServiceCollision extends Error {
  readonly port: number

  constructor(port: number) {
    super(`port ${port} is already in use by another workstream`)
    this.port = port
    this.name = "ServiceCollision"
  }
}

export const environmentLine = (record: EnvironmentRecord): string =>
  [
    record.workstream,
    record.state,
    record.services.map((service) => `${service.name}:${service.port}`).join(" "),
    `database=${record.database}`,
    `schema=${record.schema}`,
  ]
    .filter((part) => part.length > 0)
    .join("  ")

const isRecord = (value: unknown): value is EnvironmentRecord => {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record["version"] === 1 &&
    typeof record["workstream"] === "string" &&
    (record["state"] === "up" || record["state"] === "down") &&
    typeof record["database"] === "string" &&
    typeof record["schema"] === "string" &&
    typeof record["ports"] === "object" &&
    record["ports"] !== null &&
    Array.isArray(record["services"])
  )
}

/** Read one environment record; malformed degrades to absent, never to a false claim. */
export const readEnvironment = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<EnvironmentRecord | undefined> => {
  const text = await readFile(environmentFile(input), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const decoded = JSON.parse(text) as unknown
    return isRecord(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** Every decodable environment record, in id order. */
export const listEnvironments = async (input?: {
  readonly home?: string | undefined
}): Promise<ReadonlyArray<EnvironmentRecord>> => {
  const dir = environmentDir(input?.home)
  const names = await readdir(dir).catch(() => [] as Array<string>)
  const records: Array<EnvironmentRecord> = []
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    if (!name.endsWith(".json")) continue
    const record = await readEnvironment({ id: name.slice(0, -5), home: input?.home })
    if (record !== undefined) records.push(record)
  }
  return records
}

const writeEnvironment = async (input: {
  readonly record: EnvironmentRecord
  readonly home?: string | undefined
}): Promise<void> => {
  await mkdir(environmentDir(input.home), { recursive: true })
  await writeFile(
    environmentFile({ id: input.record.workstream, home: input.home }),
    `${JSON.stringify(input.record, null, 2)}\n`,
  )
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const signal = (pid: number, name: NodeJS.Signals): void => {
  // Services are spawned detached, so the negative pid reaches the whole group,
  // including a shell's children. Falling back to the pid covers a host that
  // refused the group.
  try {
    process.kill(-pid, name)
  } catch {
    try {
      process.kill(pid, name)
    } catch {
      // already gone
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const probe = async (url: string): Promise<{ ok: boolean; detail?: string }> => {
  try {
    const response = await fetch(url)
    return response.ok ? { ok: true } : { ok: false, detail: `HTTP ${response.status}` }
  } catch (error) {
    return { ok: false, detail: String(error) }
  }
}

/**
 * Push every port any live environment claims into one set, so a start can
 * refuse before spawning anything. A workstream's own record is excluded; a
 * stale `down` record is not a claim.
 */
const claimedPorts = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<Map<number, string>> => {
  const claims = new Map<number, string>()
  for (const record of await listEnvironments({ home: input.home })) {
    if (record.workstream === input.id) continue
    if (record.state !== "up") continue
    for (const port of blockPorts(record.ports)) claims.set(port, record.workstream)
    for (const service of record.services) claims.set(service.port, record.workstream)
  }
  return claims
}

/**
 * Start a workstream's declarations on its reserved ports.
 *
 * The workstream record is the source of truth for the ports and the names. The
 * environment record is written only after every service answers, so a record
 * marked `up` is a stack that was actually reachable once.
 */
export const upHostServices = async (
  options: UpHostServicesOptions,
): Promise<EnvironmentRecord> => {
  let workstream = await readWorkstream({ id: options.id, home: options.home })
  if (workstream === undefined) throw new Error(`no workstream record for ${options.id}`)
  // Old records predate the port ledger. Allocate once here, rather than making every chief
  // discover the module export and edit the record by hand.
  if (workstream.ports === undefined)
    workstream = await reservePortBlock({ record: workstream, home: options.home })

  const existing = await readEnvironment({ id: options.id, home: options.home })
  if (existing?.state === "up")
    throw new ServiceCollision(existing.services[0]?.port ?? existing.ports.ui)

  const ports = workstream.ports
  if (ports === undefined)
    throw new Error(`workstream ${options.id} has no reserved port block after reservation`)
  const claims = await claimedPorts({ id: options.id, home: options.home })
  for (const declaration of options.services) {
    const port = ports[declaration.field]
    const owner = claims.get(port)
    if (owner !== undefined) throw new ServiceCollision(port)
  }

  await mkdir(environmentDir(options.home), { recursive: true })
  const log = logFile({ id: options.id, home: options.home })
  const startedAt = new Date().toISOString()
  const started: Array<ServiceStatus> = []
  const exits = new Map<number, number | null>()

  const stopStarted = async (): Promise<void> => {
    for (const service of started) if (service.pid !== null) signal(service.pid, "SIGTERM")
  }

  try {
    for (const declaration of options.services) {
      const port = ports[declaration.field]
      const fd = openSync(log, "a")
      const child = spawn(declaration.command, {
        shell: true,
        cwd: workstream.path,
        detached: true,
        stdio: ["ignore", fd, fd],
        env: {
          ...process.env,
          PORT: String(port),
          CONSTRAINT_PORT: String(port),
          [`PORT_${declaration.field.toUpperCase()}`]: String(port),
          FACTORY_WORKSTREAM: options.id,
          FACTORY_DATABASE: databaseNameOf(options.id),
          FACTORY_SCHEMA: schemaNameOf(options.id),
        },
      })
      closeSync(fd)
      if (child.pid === undefined)
        throw new Error(`service ${declaration.field} did not start (spawn returned no pid)`)
      const childPid = child.pid
      exits.set(childPid, null)
      child.on("exit", (code) => exits.set(childPid, code ?? -1))
      started.push({
        name: declaration.field,
        field: declaration.field,
        command: declaration.command,
        port,
        pid: child.pid,
        health: { state: "pending", checkedAt: startedAt },
      })
    }

    const path = options.healthPath ?? "/"
    const deadline = Date.now() + (options.probeMs ?? 30_000)
    const interval = options.probeIntervalMs ?? 100
    for (const service of started) {
      const url = `http://127.0.0.1:${service.port}${path}`
      let result = await probe(url)
      while (!result.ok && Date.now() < deadline) {
        await sleep(interval)
        result = await probe(url)
      }
      const health: ServiceHealth = result.ok
        ? { state: "healthy", checkedAt: new Date().toISOString() }
        : {
            state: "unhealthy",
            checkedAt: new Date().toISOString(),
            ...(result.detail === undefined ? {} : { detail: result.detail }),
          }
      const index = started.indexOf(service)
      started[index] = { ...service, health }
      if (!result.ok) {
        const text = await readFile(log, "utf8").catch(() => "")
        const last = text.trim().split("\n").at(-1) ?? ""
        const exited = exits.get(service.pid ?? -1) ?? null
        throw new Error(
          exited !== null
            ? `service ${service.name} exited (${String(exited)}); log ${log}; last: ${last}`
            : `service ${service.name} did not become healthy at ${url}; log ${log}; last: ${last}`,
        )
      }
    }
  } catch (error) {
    await stopStarted()
    throw error
  }

  const record: EnvironmentRecord = {
    version: 1,
    workstream: options.id,
    state: "up",
    database: databaseNameOf(options.id),
    schema: schemaNameOf(options.id),
    ports,
    services: started,
    startedAt,
  }
  await writeEnvironment({ record, home: options.home })
  return record
}

/**
 * Stop a workstream's services and mark the record down.
 *
 * The ports stay reserved on the workstream record: stopping a stack is not
 * giving the block back, because another workstream must never shift into it.
 */
export const downHostServices = async (
  options: DownHostServicesOptions,
): Promise<EnvironmentRecord | undefined> => {
  const record = await readEnvironment({ id: options.id, home: options.home })
  if (record === undefined) return undefined

  const pids = record.services.flatMap((service) => (service.pid === null ? [] : [service.pid]))
  for (const pid of pids) signal(pid, "SIGTERM")
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && pids.some(alive)) await sleep(50)
  for (const pid of pids) if (alive(pid)) signal(pid, "SIGKILL")

  const down: EnvironmentRecord = {
    ...record,
    state: "down",
    stoppedAt: new Date().toISOString(),
  }
  await writeEnvironment({ record: down, home: options.home })
  return down
}
