/**
 * A factory's product sandbox.
 *
 * The factory owns the agent — an AgentOS room, its chief conversation and its
 * worktree. The sandbox owns the product: app, database, cache, workers,
 * volumes, network. They are siblings; the factory controls the sandbox from
 * outside it, and nothing runs Docker inside AgentOS.
 *
 * The interface is E2B-shaped on purpose: start, exec, status, stop, url. Docker
 * is the first substrate. A hosted provider replaces `DockerRunner`; the factory
 * never learns which one it got.
 *
 * Nothing here reaches the host's Postgres, Redis or port 3000. Every exposed
 * port comes from the broker (`port-broker.ts`) and every database, cache and
 * volume is named after the sandbox, so two factories started from the same
 * repository cannot meet.
 */

import { spawn } from "node:child_process"
import type { PortBroker, PortLease } from "./port-broker.ts"

export interface DockerResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Run one `docker` invocation. Injectable so tests assert argv without a daemon. */
export type DockerRunner = (args: ReadonlyArray<string>) => Promise<DockerResult>

export const spawnDocker: DockerRunner = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", [...args], { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.once("error", reject)
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })

export interface SandboxSpec {
  readonly id: string
  /** The product image. A Shakti stack passes the repo's app image. */
  readonly image: string
  /** Host worktree mounted at `/workspace`; the sandbox edits the product here. */
  readonly worktree: string
  /** The app's port *inside* the sandbox. The host port is leased, never chosen. */
  readonly guestPort: number
  readonly command?: ReadonlyArray<string> | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  /** Database image and cache image, overridable for a different product. */
  readonly postgresImage?: string | undefined
  readonly redisImage?: string | undefined
}

export interface SandboxNames {
  readonly app: string
  readonly postgres: string
  readonly redis: string
  readonly network: string
  readonly appVolume: string
  readonly postgresVolume: string
  readonly redisVolume: string
}

const slug = (id: string): string =>
  id
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")

/** Deterministic names, so `status` and `stop` in another process find the same containers. */
export const sandboxNames = (id: string): SandboxNames => {
  const base = `tackle-${slug(id)}`
  return {
    app: `${base}-app`,
    postgres: `${base}-postgres`,
    redis: `${base}-redis`,
    network: `${base}-net`,
    appVolume: `${base}-workspace`,
    postgresVolume: `${base}-postgres-data`,
    redisVolume: `${base}-redis-data`,
  }
}

export type SandboxState = "absent" | "starting" | "running" | "unhealthy" | "stopped"

export interface SandboxStatus {
  readonly id: string
  readonly state: SandboxState
  readonly containers: Readonly<Record<string, string>>
  readonly lease: PortLease | undefined
  readonly observedAt: string
}

export interface Sandbox {
  /** The lease for this sandbox, once it has started. */
  readonly lease: PortLease
  readonly names: SandboxNames
  readonly state: SandboxState
}

export interface SandboxProvider {
  start(spec: SandboxSpec): Promise<Sandbox>
  exec(id: string, command: string): Promise<DockerResult>
  status(id: string): Promise<SandboxStatus>
  stop(id: string): Promise<void>
  url(id: string): Promise<string>
}

export interface DockerSandboxOptions {
  readonly broker: PortBroker
  readonly docker?: DockerRunner | undefined
  readonly now?: (() => Date) | undefined
  /** The protocol a database URL inside the sandbox uses; `postgres` on Docker. */
  readonly databaseUser?: string | undefined
  readonly databasePassword?: string | undefined
}

export class SandboxStartFailed extends Error {
  readonly step: string

  constructor(step: string, result: DockerResult) {
    super(`${step} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`)
    this.step = step
    this.name = "SandboxStartFailed"
  }
}

const databaseNameOf = (id: string): string => `factory_${slug(id).replace(/-/gu, "_")}`

/**
 * A Docker-backed sandbox: one private network, one Postgres, one Redis and the
 * app container. Volumes outlive `stop` so a restart keeps the data; the network
 * and containers do not, so a stopped factory holds no port.
 */
export const createDockerSandbox = (options: DockerSandboxOptions): SandboxProvider => {
  const docker = options.docker ?? spawnDocker
  const now = options.now ?? (() => new Date())
  const databaseUser = options.databaseUser ?? "postgres"
  const databasePassword = options.databasePassword ?? "postgres"

  const required = async (step: string, args: ReadonlyArray<string>): Promise<DockerResult> => {
    const result = await docker(args)
    if (result.code !== 0) throw new SandboxStartFailed(step, result)
    return result
  }

  /** `docker run` on a name that already exists is the desired state, not an error. */
  const idempotentRun = async (step: string, args: ReadonlyArray<string>): Promise<void> => {
    const result = await docker(args)
    if (result.code === 0) return
    if (/already in use|already exists/iu.test(result.stderr)) return
    throw new SandboxStartFailed(step, result)
  }

  const start = async (spec: SandboxSpec): Promise<Sandbox> => {
    const names = sandboxNames(spec.id)
    const database = databaseNameOf(spec.id)
    const lease = await options.broker.lease({
      factory: spec.id,
      sandbox: names.network,
      guestPort: spec.guestPort,
    })

    await idempotentRun("network create", ["network", "create", names.network])
    for (const volume of [names.appVolume, names.postgresVolume, names.redisVolume]) {
      await idempotentRun("volume create", ["volume", "create", volume])
    }

    await idempotentRun("postgres", [
      "run",
      "--detach",
      "--name",
      names.postgres,
      "--network",
      names.network,
      "--volume",
      `${names.postgresVolume}:/var/lib/postgresql/data`,
      "--env",
      `POSTGRES_USER=${databaseUser}`,
      "--env",
      `POSTGRES_PASSWORD=${databasePassword}`,
      "--env",
      `POSTGRES_DB=${database}`,
      spec.postgresImage ?? "postgres:16",
    ])

    await idempotentRun("redis", [
      "run",
      "--detach",
      "--name",
      names.redis,
      "--network",
      names.network,
      "--volume",
      `${names.redisVolume}:/data`,
      spec.redisImage ?? "redis:7",
    ])

    const environment: Readonly<Record<string, string>> = {
      // Point at the sandbox's own services by container name — never the host.
      DATABASE_URL: `postgres://${databaseUser}:${databasePassword}@${names.postgres}:5432/${database}`,
      REDIS_URL: `redis://${names.redis}:6379`,
      ...spec.env,
    }
    const publish = [
      "--publish",
      `${new URL(lease.url).hostname}:${lease.hostPort}:${spec.guestPort}`,
    ]

    await idempotentRun("app", [
      "run",
      "--detach",
      "--name",
      names.app,
      "--network",
      names.network,
      "--volume",
      `${spec.worktree}:/workspace`,
      "--workdir",
      "/workspace",
      ...publish,
      ...Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      spec.image,
      ...(spec.command ?? []),
    ])

    return { lease, names, state: "running" }
  }

  const status = async (id: string): Promise<SandboxStatus> => {
    const names = sandboxNames(id)
    const containers: Record<string, string> = {}
    for (const [role, name] of [
      ["app", names.app],
      ["postgres", names.postgres],
      ["redis", names.redis],
    ] as const) {
      const result = await docker([
        "inspect",
        "--format",
        "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}",
        name,
      ])
      if (result.code !== 0) continue
      containers[role] = result.stdout.trim()
    }
    const app = containers["app"]
    const state: SandboxState =
      app === undefined
        ? "absent"
        : app.startsWith("running|healthy") || app === "running|"
          ? "running"
          : app.startsWith("running|")
            ? "unhealthy"
            : "stopped"
    return {
      id,
      state,
      containers,
      lease: await options.broker.get(id),
      observedAt: now().toISOString(),
    }
  }

  const stop = async (id: string): Promise<void> => {
    const names = sandboxNames(id)
    for (const container of [names.app, names.postgres, names.redis]) {
      await docker(["rm", "--force", "--volumes=false", container])
    }
    await docker(["network", "rm", names.network])
    // Volumes stay: an archived or stopped sandbox keeps its data.
    await options.broker.release(id)
  }

  const url = async (id: string): Promise<string> => {
    const lease = await options.broker.get(id)
    if (lease === undefined) throw new Error(`sandbox ${id} has no leased port`)
    return lease.url
  }

  return {
    start,
    exec: (id, command) => docker(["exec", sandboxNames(id).app, "sh", "-lc", command]),
    status,
    stop,
    url,
  }
}
